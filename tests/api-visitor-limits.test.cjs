'use strict';
// How the shared API limiter identifies a visitor, and the ceilings built on it. No key, no network.
// Run: node --test tests/api-visitor-limits.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLimiter, network } = require('../www/api/_lib/rate-limit');

function fakeRes() {
  return { code: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
}
async function withEnv(values, fn) {
  const before = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

test('IPv4 visitors are counted one by one, IPv6 visitors by /64', () => {
  assert.equal(network('192.0.2.1'), '192.0.2.1');
  assert.notEqual(network('192.0.2.1'), network('192.0.2.2'));
  for (const same of ['2001:db8:1:2::1', '2001:db8:1:2:ffff:ffff:ffff:ffff', '2001:0DB8:0001:0002::9', '[2001:db8:1:2::5]', '2001:db8:1:2::5%en0']) {
    assert.equal(network(same), '2001:db8:1:2::/64', same);
  }
  assert.equal(network('2001:db8:1:3::1'), '2001:db8:1:3::/64');
  assert.equal(network('::1'), '0:0:0:0::/64');
  assert.equal(network('2001:db8::'), '2001:db8:0:0::/64');
  for (const mapped of ['::ffff:192.0.2.1', '::FFFF:c000:0201', '0:0:0:0:0:ffff:192.0.2.1']) assert.equal(network(mapped), '192.0.2.1', mapped);
  assert.equal(network(''), '');
  assert.equal(network(undefined), '');
});

test('a busy visitor is still remembered after many new visitors arrive', () => {
  const limiter = createLimiter([[60, 2]], { maxIds: 3 });
  const now = 1_800_000_000_000;
  for (let i = 0; i < 3; i += 1) limiter.limited('busy', now);
  for (let i = 0; i < 10; i += 1) {
    limiter.limited(`new-${i}`, now);
    assert.equal(limiter.limited('busy', now), true, `after ${i + 1} new visitors`);
  }
  assert.equal(limiter.size('new-0'), 0, 'the least recently seen are dropped');
});

test('checkout: one IPv6 /64 shares one allowance, and another visitor is unaffected', async () => {
  const handler = require('../www/api/ttc-checkout');
  const ttc = require('../www/api/_lib/ttc');
  handler._reset();
  const post = async (ip) => {
    const res = fakeRes();
    await handler({ method: 'POST', headers: { host: 'limits-preview.vercel.app', 'x-real-ip': ip }, body: { turnstileToken: 'XXXX' } }, res);
    return res.code;
  };
  await withEnv({ TTC_ALLOWED_HOSTS: 'limits-preview.vercel.app', STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_SIGNING_SECRET: 's'.repeat(40), TTC_TURNSTILE_SECRET: ttc.TURNSTILE_TEST_FAIL }, async () => {
    const codes = [];
    for (let i = 1; i <= 8; i += 1) codes.push(await post(`2001:db8:1:2::${i}`));
    assert.deepEqual(codes, [400, 400, 400, 400, 400, 400, 429, 429]);
    assert.equal(await post('2001:db8:1:3::1'), 400);
  });
  handler._reset();
});

test('payment status: grouped by /64, with one ceiling for all visitors together', async () => {
  const status = require('../www/api/ai-builders-checkout-status');
  status._reset();
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return { ok: false, json: async () => ({ error: {} }) }; };
  const get = async (ip) => { const res = fakeRes(); await status({ method: 'GET', headers: { 'x-real-ip': ip }, query: { session_id: 'cs_live_x' } }, res); return res.code; };
  try {
    await withEnv({ STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_AI_BUILDERS_PRICE_ID: 'price_mock' }, async () => {
      for (let i = 1; i <= 300; i += 1) await get(`2001:db8:1:2::${i.toString(16)}`);
      assert.equal(calls, 20, 'one /64 is one visitor');
      // Its 280 refused lookups were not counted against everyone else.
      for (let i = 0; i < 220; i += 1) assert.equal(await get(`198.51.100.${i}`), 400);
      assert.equal(calls, 240);
      assert.equal(await get('203.0.113.1'), 429);
      assert.equal(calls, 240, 'the ceiling holds however many addresses are used');
    });
  } finally { globalThis.fetch = realFetch; status._reset(); }
});
