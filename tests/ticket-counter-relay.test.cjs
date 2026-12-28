'use strict';
// Workshop ticket relay (www/api/ticket-counter-relay.mjs + _lib/ticket-relay.js). No network.
// Run: node --test tests/ticket-counter-relay.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const { pathToFileURL } = require('url');
const relay = require('../www/api/_lib/ticket-relay');

const SECRET = 'whsec_' + 'r'.repeat(32);
const COUNTER = 'https://script.example.test/macros/s/fake/exec';
const PLINK = 'plink_workshop';
const ENV = { STRIPE_TICKET_RELAY_WEBHOOK_SECRET: SECRET, TICKET_COUNTER_URL: COUNTER, TICKET_PAYMENT_LINK_ID: PLINK };

const sign = (body, secret = SECRET, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
const session = (over = {}) => ({
  id: 'cs_test_1', object: 'checkout.session', payment_status: 'paid', payment_link: PLINK,
  amount_total: 4500, currency: 'gbp', metadata: {}, customer_details: { email: 'buyer@example.test', name: 'Test Buyer' }, ...over,
});
const event = (obj = session(), type = 'checkout.session.completed') => JSON.stringify({ id: 'evt_1', type, data: { object: obj } });

function fakeFetch(respond) {
  const calls = [];
  const fn = async (url, opts) => { calls.push({ url, opts }); return respond(url, opts); };
  fn.calls = calls;
  return fn;
}
const status = (s) => () => new Response('', { status: s });
const ECHO = 'https://script.googleusercontent.com/macros/echo?user_content_key=fake';
// Real Apps Script behaviour: the POST runs doPost and 302s to a one-time echo URL with its output.
const appsScript = (answer = 'ok', { location = ECHO, echoStatus = 200 } = {}) => (url, opts) =>
  opts.method === 'POST'
    ? new Response('', { status: 302, headers: { location } })
    : new Response(answer, { status: echoStatus });

async function run(payload, { env = ENV, sig, fetch = fakeFetch(appsScript()), timeoutMs } = {}) {
  const result = await relay.handleTicketRelay({ payload, signature: sig === undefined ? sign(payload) : sig, env, fetch, timeoutMs });
  return { ...result, fetch };
}

test('paid workshop ticket is forwarded once, byte for byte, without following the redirect', async () => {
  const payload = event();
  const r = await run(payload);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { forwarded: true });
  assert.equal(r.fetch.calls.length, 2);
  const { url, opts } = r.fetch.calls[0];
  assert.equal(url, COUNTER);
  assert.equal(opts.method, 'POST');
  assert.equal(opts.body, payload);
  assert.equal(opts.redirect, 'manual');
  assert.equal(opts.headers['Content-Type'], 'application/json');
  assert.equal(r.fetch.calls[1].url, ECHO);
  assert.equal(r.fetch.calls[1].opts.method, 'GET');
  assert.equal(r.fetch.calls[1].opts.redirect, 'error');
});

test('POST count is one per event: the counter is never posted to twice', async () => {
  const r = await run(event());
  assert.equal(r.fetch.calls.filter((c) => c.opts.method === 'POST').length, 1);
});

test('async_payment_succeeded is forwarded as checkout.session.completed with the same session', async () => {
  const obj = session({ id: 'cs_async' });
  const r = await run(event(obj, 'checkout.session.async_payment_succeeded'));
  assert.equal(r.status, 200);
  const sent = JSON.parse(r.fetch.calls[0].opts.body);
  assert.equal(sent.type, 'checkout.session.completed');
  assert.deepEqual(sent.data.object, obj);
  assert.equal(sent.id, 'evt_1');
});

test('session tagged with metadata.event_id or metadata.event counts without the payment link', async () => {
  for (const metadata of [{ event_id: 'trade-to-company-live-jan-2027' }, { event: 'some-workshop' }]) {
    const r = await run(event(session({ payment_link: null, metadata })));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { forwarded: true });
  }
});

test('counter answering ok, or its own filter saying no, counts as done', async () => {
  for (const answer of ['ok', 'ok\n', 'ignored (not an AI Tools Workshop July sale)']) {
    assert.equal((await run(event(), { fetch: fakeFetch(appsScript(answer)) })).status, 200, answer);
  }
  // A direct 200 with the same body (if Google ever stops redirecting) is read the same way.
  assert.equal((await run(event(), { fetch: fakeFetch(() => new Response('ok', { status: 200 })) })).status, 200);
});

test('counter that did NOT record the sale returns 502 so Stripe retries', async () => {
  const cases = [
    appsScript('error: Lock timeout'),
    appsScript('ignored (wrong event type)'),
    appsScript('<!DOCTYPE html><html>Script error</html>'),
    appsScript('ok', { echoStatus: 500 }),
    appsScript('ok', { location: 'https://accounts.google.com/ServiceLogin?x=1' }),
    appsScript('ok', { location: '' }),
    () => new Response('<html>error</html>', { status: 200 }),
  ];
  for (const respond of cases) {
    const r = await run(event(), { fetch: fakeFetch(respond) });
    assert.equal(r.status, 502);
    assert.deepEqual(r.body, { error: 'retry' });
  }
});

