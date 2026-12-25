'use strict';
// Regression tests for the 25 Dec 2026 security and money audit, on a simulated Stripe. No key, no network.
// Run: node --test tests/api-hardening.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createFake } = require('./fixtures/ttc-fake-stripe.cjs');
const { runSetup } = require('./fixtures/ttc-stripe-setup.cjs');
const ttc = require('../www/api/_lib/ttc');
const core = require('../www/api/_lib/webhook-core');

const PREVIEW = 'ttc-preview.vercel.app';
process.env.TTC_ALLOWED_HOSTS = PREVIEW;
const SIGNING = 's'.repeat(40);
const WEBHOOK_SECRET = 'whsec_test_value';

async function world() {
  const fake = createFake();
  const stripe = ttc.makeStripe({ key: 'sk_test_fake', fetch: fake.fetch });
  const c = ttc.config({ TTC_OPEN_AT: String(fake.now() - 10), TTC_SIGNING_SECRET: SIGNING });
  await runSetup(stripe, c);
  const sent = [];
  const notifier = (p) => { sent.push(p); return true; };
  /** A signed Stripe event through the real webhook logic. */
  const deliver = async (type, object) => {
    const payload = JSON.stringify({ type, data: { object } });
    const t = Math.floor(Date.now() / 1000);
    const signature = `t=${t},v1=${crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${payload}`).digest('hex')}`;
    const env = { STRIPE_TTC_SECRET_KEY: 'sk_test_fake', STRIPE_TTC_WEBHOOK_SECRET: WEBHOOK_SECRET, TTC_OPEN_AT: String(c.openAt), TTC_NOTIFY_WEBHOOK_URL: 'https://hooks.example.test/ttc' };
    return core.handleStripeWebhook({ payload, signature, host: PREVIEW, env, fetch: fake.fetch });
  };
  const buyTicket = async (email) => {
    const price = await ttc.priceByLookup(stripe, c.workshopPriceLookupKey);
    const s = await stripe.post('/checkout/sessions', { mode: 'payment', customer_email: email, line_items: [{ price: price.id, quantity: 1 }], expires_at: fake.now() + 3600 });
    fake.complete(s.id);
    const session = fake.db.sessions[s.id];
    const charge = Object.values(fake.db.charges).find((x) => x.payment_intent === session.payment_intent);
    return { session, charge };
  };
  const join = async (email, plan) => {
    const consent = plan === 'monthly' ? { paymentConsent: true, consentId: ttc.instalmentConsent(c).id } : {};
    const r = await ttc.startCheckout(stripe, { email, businessName: 'Test Builders Ltd', plan, attemptId: crypto.randomUUID(), clock: fake.now, ...consent }, c);
    assert.equal(r.status, 'ok');
    fake.complete(r.sessionId);
    return fake.db.sessions[r.sessionId];
  };
  return { fake, stripe, c, sent, notifier, deliver, buyTicket, join };
}
function fakeRes() {
  return { code: 0, body: null, headers: {}, status(n) { this.code = n; return this; }, json(b) { this.body = b; return this; }, end() { return this; }, setHeader(k, v) { this.headers[k] = v; } };
}
async function withEnv(vars, fn) {
  const old = {};
  for (const k of Object.keys(vars)) { old[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return await fn(); } finally { for (const k of Object.keys(vars)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
}

// ---------------- Money ----------------

test('M1 a workshop sale delivered after its refund (late or out of order) never creates a £45 credit', async () => {
  const { fake, deliver, buyTicket } = await world();
  const { session, charge } = await buyTicket('late@example.com');
  fake.refund(charge.id);
  assert.equal((await deliver('charge.refunded', { id: charge.id })).body.outcome, 'no_unused_credit');
  const late = await deliver('checkout.session.completed', session);
  assert.equal(late.status, 200, 'Stripe must not retry it');
  assert.equal(late.body.outcome, 'ignored_refunded');
  assert.equal(Object.keys(fake.db.promotion_codes).length, 0);
});

test('M1 an unrefunded or part-refunded ticket still gets its credit', async () => {
  const { fake, deliver, buyTicket } = await world();
  const a = await buyTicket('paid@example.com');
  assert.equal((await deliver('checkout.session.completed', a.session)).body.outcome, 'credit_granted');
  const b = await buyTicket('part@example.com');
  fake.refund(b.charge.id, 1000);
  assert.equal((await deliver('checkout.session.completed', b.session)).body.outcome, 'credit_granted');
});

test('M2 a workshop refund after its £45 credit was spent on the course tells ops once, not silence', async () => {
  const { fake, deliver, buyTicket, join } = await world();
  const { session, charge } = await buyTicket('double@example.com');
  await deliver('checkout.session.completed', session);
  const course = await join('double@example.com', 'full');
  assert.equal(course.amount_total, 245000);
  // Like Stripe: a code at its redemption limit is no longer active.
  for (const p of Object.values(fake.db.promotion_codes)) if (p.times_redeemed >= p.max_redemptions) p.active = false;
  fake.refund(charge.id);
  assert.equal((await deliver('charge.refunded', { id: charge.id })).body.outcome, 'credit_already_used');
  assert.equal(fake.notifications.length, 1);
  const alert = fake.notifications[0];
  assert.equal(alert.event, 'needs_attention', 'ops only, never a buyer email');
  assert.equal(alert.reason, 'workshop_refund_credit_used');
  assert.equal(alert.email, 'double@example.com');
  assert.equal(alert.amount_paid_gbp, '45.00');
  const again = await deliver('charge.refunded', { id: charge.id });
  assert.equal(again.status, 200, 'not a silent failure that Stripe would keep retrying');
  assert.equal(again.body.outcome, 'credit_already_used');
  assert.equal(fake.notifications.length, 1, 'a redelivery sends nothing more');
});

test('M2 a refund with an unused credit, or with no credit at all, stays quiet as before', async () => {
  const { fake, deliver, buyTicket } = await world();
  const a = await buyTicket('unused@example.com');
  await deliver('checkout.session.completed', a.session);
  fake.refund(a.charge.id);
  assert.equal((await deliver('charge.refunded', { id: a.charge.id })).body.outcome, 'credit_revoked');
  assert.equal((await deliver('charge.refunded', { id: a.charge.id })).body.outcome, 'no_unused_credit');
  assert.equal(fake.notifications.length, 0);
});

test('M3 the 3-payment limit is attached even if the pay-in-full price was archived or changed', async () => {
  const { fake, stripe, c, sent, notifier, join } = await world();
  const session = await join('limit@example.com', 'monthly');
  const full = Object.values(fake.db.prices).find((p) => p.lookup_key === c.fullLookupKey);
  full.active = false;
  const r = await ttc.fulfil(stripe, session.id, c, { notifier });
  assert.equal(r.outcome, 'fulfilled');
  const schedule = fake.db.schedules[fake.db.subscriptions[session.subscription].schedule];
  assert.equal(schedule.end_behavior, 'cancel');
  assert.equal(schedule.phases.reduce((n, p) => n + p.iterations, 0), 3);
  assert.deepEqual(sent.map((x) => x.event), ['purchase_confirmed']);
  // New checkouts still fail closed when a price is missing.
  await assert.rejects(ttc.startCheckout(stripe, { email: 'new@example.com', businessName: 'New Co', plan: 'full', attemptId: crypto.randomUUID(), clock: fake.now }, c), /prices missing/);
});

test('M3 archiving the monthly price after the limit is attached never breaks the daily check', async () => {
  const { fake, stripe, c, sent, notifier, join } = await world();
  const live = await join('running@example.com', 'monthly');
  const ended = await join('finished@example.com', 'monthly');
  for (const s of [live, ended]) await ttc.fulfil(stripe, s.id, c, { notifier });
  fake.endSubscription(ended.subscription);
  for (const p of Object.values(fake.db.prices)) if (p.lookup_key === ttc.instalmentLookupKey(c, 90000)) p.active = false;
  sent.length = 0;
  const r = await ttc.dailyCheck(stripe, c, { notifier });
  assert.equal(r.checked, 2);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(sent, [], 'no false alert every morning');
  // A plan that still needs its limit is never passed over quietly.
  fake.db.prices[Object.keys(fake.db.prices).find((id) => fake.db.prices[id].lookup_key === ttc.instalmentLookupKey(c, 90000))].active = true;
  const late = await join('late@example.com', 'monthly');
  for (const p of Object.values(fake.db.prices)) if (p.lookup_key === ttc.instalmentLookupKey(c, 90000)) p.active = false;
  await assert.rejects(ttc.fulfil(stripe, late.id, c, { notifier }), /instalment price missing/);
  assert.deepEqual((await ttc.dailyCheck(stripe, c, { notifier })).unscheduledFixed, [late.id]);
  assert.deepEqual(sent.map((x) => x.reason), ['daily_check']);
});

// ---------------- Abuse limits ----------------

test('A1 failed bot checks never use up a real buyer\'s email allowance', async () => {
  const handler = require('../www/api/ttc-checkout');
  handler._reset();
  const post = async (ip, body) => {
    const res = fakeRes();
    await handler({ method: 'POST', headers: { host: PREVIEW, 'x-real-ip': ip }, body: { plan: 'full', attemptId: crypto.randomUUID(), turnstileToken: 'XXXX', ...body } }, res);
    return res;
  };
  const env = { STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_SIGNING_SECRET: SIGNING };
  await withEnv({ ...env, TTC_TURNSTILE_SECRET: ttc.TURNSTILE_TEST_FAIL }, async () => {
    for (let i = 0; i < 12; i += 1) assert.equal((await post(`198.51.100.${i}`, { email: 'victim@example.com' })).code, 400);
  });
  await withEnv({ ...env, TTC_TURNSTILE_SECRET: ttc.TURNSTILE_TEST_PASS }, async () => {
    const res = await post('192.0.2.1', { email: 'victim@example.com' }); // no business name: stops before Stripe
    assert.equal(res.code, 400, 'not 429');
    assert.match(res.body.message, /business name/);
    // The email limit itself still works for requests that pass the check.
    const codes = [];
    for (let i = 0; i < 5; i += 1) codes.push((await post(`192.0.2.${10 + i}`, { email: 'victim@example.com' })).code);
    assert.deepEqual(codes, [400, 400, 400, 400, 429]);
  });
  handler._reset();
});

test('A1 an email that is not text is refused with a 400, never a crash', async () => {
  const handler = require('../www/api/ttc-checkout');
  handler._reset();
  await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_SIGNING_SECRET: SIGNING, TTC_TURNSTILE_SECRET: ttc.TURNSTILE_TEST_PASS }, async () => {
    for (const email of [{ toString: 1 }, { toString: 1, valueOf: 1 }, ['a@example.com'], 42, true, null]) {
      const res = fakeRes();
      await handler({ method: 'POST', headers: { host: PREVIEW }, body: { email, businessName: 'Test Co', plan: 'full', attemptId: crypto.randomUUID(), turnstileToken: 'XXXX' } }, res);
      assert.equal(res.code, 400, JSON.stringify(email));
      assert.equal(res.body.status, 'invalid');
    }
  });
  handler._reset();
});

test('A2 the limiter keeps a bounded history per id and still makes the same decisions', () => {
  const { createLimiter } = require('../www/api/_lib/rate-limit');
  const rules = [[60, 6], [3600, 30]];
  const limiter = createLimiter(rules, { maxIds: 3 });
  // The reference: unbounded history, the straightforward definition of the rules.
  const all = [];
  const reference = (now) => { all.push(now); return rules.some(([sec, max]) => all.filter((t) => now - t < sec * 1000).length > max); };
  // Bursts a fraction of a second apart, over a minute between bursts. Four rounds start clean (an
  // hour later), then four in a row overlap, so old hits expire while newer ones still count: keeping the
  // wrong end of the history gives a wrong answer there. Both rules must switch on and off, and the
  // history cap must really be reached.
  let now = 1_800_000_000_000;
  const seen = { refused: 0, allowed: 0, hourRuleOnly: 0, atCap: 0 };
  for (let round = 0; round < 80; round += 1) {
    now += round % 8 < 4 ? 3_650_000 : 1_500_000;
    for (let burst = 0; burst < 14; burst += 1) {
      now += 65_000;
      for (let i = 0; i < [2, 5, 9, 3, 12][(burst + round) % 5]; i += 1) {
        now += 100 + ((i * 37) % 200);
        const refused = limiter.limited('one', now);
        assert.equal(refused, reference(now), `round ${round}, burst ${burst}, request ${i}`);
        assert.ok(limiter.size('one') <= 31);
        seen[refused ? 'refused' : 'allowed'] += 1;
        if (refused && i < 6) seen.hourRuleOnly += 1; // six or fewer this minute: only the hourly rule can refuse
        if (limiter.size('one') === 31) seen.atCap += 1;
      }
    }
  }
  assert.ok(Object.values(seen).every((n) => n > 500), `not exercised enough: ${JSON.stringify(seen)}`);
  for (const id of ['two', 'three', 'four']) limiter.limited(id, now);
  assert.equal(limiter.size('one'), 0, 'the oldest id is dropped past maxIds');
  assert.equal(limiter.limited('', now), false);
});

test('A3 the public payment-status check is rate limited, bounded and times out (it shares the Stripe account)', async () => {
  const status = require('../www/api/ai-builders-checkout-status');
  status._reset();
  const realFetch = globalThis.fetch;
  let calls = 0;
  let signal;
  globalThis.fetch = async (url, o) => { calls += 1; signal = o.signal; return { ok: false, json: async () => ({ error: {} }) }; };
  const get = async (ip, id) => { const res = fakeRes(); await status({ method: 'GET', headers: { 'x-real-ip': ip }, query: { session_id: id } }, res); return res; };
  try {
    await withEnv({ STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_AI_BUILDERS_PRICE_ID: 'price_mock' }, async () => {
      const codes = [];
      for (let i = 0; i < 60; i += 1) codes.push((await get('203.0.113.9', `cs_live_guess${i}`)).code);
      assert.equal(calls, 20, 'one address cannot burn the shared Stripe rate limit');
      assert.deepEqual([codes[19], codes[20], codes[59]], [400, 429, 429]);
      assert.ok(signal instanceof AbortSignal);
      assert.equal((await get('203.0.113.10', 'cs_live_other')).code, 400);
      assert.equal(calls, 21, 'another visitor is unaffected');
      assert.equal((await get('203.0.113.11', `cs_live_${'a'.repeat(5000)}`)).code, 400);
      assert.equal(calls, 21, 'an over-long reference never reaches Stripe');
    });
  } finally { globalThis.fetch = realFetch; status._reset(); }
});
