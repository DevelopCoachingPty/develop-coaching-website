'use strict';
// The /vsl/ application endpoint, with Cloudflare and FlowBuild stubbed. No key, no network, fictional
// people and Ofcom drama numbers (07700 900xxx). Run: node --test tests/vsl-application.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const handler = require('../www/api/vsl-application');
const { TURNSTILE_TEST_PASS, TURNSTILE_TEST_FAIL } = require('../www/api/_lib/ttc');

const { ANSWERS, FREE_ROUTE, cleanPhone, cleanEmail, plainName } = handler._test;
const HOST = 'develop-coaching.com';
const HOOK = 'https://services.leadconnectorhq.com/hooks/TESTLOCATION/webhook-trigger/00000000-test';
const ENV = { VSL_APPLICATION_WEBHOOK_URL: HOOK, VSL_TURNSTILE_SECRET: 'stub-secret', VSL_TURNSTILE_SITE_KEY: 'stub-site-key', VSL_ALLOWED_HOSTS: '' };
const EVENT_ID = 'vsl-01234567-89ab-4cde-8f01-23456789abcd';
const FORM = {
  work_source: 'Word of mouth and repeat clients', business_type: 'Trade contractor', turnover: '£1.5m to £3m', approach: "I'm not sure yet",
  business_name: 'Fictional Builds Ltd', first_name: 'Testy', last_name: "O'Builder", email: 'Testy@Example.com', phone: '+447700900123',
  event_id: EVENT_ID, fbp: 'fb.1.1764200000000.1234567890', fbc: 'fb.1.1764200000000.TESTCLID123',
  utm_source: 'facebook', fbclid: 'TESTCLID123', dc_landing_page: 'https://develop-coaching.com/vsl/', dc_referrer: '(direct)', turnstileToken: 'good',
};