test('bad, missing, stale or wrong-secret signature is rejected with 400 and nothing is forwarded', async () => {
  const payload = event();
  for (const sig of ['t=1,v1=bad', '', null, sign(payload, SECRET, Math.floor(Date.now() / 1000) - 3600), sign(payload, 'whsec_other')]) {
    const r = await run(payload, { sig });
    assert.equal(r.status, 400, String(sig));
    assert.equal(r.fetch.calls.length, 0);
  }
});

test('tampered body fails the signature check', async () => {
  const payload = event();
  const sig = sign(payload);
  const r = await run(payload.replace('4500', '1'), { sig });
  assert.equal(r.status, 400);
  assert.equal(r.fetch.calls.length, 0);
});

test('unpaid checkout is ignored', async () => {
  for (const payment_status of ['unpaid', 'no_payment_required']) {
    const r = await run(event(session({ payment_status })));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ignored: true });
    assert.equal(r.fetch.calls.length, 0);
  }
});

test('other event types are ignored', async () => {
  for (const type of ['checkout.session.expired', 'charge.refunded', 'invoice.paid']) {
    const r = await run(event(session(), type));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ignored: true });
    assert.equal(r.fetch.calls.length, 0);
  }
});

test('non-ticket checkout (other product, no workshop link or tag) is ignored', async () => {
  const r = await run(event(session({ payment_link: 'plink_other', metadata: { ttc_cohort: '2027-01' } })));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ignored: true });
  assert.equal(r.fetch.calls.length, 0);
});

test('without TICKET_PAYMENT_LINK_ID only tagged sessions are forwarded', async () => {
  const env = { ...ENV, TICKET_PAYMENT_LINK_ID: '' };
  assert.equal((await run(event(), { env })).fetch.calls.length, 0);
  assert.deepEqual((await run(event(session({ metadata: { event_id: 'x' } })), { env })).body, { forwarded: true });
});

test('env values are trimmed: a stray newline does not silently ignore every sale', async () => {
  const env = { STRIPE_TICKET_RELAY_WEBHOOK_SECRET: SECRET + '\n', TICKET_COUNTER_URL: ' ' + COUNTER + '\n', TICKET_PAYMENT_LINK_ID: PLINK + '\n' };
  const r = await run(event(), { env });
  assert.deepEqual(r.body, { forwarded: true });
  assert.equal(r.fetch.calls[0].url, COUNTER);
});

test('counter error or unreachable returns 502 so Stripe retries', async () => {
  for (const fetch of [fakeFetch(status(500)), fakeFetch(status(404)), fakeFetch(() => { throw new TypeError('fetch failed'); })]) {
    const r = await run(event(), { fetch });
    assert.equal(r.status, 502);
    assert.deepEqual(r.body, { error: 'retry' });
  }
});

test('counter timeout returns 502', async () => {
  // AbortSignal.timeout uses an unref'd timer, so hold the event loop open while the fake hangs.
  const hang = fakeFetch((url, opts) => new Promise((resolve, reject) => {
    const keepAlive = setTimeout(() => {}, 5000);
    opts.signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(opts.signal.reason); });
  }));
  const r = await run(event(), { fetch: hang, timeoutMs: 20 });
  assert.equal(r.status, 502);
});

test('missing secret or counter URL returns 500 before anything else', async () => {
  for (const env of [{ ...ENV, STRIPE_TICKET_RELAY_WEBHOOK_SECRET: '' }, { ...ENV, TICKET_COUNTER_URL: '' }, { ...ENV, TICKET_COUNTER_URL: 'http://script.example.test/exec' }]) {
    const r = await run(event(), { env });
    assert.equal(r.status, 500);
    assert.equal(r.fetch.calls.length, 0);
  }
});

test('oversized body (null payload) returns 413, bad JSON returns 400', async () => {
  assert.equal((await run(null, { sig: 't=1,v1=x' })).status, 413);
  const bad = '{not json';
  assert.equal((await run(bad)).status, 400);
});

test('HTTP wrapper reads the raw body and returns JSON', async () => {
  const mod = await import(pathToFileURL(path.join(__dirname, '../www/api/ticket-counter-relay.mjs')).href);
  const saved = { ...process.env };
  const realFetch = global.fetch;
  const seen = [];
  Object.assign(process.env, ENV);
  global.fetch = async (url, opts) => { seen.push({ url, opts }); return appsScript()(url, opts); };
  try {
    const payload = event();
    const res = await mod.POST(new Request('https://develop-coaching.com/api/ticket-counter-relay/', {
      method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sign(payload) }, body: payload,
    }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { forwarded: true });
    assert.equal(seen.length, 2);
    assert.equal(seen[0].opts.body, payload);
    assert.equal(mod.config.maxDuration, 25);
  } finally {
    global.fetch = realFetch;
    for (const k of Object.keys(ENV)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});