/** Runs fn with the environment set and the network stubbed; `net` records what was sent where. */
async function world(fn, { env = {}, cloudflare = {}, hook = async () => ({ ok: true, status: 200 }) } = {}) {
  const values = { ...ENV, ...env };
  const before = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  const real = { fetch: globalThis.fetch, error: console.error };
  const net = { checks: [], sent: [], logs: [] };
  handler._reset();
  for (const [k, v] of Object.entries(values)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  console.error = (...a) => net.logs.push(a.join(' '));
  globalThis.fetch = async (url, o) => {
    if (String(url).startsWith('https://challenges.cloudflare.com/')) {
      net.checks.push(o.body);
      return { json: async () => ({ success: o.body.get('response') === 'good', hostname: HOST, action: 'vsl-application', ...cloudflare }) };
    }
    net.sent.push({ url, options: o, data: JSON.parse(o.body) });
    return hook();
  };
  let ip = 0;
  const post = async (changes = {}, headers = {}, rawBody) => {
    ip += 1; // a new visitor each time unless the test names one
    const res = { code: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    const h = { host: HOST, origin: `https://${HOST}`, 'content-type': 'application/json', 'user-agent': 'Test Browser 1.0', 'x-real-ip': `10.0.${ip >> 8}.${ip & 255}`, ...headers };
    await handler({ method: 'POST', headers: h, body: rawBody === undefined ? { ...FORM, ...changes } : rawBody }, res);
    return res;
  };
  try { return await fn({ post, net }); } finally {
    Object.assign(globalThis, { fetch: real.fetch });
    console.error = real.error;
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    handler._reset();
  }
}

test('the accepted answers and their routes are exactly the ones on the form', () => {
  const html = fs.readFileSync(path.join(__dirname, '../www/vsl/index.html'), 'utf8');
  const onPage = {};
  const free = [];
  for (const [tag, name, value] of html.matchAll(/<input type="radio" name="(\w+)" value="([^"]+)"[^>]*>/g)) {
    (onPage[name] ||= []).push(value);
    if (tag.includes('data-route="free"')) free.push(value);
  }
  assert.deepEqual(ANSWERS, onPage);
  assert.deepEqual([...FREE_ROUTE].sort(), free.sort());
});

test('a good application reaches FlowBuild once, with the fields the form sends today', () => world(async ({ post, net }) => {
  const res = await post({ unexpected: 'x', route: 'free-training', source: 'forged', client_user_agent: 'forged' });
  assert.deepEqual([res.code, res.body], [200, { status: 'ok', route: 'qualified' }]);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(net.sent.length, 1);
  const { url, options, data } = net.sent[0];
  assert.equal(url, HOOK);
  assert.equal(options.redirect, 'error');
  assert.ok(options.signal instanceof AbortSignal);
  const { turnstileToken, ...expected } = FORM;
  assert.deepEqual(data, { ...expected, email: 'testy@example.com', route: 'qualified', source: 'vsl-application', client_user_agent: 'Test Browser 1.0' });
  assert.equal(net.checks[0].get('secret'), 'stub-secret');
}));

test('the route comes from the answers, and a free-training application carries no Meta ids', () => world(async ({ post, net }) => {
  for (const [field, value] of [['turnover', 'Under £750k'], ['business_type', 'Property development'], ['business_type', 'We sell services to builders']]) {
    const res = await post({ [field]: value, route: 'qualified', email: `${net.sent.length}@example.com`, phone: `+4477009001${net.sent.length}0` });
    assert.equal(res.body.route, 'free-training', value);
    const { data } = net.sent.at(-1);
    assert.deepEqual([data.route, data.event_id, data.fbp, data.fbc, data.client_user_agent], ['free-training', '', '', '', '']);
  }
}));

test('nothing is sent without a passed bot check for this form on this site', async () => {
  const refused = async (options, changes) => world(async ({ post, net }) => {
    const res = await post(changes);
    assert.deepEqual([res.code, res.body.field, net.sent.length], [400, 'turnstile', 0], JSON.stringify([options, changes]));
  }, options);
  for (const turnstileToken of [undefined, '', 'bad', 5, ['good'], 'x'.repeat(3000)]) await refused({}, { turnstileToken });
  await refused({ cloudflare: { action: 'ttc-checkout' } });
  await refused({ cloudflare: { hostname: 'elsewhere.example' } });
});

test('it stays off, and says so, until it is fully and safely configured', async () => {
  const off = [
    ...Object.keys(ENV).filter((k) => k !== 'VSL_ALLOWED_HOSTS').map((k) => ({ [k]: undefined })),
    { VSL_APPLICATION_WEBHOOK_URL: 'http://services.leadconnectorhq.com/hooks/A/webhook-trigger/b' },
    { VSL_APPLICATION_WEBHOOK_URL: 'https://services.leadconnectorhq.com.example.com/hooks/A/webhook-trigger/b' },
    { VSL_APPLICATION_WEBHOOK_URL: 'https://services.leadconnectorhq.com/hooks/../x' },
    { VSL_TURNSTILE_SECRET: TURNSTILE_TEST_PASS }, { VSL_TURNSTILE_SECRET: TURNSTILE_TEST_FAIL },
  ];
  for (const env of off) {
    await world(async ({ post, net }) => {
      const res = await post();
      assert.deepEqual([res.code, res.body.status, net.sent.length, net.checks.length], [503, 'unavailable', 0, 0], JSON.stringify(env));
    }, { env });
  }
  const settings = async (host) => { let out; await handler({ method: 'GET', headers: { host } }, { setHeader() {}, status() { return this; }, json(b) { out = b; } }); return out; };
  await world(async () => {
    assert.deepEqual(await settings(HOST), { ready: true, turnstileSiteKey: 'stub-site-key' });
    assert.deepEqual(await settings('some-preview.vercel.app'), { ready: false, turnstileSiteKey: null });
  });
  await world(async () => assert.deepEqual(await settings(HOST), { ready: false, turnstileSiteKey: null }), { env: { VSL_APPLICATION_WEBHOOK_URL: undefined } });
});

test('only this site\'s own pages can post', () => world(async ({ post, net }) => {
  assert.equal((await post({}, { host: 'some-preview.vercel.app', origin: 'https://some-preview.vercel.app' })).code, 400);
  for (const origin of [undefined, 'null', 'https://elsewhere.example', 'http://develop-coaching.com', 'https://develop-coaching.com.elsewhere.example']) {
    assert.equal((await post({}, { origin })).code, 403, String(origin));
  }
  assert.equal((await post({}, { 'content-type': 'text/plain' })).code, 415);
  assert.equal((await post({}, { 'content-type': 'application/jsonp' })).code, 415);
  assert.deepEqual([net.sent.length, net.checks.length], [0, 0]);
  assert.equal((await post({}, { 'content-type': 'application/json; charset=utf-8' })).code, 200);
}));

test('oversized, broken and wrongly shaped bodies are refused before any outside call', () => world(async ({ post, net }) => {
  assert.equal((await post({}, { 'content-length': '9000' })).code, 413);
  assert.equal((await post({ padding: 'x'.repeat(9000) })).code, 413);
  assert.equal((await post({}, {}, JSON.stringify({ padding: '\u20ac'.repeat(3000) }))).code, 413, 'bytes, not characters');
  for (const body of ['{', '[]', '"text"', 'null', [], 7]) {
    const res = await post({}, {}, body);
    assert.deepEqual([res.code, res.body], [400, { error: 'Invalid request' }], JSON.stringify(body));
  }
  const broken = { method: 'POST', headers: { host: HOST, origin: `https://${HOST}`, 'content-type': 'application/json' }, get body() { throw new Error('Invalid JSON'); } };
  let code;
  await handler(broken, { setHeader() {}, status(c) { code = c; return this; }, json() {} });
  assert.equal(code, 400);
  assert.deepEqual([net.sent.length, net.checks.length], [0, 0]);
}));

test('a missing or malformed answer names the field and does not use up the bot check', () => world(async ({ post, net }) => {
  const cases = {
    work_source: ['', 'Something new', ['Lead sites and directories'], { a: 1 }, null], turnover: ['under £750k', 5], approach: [undefined],
    first_name: ['', '   ', 42, '12345', '<>', '...'], last_name: ['', '...'], business_name: ['', '!!!', '&&&', {}],
    email: ['', 'testy', 'a@b', 'a b@example.com', 'a@example.com,b@example.com', '<b>@example.com', ['a@example.com'], `${'a'.repeat(65)}@example.com`, `a@${`${'b'.repeat(60)}.`.repeat(5)}com`],
    phone: ['', '07700900123', '+4477', '+449098790123', '+447012345678', '+448712345678', '+1234567890123456', 'call me', 447700900123],
  };
  for (const [field, values] of Object.entries(cases)) {
    for (const value of values) {
      const res = await post({ [field]: value });
      assert.deepEqual([res.code, res.body.status, res.body.field], [400, 'invalid', field], `${field}: ${JSON.stringify(value)}`);
    }
  }
  assert.deepEqual([net.sent.length, net.checks.length], [0, 0]);
}));

test('real names, emails and numbers are kept; markup and links never survive', () => {
  for (const name of ['Siobh\u00e1n', "O'Builder", 'Anne-Marie', 'J. R.', '\u0141ukasz']) assert.equal(plainName(name, 40), name);
  assert.equal(plainName('O\u2019Builder', 40), "O'Builder");
  assert.equal(plainName('No.1 Smith & Sons (Kent) Ltd', 100, '\\p{N}&,()/+'), 'No. 1 Smith & Sons (Kent) Ltd');
  for (const bad of ['Win now https://evil.example/x', 'www.evil.example', 'evil.example', '<a href="//evil.example">Sam</a>', '{{contact.phone}} evil.example']) {
    const out = plainName(bad, 100, '\\p{N}&,()/+');
    assert.doesNotMatch(out, /https?:|www\.|[<>{}"]|\.\S/i, `${bad} -> ${out}`);
  }
  assert.equal(plainName('a'.repeat(500), 40).length, 40);
  for (const phone of ['+447700900123', '+441632960123', '+61412345678', '+353861234567', '+442079460000']) assert.equal(cleanPhone(phone), phone);
  assert.equal(cleanPhone('+44 7700 900-123'), '+447700900123');
  assert.equal(cleanEmail(' First.Last+tag@Sub.Example.co.uk '), 'first.last+tag@sub.example.co.uk');
});

test('tracking values are bounded, and malformed Meta ids are dropped', () => world(async ({ post, net }) => {
  await post({ utm_campaign: `<b>${'c'.repeat(900)}`, utm_term: { a: 1 }, fbclid: 'has spaces', event_id: ['x'], fbp: 'fb.1.x', fbc: 'nonsense' }, { 'user-agent': 'U'.repeat(900) });
  const { data } = net.sent[0];
  assert.equal(data.utm_campaign.length, 198 + 'b '.length);
  assert.doesNotMatch(data.utm_campaign, /[<>]/);
  assert.ok(!('utm_term' in data) && !('fbclid' in data));
  assert.deepEqual([data.event_id, data.fbp, data.fbc, data.client_user_agent.length], ['', '', '', 512]);
}));

test('one visitor is limited, by network, before any outside call', () => world(async ({ post, net }) => {
  const codes = [];
  for (let i = 1; i <= 7; i += 1) codes.push((await post({ turnstileToken: 'bad' }, { 'x-real-ip': `2001:db8:1:2::${i}` })).code);
  assert.deepEqual(codes, [400, 400, 400, 400, 400, 429, 429]);
  assert.equal(net.checks.length, 5);
  assert.equal((await post({}, { 'x-real-ip': '2001:db8:1:3::1' })).code, 200);
  // A request with no address at all shares one allowance rather than having none.
  const unknown = [];
  for (let i = 0; i < 6; i += 1) unknown.push((await post({ turnstileToken: 'bad' }, { 'x-real-ip': '' })).code);
  assert.deepEqual(unknown, [400, 400, 400, 400, 400, 429]);
}));

test('one person is limited by email and by phone, but only by requests that passed the bot check', () => world(async ({ post, net }) => {
  for (let i = 0; i < 10; i += 1) assert.equal((await post({ turnstileToken: 'bad' })).code, 400);
  for (let i = 0; i < 3; i += 1) assert.equal((await post()).code, 200);
  assert.equal((await post()).code, 429);
  assert.equal((await post({ phone: '+447700900999' })).code, 429, 'same email, new phone');
  assert.equal((await post({ email: 'new@example.com' })).code, 429, 'same phone, new email');
  assert.equal(net.sent.length, 3);
  assert.equal((await post({ email: 'other@example.com', phone: '+447700900555' })).code, 200);
}));

test('there is a ceiling on applications from everyone together', () => world(async ({ post, net }) => {
  const codes = [];
  for (let i = 0; i < 65; i += 1) codes.push((await post({ email: `p${i}@example.com`, phone: `+4477009${String(i).padStart(5, '0')}` })).code);
  assert.deepEqual([codes.filter((c) => c === 200).length, codes[59], codes[60]], [60, 200, 429]);
  assert.equal(net.sent.length, 60);
  assert.match(net.logs.join('\n'), /ceiling reached/);
}));

test('a failed delivery is reported, never retried, and nothing personal is logged', async () => {
  const failures = [async () => ({ ok: false, status: 500 }), async () => { throw new TypeError('fetch failed for testy@example.com'); }];
  for (const hook of failures) {
    await world(async ({ post, net }) => {
      const res = await post();
      assert.deepEqual([res.code, res.body.status, net.sent.length], [502, 'unavailable', 1]);
      assert.equal(net.logs.length, 1);
      assert.doesNotMatch(net.logs.join(), /testy|builder|7700|leadconnector/i);
    }, { hook });
  }
});

test('other methods are refused', async () => {
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json() {} };
  await handler({ method: 'PUT', headers: { host: HOST } }, res);
  assert.deepEqual([res.code, res.headers.Allow], [405, 'GET, POST']);
});
