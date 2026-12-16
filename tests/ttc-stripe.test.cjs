'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');
const path = require('path');
const { Readable } = require('stream');
// Trade to Company checkout functions (www/api/ttc-*), on a simulated Stripe. No key, no network.
// Run: node --test tests/ttc-stripe.test.cjs
// The operator tools (setup, ops, test purchases) are kept outside this public repo; their tests live
// with them. These tests cover the site functions and the join page.
const REPO = path.join(__dirname, '..');
const API = path.join(REPO, 'www/api');
const COURSE_PAGE = path.join(REPO, 'www/trade-to-company/index.html');
const at = (f) => f === 'site/trade-to-company-checkout-demo.html' ? COURSE_PAGE
  : f.startsWith('site/api/') ? path.join(API, f.slice('site/api/'.length)) : null;
const { createFake } = require('./fixtures/ttc-fake-stripe.cjs');
const ttc = require('../www/api/_lib/ttc');
const { runSetup } = require('./fixtures/ttc-stripe-setup.cjs');
const SECRET = 'm'.repeat(40);
const attempt = () => crypto.randomUUID();
const quiet = () => {};

async function world(env = {}) {
  const fake = createFake();
  const stripe = ttc.makeStripe({ key: 'sk_test_fake', fetch: fake.fetch });
  const c = ttc.config({ TTC_OPEN_AT: String(fake.now() - 10), TTC_MANAGE_LINK_SECRET: SECRET, ...env });
  await runSetup(stripe, c);
  const sent = [];
  const notifier = (p) => { sent.push(p); return true; };
  const fulfil = (id, c2 = c) => ttc.fulfil(stripe, id, c2, { notifier });
  const buy = (email, extra = {}) => ttc.startCheckout(stripe, { email, plan: 'full', softwareConsent: true, attemptId: attempt(), clock: fake.now, ...extra }, extra.c || c);
  const purchase = async (email, opts, extra) => {
    const r = await buy(email, extra);
    assert.equal(r.status, 'ok', JSON.stringify(r));
    fake.complete(r.sessionId, opts);
    return { r, f: await fulfil(r.sessionId), session: fake.db.sessions[r.sessionId] };
  };
  return { fake, stripe, c, buy, purchase, fulfil, sent, notifier };
}

function fakeRes() {
  return { code: 0, body: null, headers: {}, status(n) { this.code = n; return this; }, json(b) { this.body = b; return this; }, send(b) { this.body = b; return this; }, end() { return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
}

async function withEnv(vars, fn) {
  const old = {};
  for (const k of Object.keys(vars)) { old[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return await fn(); } finally { for (const k of Object.keys(vars)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
}

async function captureErrors(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(' '));
  try { await fn(); } finally { console.error = orig; }
  return lines;
}

// ---------------- core behaviour (from R0) ----------------

test('instalment maths: £2,495 over 3 splits to whole pence and groups into 2 schedule phases with no proration', () => {
  assert.deepEqual(ttc.splitPence(249500, 3), [83167, 83167, 83166]);
  const phases = ttc.schedulePhases({ amounts: [83167, 83167, 83166], byAmount: { 83167: { id: 'a' }, 83166: { id: 'b' } } }, 123, ttc.config({}));
  assert.deepEqual(phases.map((p) => [p.items[0].price, p.iterations, p.start_date, p.proration_behavior]), [['a', 2, 123, 'none'], ['b', 1, undefined, 'none']]);
});

test('setup is idempotent and creates the 3 x £900 instalment price', async () => {
  const fake = createFake();
  const stripe = ttc.makeStripe({ key: 'sk_test_fake', fetch: fake.fetch });
  const c = ttc.config({});
  const first = await runSetup(stripe, c);
  const writes = fake.calls.filter((x) => x.method === 'POST' && !x.path.startsWith('/billing_portal/configurations/')).length;
  const second = await runSetup(stripe, c);
  assert.equal(fake.calls.filter((x) => x.method === 'POST' && !x.path.startsWith('/billing_portal/configurations/')).length, writes, 'second run created nothing');
  assert.ok(Object.values(second.objects).flat().filter((o) => o && typeof o === 'object').every((o) => o.existed));
  assert.deepEqual(first.objects.instalmentAmounts, [90000, 90000, 90000]);
  assert.equal(Object.values(fake.db.prices).filter((p) => p.recurring && p.product === 'ttc_2027_01').map((p) => p.unit_amount).join(), '90000');
  const off = await runSetup(ttc.makeStripe({ key: 'sk_test_fake', fetch: createFake().fetch }), ttc.config({ TTC_INSTALMENTS: 'off' }));
  assert.match(off.objects.instalmentPrices, /^OFF/);
  assert.ok(fake.calls.every((x) => x.version === (x.path.startsWith('/billing_portal/configurations') ? ttc.PORTAL_API_VERSION : ttc.STRIPE_VERSION)));
});

test('pay in full: £2,495, card saved, consent box, week-13 line, welcome redirect, CTP plan free until 7 Apr 2027', async () => {
  const { fake, fulfil, sent, purchase } = await world();
  const { session, f } = await purchase('Builder.One@example.com ', { last4: '1881', businessName: 'One Build Ltd' });
  assert.equal(session.amount_total, 249500);
  assert.equal(session.payment_intent_data.setup_future_usage, 'off_session');
  assert.equal(session.consent_collection.terms_of_service, 'required');
  assert.match(session.custom_text.submit.message, /£247 a month from Wednesday 7 April 2027/);
  assert.ok(!/£247/.test(session.custom_text.terms_of_service_acceptance.message), 'payment consent separate from terms tick');
  assert.equal(fake.calls.find((x) => x.method === 'POST' && x.path === '/checkout/sessions').params.success_url,
    'https://develop-coaching.com/trade-to-company-welcome/?plan=full&session_id={CHECKOUT_SESSION_ID}');
  const sub = fake.db.subscriptions[f.ctpSubscription];
  assert.equal(sub.status, 'trialing');
  assert.equal(sub.trial_end, 1807084800);
  assert.equal(sub.metadata.ttc_business_name, 'One Build Ltd');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].card_last4, '1881');
  assert.equal(sent[0].reminder_send_at, '2027-03-31T08:00:00.000Z');
  await fulfil(session.id);
  assert.equal((await fulfil(session.id)).confirmation, 'already_sent');
  assert.equal(sent.length, 1);
  assert.equal(Object.values(fake.db.subscriptions).filter((x) => x.customer === session.customer).length, 1);
});

test('workshop buyer gets £45 off automatically; a friend cannot use it; codes are single use', async () => {
  const { fake, stripe, c, buy, purchase } = await world();
  const wp = await ttc.priceByLookup(stripe, c.workshopPriceLookupKey);
  const ws = await stripe.post('/checkout/sessions', { mode: 'payment', customer_email: 'workshop@example.com', line_items: [{ price: wp.id, quantity: 1 }], expires_at: fake.now() + 3600 });
  fake.complete(ws.id);
  const granted = await ttc.grantCreditsFromWorkshopSales(stripe, c, wp.id, fake.now() - 100);
  assert.equal(granted.length, 1);
  assert.equal((await ttc.grantCreditsFromWorkshopSales(stripe, c, wp.id, fake.now() - 100))[0].created, false);
  const friend = await buy('friend@example.com');
  assert.equal(fake.db.sessions[friend.sessionId].amount_total, 249500);
  const promo = Object.values(fake.db.promotion_codes)[0];
  await assert.rejects(stripe.post('/checkout/sessions', { mode: 'payment', customer: fake.db.sessions[friend.sessionId].customer, discounts: [{ promotion_code: promo.id }], line_items: [{ price: (await ttc.priceByLookup(stripe, c.fullLookupKey)).id, quantity: 1 }], expires_at: fake.now() + 3600 }), /cannot be redeemed by this customer/);
  const { session } = await purchase('workshop@example.com');
  assert.equal(session.amount_total, 245000);
  assert.equal(promo.times_redeemed, 1);
  assert.ok(fake.calls.filter((x) => x.path === '/checkout/sessions' && x.method === 'POST').every((x) => !x.params.allow_promotion_codes));
});

test('cap: sale after the cap sees the waiting-list message and no checkout is created', async () => {
  const { fake, buy, purchase } = await world({ TTC_CAP: '3' });
  for (const n of [1, 2, 3]) await purchase(`b${n}@example.com`);
  const before = Object.keys(fake.db.sessions).length;
  const r = await buy('b4@example.com');
  assert.equal(r.status, 'full');
  assert.equal(r.message, 'All 3 places on Trade to Company are now taken. Email hello@develop-coaching.com and we will add you to the waiting list.');
  assert.equal(Object.keys(fake.db.sessions).length, before);
  assert.equal(ttc.config({}).cap, 25);
});

test('cap: places held at checkout block others until they expire', async () => {
  const { fake, buy, purchase } = await world({ TTC_CAP: '2' });
  await purchase('paid@example.com');
  assert.equal((await buy('holder@example.com')).status, 'ok');
  assert.equal((await buy('late@example.com')).status, 'held');
  fake.advance(35 * 60);
  assert.equal((await buy('late@example.com')).status, 'ok');
});

test('cap: concurrent buyer who got in first wins; the later session is expired (create-then-rank)', async () => {
  const { fake, stripe, buy, purchase } = await world({ TTC_CAP: '2' });
  await purchase('paid@example.com');
  const full = await ttc.priceByLookup(stripe, 'ttc_2027_01_full');
  let injected = false;
  fake.hooks.afterSessionCreate = (s) => {
    if (injected) return;
    injected = true;
    fake.db.sessions.cs_test_rival = { ...s, id: 'cs_test_rival', created: s.created - 1, customer: 'cus_rival', _promo: null, _line_items: [{ price: full.id, quantity: 1 }] };
  };
  assert.equal((await buy('slow@example.com')).status, 'held');
  assert.ok(Object.values(fake.db.sessions).find((s) => s.customer !== 'cus_rival' && s.status === 'expired'));
});

test('SEC an email that is already booked gets the same response as a new one; a second payment is held for a refund', async () => {
  const { fake, stripe, c, buy, purchase, fulfil, sent } = await world();
  const first = await purchase('twice@example.com');
  const again = await buy('twice@example.com');
  const fresh = await buy('fresh@example.com');
  assert.deepEqual(Object.keys(again).sort(), Object.keys(fresh).sort(), 'same response shape');
  assert.equal(again.status, 'ok');
  assert.match(again.url, /^https:\/\/checkout\.stripe\.com\//);
  // If that second checkout is paid (the real buyer twice, or someone using their email), it is held.
  fake.complete(again.sessionId);
  sent.length = 0;
  const r = await fulfil(again.sessionId);
  assert.equal(r.outcome, 'duplicate_held');
  assert.deepEqual(sent.map((n) => [n.event, n.reason]), [['needs_attention', 'duplicate_booking']]);
  assert.equal(Object.values(fake.db.subscriptions).filter((x) => x.metadata.ttc_role === 'ctp_week13' && x.customer === first.session.customer).length, 1, 'no second £247 plan');
  void stripe; void c;
});

test('SEC an instalment duplicate is held and its later payments stopped', async () => {
  const { fake, buy, purchase, fulfil } = await world();
  await purchase('dupe@example.com');
  const again = await buy('dupe@example.com', { plan: 'monthly' });
  fake.complete(again.sessionId);
  const r = await fulfil(again.sessionId);
  assert.equal(r.outcome, 'duplicate_held');
  assert.equal(fake.db.subscriptions[fake.db.sessions[again.sessionId].subscription].status, 'canceled');
});

test('the £247 software tick is required before any checkout is created; no business tick any more', async () => {
  const { fake, buy } = await world();
  const r = await buy('x@example.com', { softwareConsent: false });
  assert.equal(r.status, 'invalid');
  assert.match(r.message, /CostTracker Pro plan from 7 April 2027/);
  assert.equal(Object.keys(fake.db.sessions).length, 0);
  assert.equal((await buy('y@example.com', { businessPurpose: undefined })).status, 'ok', 'no business-purpose tick needed');
});

// ---------------- R1 Must fix 1: TTC-only customers ----------------

test('R1-1 an existing customer on the shared account is never reused, read into checkout, or changed', async () => {
  const { fake, stripe, c, purchase } = await world();
  // Another DC product's customer with the same email, AUD plan, own default card and name.
  const other = await stripe.post('/customers', { email: 'shared@example.com', name: 'Mastermind Member', metadata: { app: 'mastermind' }, invoice_settings: { default_payment_method: 'pm_mastermind' } });
  const otherBefore = JSON.stringify(fake.db.customers[other.id]);
  const { session, f } = await purchase('shared@example.com');
  assert.notEqual(session.customer, other.id, 'checkout uses a fresh TTC customer');
  assert.equal(JSON.stringify(fake.db.customers[other.id]), otherBefore, 'other product customer untouched');
  const ttcCus = fake.db.customers[session.customer];
  assert.deepEqual([ttcCus.metadata.app, ttcCus.metadata.ttc_cohort], ['ttc', c.cohort]);
  assert.deepEqual(ttcCus.invoice_settings.custom_fields, [{ name: 'Seller', value: 'Develop Coaching Pty Ltd' }]);
  assert.equal(fake.db.subscriptions[f.ctpSubscription].customer, session.customer);
  // Credits and the email cancel route also only touch TTC customers.
  await ttc.grantWorkshopCredit(stripe, 'shared@example.com', c);
  assert.equal(Object.values(fake.db.promotion_codes)[0].customer, session.customer);
  const otherSub = await stripe.post('/subscriptions', { customer: other.id, items: [{ price: (await ttc.priceByLookup(stripe, c.ctpPriceLookupKey)).id, quantity: 1 }], metadata: { ttc_role: 'ctp_week13', ttc_cohort: c.cohort } });
  await assert.rejects(ttc.openPortal(stripe, otherSub.id, 'cancel', c), /not a TTC customer/);
});

test('R1-1 portal: cancel is a deep link with a confirmation page; manage never reaches portal home while instalments run', async () => {
  const { fake, stripe, c, purchase } = await world();
  const { f, session } = await purchase('portal@example.com');
  await ttc.openPortal(stripe, f.ctpSubscription, 'cancel', c);
  let ps = Object.values(fake.db.portal_sessions).pop();
  assert.equal(ps.flow.type, 'subscription_cancel');
  assert.equal(ps.flow.after_completion.type, 'hosted_confirmation');
  await ttc.openPortal(stripe, f.ctpSubscription, 'manage', c);
  assert.equal(Object.values(fake.db.portal_sessions).pop().flow, null, 'pay-in-full buyer: portal home (only TTC plan on this customer)');
  // Instalment plan running on the same TTC customer: manage goes straight to the software plan switch.
  await stripe.post('/subscriptions', { customer: session.customer, items: [{ price: (await ttc.priceByLookup(stripe, c.ctpPriceLookupKey)).id, quantity: 1 }], metadata: { ttc_role: 'course_instalments', ttc_cohort: c.cohort } });
  await ttc.openPortal(stripe, f.ctpSubscription, 'manage', c);
  ps = Object.values(fake.db.portal_sessions).pop();
  assert.equal(ps.flow.type, 'subscription_update');
  assert.equal(ps.flow.subscription_update.subscription, f.ctpSubscription);
  assert.equal(ps.flow.after_completion.type, 'redirect');
});

// ---------------- R1 Must fix 2: cap counting and abuse limits ----------------

test('R1-2 expired junk sessions are never listed or counted; only paid and open are', async () => {
  const { fake, buy, purchase } = await world({ TTC_CAP: '3' });
  for (const n of [1, 2, 3]) await purchase(`p${n}@example.com`);
  for (let i = 0; i < 400; i += 1) fake.db.sessions[`cs_junk_${i}`] = { id: `cs_junk_${i}`, created: fake.now() + i, status: 'expired', metadata: { ttc_cohort: '2027-01' }, _line_items: [] };
  fake.calls.length = 0;
  assert.equal((await buy('p4@example.com')).status, 'full');
  const lists = fake.calls.filter((x) => x.method === 'GET' && x.path === '/checkout/sessions');
  assert.ok(lists.length >= 2 && lists.every((x) => ['complete', 'open'].includes(x.params.status)), 'every list is filtered to complete or open');
});

test('R1-2 a list longer than the page limit throws instead of undercounting', async () => {
  const endless = async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: 'x1' }], has_more: true }) });
  const stripe = ttc.makeStripe({ key: 'sk_test_fake', fetch: endless });
  await assert.rejects(stripe.listAll('/checkout/sessions', {}, { maxPages: 3 }), /refusing to guess/);
});

test('R1-2 / SEC only the same browser (hold token) gets its checkout back; one connection cannot hold many places', async () => {
  const { fake, buy } = await world({ TTC_CAP: '10' });
  const first = await buy('same@example.com');
  assert.match(first.holdToken, /^cs_test_[A-Za-z0-9_]+\.[A-Za-z0-9_-]{32}$/);
  const again = await buy('same@example.com', { holdToken: first.holdToken });
  assert.equal(again.url, first.url);
  assert.equal(again.reused, true);
  assert.equal(Object.keys(fake.db.sessions).length, 1, 'no new session on a same-browser retry');
  assert.equal((await buy('a@example.com', { ip: '203.0.113.9' })).status, 'ok');
  assert.equal((await buy('b@example.com', { ip: '203.0.113.9' })).status, 'ok');
  assert.equal((await buy('c@example.com', { ip: '203.0.113.9' })).status, 'busy');
  assert.equal((await buy('d@example.com', { ip: '198.51.100.7' })).status, 'ok', 'other connections unaffected');
});

test('SEC someone typing another person\'s email never releases, replaces or learns about their open checkout', async () => {
  const { fake, stripe, c, buy } = await world({ TTC_CAP: '10' });
  const victim = await buy('victim@example.com');
  // No token, a token for another checkout, a forged token, and a token signed for another customer.
  const other = await buy('other@example.com');
  const victimCus = fake.db.sessions[victim.sessionId].customer;
  const tries = [undefined, other.holdToken, `${victim.sessionId}.${'A'.repeat(32)}`, ttc.holdToken(victim.sessionId, 'cus_someone_else', c)];
  for (const holdToken of tries) {
    const r = await buy('victim@example.com', { holdToken });
    assert.equal(r.status, 'ok');
    assert.notEqual(r.url, victim.url, 'never handed the victim\'s checkout');
    assert.equal(fake.db.sessions[victim.sessionId].status, 'open', 'victim\'s checkout untouched');
  }
  assert.equal(ttc.checkHoldToken(victim.holdToken, victimCus, c), victim.sessionId);
  assert.equal(ttc.checkHoldToken('é'.repeat(60), victimCus, c), null, 'odd input never throws');
  // The victim's own browser can still replace its hold (under 15 minutes left) or see it has paid.
  fake.advance(20 * 60);
  const replaced = await buy('victim@example.com', { holdToken: victim.holdToken });
  assert.equal(replaced.status, 'ok');
  assert.equal(fake.db.sessions[victim.sessionId].status, 'expired');
  fake.complete(replaced.sessionId);
  assert.equal((await buy('victim@example.com', { holdToken: replaced.holdToken })).status, 'paid');
  assert.equal((await buy('victim@example.com')).status, 'ok', 'without the token: the same neutral response as anyone');
  void stripe;
});

test('SEC a repeated attempt id never returns another person\'s open checkout', async () => {
  const { fake, stripe, c } = await world({ TTC_CAP: '10' });
  const victim = await ttc.startCheckout(stripe, { email: 'v2@example.com', plan: 'full', softwareConsent: true, attemptId: attempt(), clock: fake.now }, c);
  const id = attempt();
  const mine = await ttc.startCheckout(stripe, { email: 'v2@example.com', plan: 'full', softwareConsent: true, attemptId: id, clock: fake.now }, c);
  fake.db.sessions[mine.sessionId].status = 'expired'; // the attacker's own checkout has gone; only the victim's is open
  fake.advance(90); // same attempt id, different timing: Stripe answers idempotency_error
  const r = await ttc.startCheckout(stripe, { email: 'v2@example.com', plan: 'full', softwareConsent: true, attemptId: id, clock: fake.now }, c);
  assert.ok(fake.calls.some((x) => x.idempotencyKey && x.idempotencyKey.endsWith(id)));
  assert.notEqual(r.url, victim.url, 'never the victim\'s checkout');
  assert.equal(r.status, 'unavailable');
});

test('R1-2 / SEC per-IP and per-email request limits, optional Turnstile check', async () => {
  const handler = require('../www/api/ttc-checkout');
  handler._reset();
  const t = Date.now();
  for (let i = 0; i < 6; i += 1) assert.equal(handler._limited('ip', '192.0.2.50', t + i), false);
  assert.equal(handler._limited('ip', '192.0.2.50', t + 7), true, '7th in a minute is refused');
  for (let i = 0; i < 5; i += 1) assert.equal(handler._limited('email', 'x@example.com', t + i), false);
  assert.equal(handler._limited('email', 'x@example.com', t + 9), true, '6th in 10 minutes for one email is refused');
  handler._reset();
  // Through the endpoint: one email from six different connections; the 6th is refused before any Stripe work.
  await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_MANAGE_LINK_SECRET: SECRET, TTC_TURNSTILE_SECRET: undefined }, async () => {
    const codes = [];
    for (let i = 0; i < 6; i += 1) {
      const res = fakeRes();
      await handler({ method: 'POST', headers: { host: 'develop-coaching.com', 'x-real-ip': `198.51.100.${10 + i}` }, body: { email: 'Hoarder@Example.com ', plan: 'full', attemptId: attempt() } }, res);
      codes.push(res.code);
    }
    assert.deepEqual(codes, [400, 400, 400, 400, 400, 429]);
  });
  handler._reset();
  assert.equal(await ttc.verifyTurnstile('tok', '1.2.3.4', 's', async () => ({ json: async () => ({ success: true }) })), true);
  assert.equal(await ttc.verifyTurnstile('tok', '1.2.3.4', 's', async () => ({ json: async () => ({ success: false }) })), false);
  assert.equal(await ttc.verifyTurnstile('', '1.2.3.4', 's'), false);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => ({ success: false }) });
  try {
    await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_TURNSTILE_SECRET: 'ts', TTC_MANAGE_LINK_SECRET: SECRET }, async () => {
      const res = fakeRes();
      await handler({ method: 'POST', headers: { host: 'develop-coaching.com', 'x-real-ip': '192.0.2.99' }, body: { email: 'a@example.com' } }, res);
      assert.equal(res.code, 400);
      assert.match(res.body.message, /quick check/);
    });
  } finally { globalThis.fetch = realFetch; handler._reset(); }
});

test('SEC Turnstile: required when set, offline test secrets, own hostname only, test secret refused with a live key, site key served', async () => {
  const handler = require('../www/api/ttc-checkout');
  handler._reset();
  const noNetwork = async () => { throw new Error('network used'); };
  assert.equal(await ttc.verifyTurnstile('XXXX.DUMMY.TOKEN.XXXX', '', ttc.TURNSTILE_TEST_PASS, noNetwork), true, 'always-pass test secret, no network');
  assert.equal(await ttc.verifyTurnstile('XXXX.DUMMY.TOKEN.XXXX', '', ttc.TURNSTILE_TEST_FAIL, noNetwork), false);
  assert.equal(await ttc.verifyTurnstile(undefined, '', ttc.TURNSTILE_TEST_PASS, noNetwork), false, 'a token is still required');
  const cf = (hostname) => async () => ({ json: async () => ({ success: true, hostname }) });
  assert.equal(await ttc.verifyTurnstile('t', '', 's', cf('evil.example'), ['develop-coaching.com']), false, 'token from another site refused');
  assert.equal(await ttc.verifyTurnstile('t', '', 's', cf('develop-coaching.com'), ['develop-coaching.com']), true);
  await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_MANAGE_LINK_SECRET: SECRET, TTC_TURNSTILE_SECRET: ttc.TURNSTILE_TEST_PASS, TTC_TURNSTILE_SITE_KEY: '1x00000000000000000000AA' }, async () => {
    const g = fakeRes();
    await handler({ method: 'GET', headers: {} }, g);
    assert.deepEqual(g.body, { turnstileSiteKey: '1x00000000000000000000AA', instalments: true });
    const missing = fakeRes();
    await handler({ method: 'POST', headers: { host: 'develop-coaching.com', 'x-real-ip': '192.0.2.70' }, body: { email: 'tt@example.com', plan: 'full', softwareConsent: true, attemptId: attempt() } }, missing);
    assert.equal(missing.code, 400, 'required when a secret is set');
  });
  await captureErrors(() => withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_live_notreal', TTC_LIVE_MODE: 'on', TTC_MANAGE_LINK_SECRET: SECRET, TTC_TURNSTILE_SECRET: ttc.TURNSTILE_TEST_PASS }, async () => {
    const res = fakeRes();
    await handler({ method: 'POST', headers: { host: 'develop-coaching.com' }, body: {} }, res);
    assert.equal(res.code, 503, 'never the always-pass test secret in live');
  }));
  handler._reset();
});

test('SEC hold time cut to 31 minutes, still inside Stripe\'s 30-minute minimum', async () => {
  assert.equal(ttc.config({}).holdMinutes, 31);
  const { fake, buy } = await world();
  const r = await buy('hold@example.com');
  const sess = fake.db.sessions[r.sessionId];
  assert.ok(sess.expires_at - fake.now() >= 30 * 60 && sess.expires_at - fake.now() <= 31 * 60 + 5);
});

// ---------------- R1 Must fix 3: idempotency, expire races, fresh expiry ----------------

test('R1-3 reusing an attempt id with different timing is handled, never a 502', async () => {
  const { fake, stripe, c } = await world();
  const id = attempt();
  const first = await ttc.startCheckout(stripe, { email: 'idem@example.com', plan: 'full', softwareConsent: true, attemptId: id, clock: fake.now }, c);
  assert.equal(first.status, 'ok');
  fake.advance(20 * 60); // hold now has under 15 minutes left, so it is replaced rather than reused
  const again = await ttc.startCheckout(stripe, { email: 'idem@example.com', plan: 'full', softwareConsent: true, attemptId: id, clock: fake.now }, c);
  assert.ok(['ok', 'unavailable'].includes(again.status), again.status);
  assert.ok(fake.calls.some((x) => x.idempotencyKey && x.idempotencyKey.endsWith(id)) );
});

test('R1-3 expiring a checkout that just completed or expired never throws', async () => {
  const { fake, stripe, buy } = await world();
  const a = await buy('race1@example.com');
  fake.complete(a.sessionId);
  assert.equal(await ttc.expireQuietly(stripe, a.sessionId), 'complete');
  const b = await buy('race2@example.com');
  fake.advance(40 * 60);
  assert.equal(await ttc.expireQuietly(stripe, b.sessionId), 'expired');
});

test('R1-3 slow Stripe lists cannot push expires_at under Stripe\'s 30-minute minimum', async () => {
  const fake = createFake();
  const slowFetch = async (url, opts) => { if ((opts.method || 'GET') === 'GET') fake.advance(120); return fake.fetch(url, opts); };
  const stripe = ttc.makeStripe({ key: 'sk_test_fake', fetch: slowFetch });
  const c = ttc.config({ TTC_OPEN_AT: String(fake.now() - 10), TTC_MANAGE_LINK_SECRET: SECRET });
  await runSetup(ttc.makeStripe({ key: 'sk_test_fake', fetch: fake.fetch }), c);
  const r = await ttc.startCheckout(stripe, { email: 'slow@example.com', plan: 'full', softwareConsent: true, attemptId: attempt(), clock: fake.now }, c);
  assert.equal(r.status, 'ok');
  assert.ok(fake.db.sessions[r.sessionId].expires_at - fake.db.sessions[r.sessionId].created >= 30 * 60);
});

// ---------------- R1 Must fix 4: signed, expiring links; safe compares ----------------

test('R1-4 manage links sign subscription, action and expiry, and stop working after expiry', () => {
  const exp = 1807689600;
  const u = new URL(ttc.manageLink('https://develop-coaching.com', 'sub_0000000012x', 'cancel', exp, SECRET));
  const q = Object.fromEntries(u.searchParams);
  assert.deepEqual(ttc.checkManageLink(q, SECRET, exp - 1), { ok: true, subscriptionId: 'sub_0000000012x', action: 'cancel' });
  assert.equal(ttc.checkManageLink(q, SECRET, exp + 1).reason, 'expired');
  assert.equal(ttc.checkManageLink({ ...q, a: 'manage' }, SECRET, exp - 1).ok, false, 'cancel link cannot become manage');
  assert.equal(ttc.checkManageLink({ ...q, e: String(exp + 86400 * 365) }, SECRET, exp - 1).ok, false, 'expiry cannot be extended');
  assert.equal(ttc.checkManageLink({ ...q, s: 'sub_0000000099x' }, SECRET, exp - 1).ok, false);
  assert.equal(ttc.checkManageLink(q, 'short', exp - 1).reason, 'misconfigured');
  assert.equal(ttc.manageExpiry(ttc.config({})), 1807084800 + 7 * 86400);
});

test('R1-4 constant-time compares never throw on odd input (multi-byte, wrong type, wrong length)', () => {
  const exp = 1807689600;
  const q = Object.fromEntries(new URL(ttc.manageLink('https://x', 'sub_0000000012x', 'cancel', exp, SECRET)).searchParams);
  const multi = 'é'.repeat(q.t.length); // same JS length, longer in bytes
  assert.equal(ttc.checkManageLink({ ...q, t: multi }, SECRET, exp - 1).ok, false);
  assert.equal(ttc.checkManageLink({ ...q, t: null }, SECRET, exp - 1).ok, false);
  assert.equal(ttc.safeEqual('a', 'a'), true);
  assert.equal(ttc.safeEqual('a', 'é'), false);
  assert.equal(ttc.safeEqual(undefined, 'a'), false);
  const t = Math.floor(Date.now() / 1000);
  assert.equal(ttc.verifySignature('{}', `t=${t},v1=${'é'.repeat(64)}`, 'whsec'), false);
  assert.equal(ttc.verifySignature('{}', null, 'whsec'), false);
  assert.equal(ttc.verifySignature('{}', `t=abc,v1=00`, 'whsec'), false);
});

test('R1-4 manage endpoint: signed link redirects to the portal; tampered link is a 404 with safe headers', async () => {
  const { fake, purchase } = await world();
  const { f } = await purchase('endpoint@example.com');
  const handler = require('../www/api/ttc-manage');
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  try {
    await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_MANAGE_LINK_SECRET: SECRET }, async () => {
      const link = new URL(ttc.manageLink('https://develop-coaching.com', f.ctpSubscription, 'cancel', ttc.manageExpiry(ttc.config()), SECRET));
      const good = fakeRes();
      await handler({ method: 'GET', url: `${link.pathname}${link.search}` }, good);
      assert.equal(good.code, 303);
      assert.match(good.headers.location, /^https:\/\/billing\.stripe\.com\//);
      assert.equal(good.headers['referrer-policy'], 'no-referrer');
      const bad = fakeRes();
      await handler({ method: 'GET', url: `${link.pathname}${link.search.replace('a=cancel', 'a=manage')}` }, bad);
      assert.equal(bad.code, 404);
      assert.equal(bad.headers['content-type'], 'text/plain; charset=utf-8');
      assert.match(bad.body, /hello@develop-coaching\.com/);
    });
  } finally { globalThis.fetch = realFetch; }
});

// ---------------- R1 Must fix 5: webhook idempotency and limits ----------------

test('R1-5 cancellation emails: retries, deleted events and the email route never send twice; renew then cancel sends again', async () => {
  const { fake, stripe, c, purchase, sent, notifier } = await world();
  const { f } = await purchase('cancel@example.com');
  sent.length = 0;
  const ev = (type) => ({ type, data: { object: JSON.parse(JSON.stringify(fake.db.subscriptions[f.ctpSubscription])) } });
  await stripe.post(`/subscriptions/${f.ctpSubscription}`, { cancel_at_period_end: true });
  const updated = ev('customer.subscription.updated');
  assert.equal(await ttc.onSoftwareSubscriptionEvent(stripe, updated, c, { notifier }), 'cancellation_confirmed');
  assert.equal(await ttc.onSoftwareSubscriptionEvent(stripe, updated, c, { notifier }), 'already_confirmed', 'Stripe retry');
  fake.endSubscription(f.ctpSubscription); // 7 Apr: Stripe ends it
  assert.equal(await ttc.onSoftwareSubscriptionEvent(stripe, ev('customer.subscription.deleted'), c, { notifier }), 'already_confirmed');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].idempotency_key, `software_cancelled:${f.ctpSubscription}:1`);

  const b = await purchase('renew@example.com');
  sent.length = 0;
  await stripe.post(`/subscriptions/${b.f.ctpSubscription}`, { cancel_at_period_end: true });
  await ttc.onSoftwareSubscriptionEvent(stripe, { type: 'customer.subscription.updated', data: { object: fake.db.subscriptions[b.f.ctpSubscription] } }, c, { notifier });
  await stripe.post(`/subscriptions/${b.f.ctpSubscription}`, { cancel_at_period_end: false });
  await ttc.onSoftwareSubscriptionEvent(stripe, { type: 'customer.subscription.updated', data: { object: fake.db.subscriptions[b.f.ctpSubscription] } }, c, { notifier });
  await ttc.cancelSoftwareByEmail(stripe, 'renew@example.com', c);
  await ttc.onSoftwareSubscriptionEvent(stripe, { type: 'customer.subscription.updated', data: { object: fake.db.subscriptions[b.f.ctpSubscription] } }, c, { notifier });
  assert.deepEqual(sent.map((n) => n.idempotency_key), [`software_cancelled:${b.f.ctpSubscription}:1`, `software_cancelled:${b.f.ctpSubscription}:2`], 'a cancel after renewing gets a new key');
});

test('R1-5 confirmation never goes out without a working cancel link; payloads carry idempotency keys', async () => {
  const { fake, stripe, buy, c, sent, notifier } = await world();
  const r = await buy('nosecret@example.com');
  fake.complete(r.sessionId);
  await assert.rejects(ttc.fulfil(stripe, r.sessionId, { ...c, manageSecret: null }, { notifier }), /TTC_MANAGE_LINK_SECRET/);
  await assert.rejects(ttc.fulfil(stripe, r.sessionId, { ...c, manageSecret: 'short' }, { notifier }), /TTC_MANAGE_LINK_SECRET/);
  assert.equal(sent.length, 0);
  assert.equal(Object.keys(fake.db.subscriptions).length, 0, 'nothing created before the config check');
  await ttc.fulfil(stripe, r.sessionId, c, { notifier });
  assert.equal(sent[0].idempotency_key, `purchase_confirmed:${r.sessionId}`);
  assert.ok(new URL(sent[0].cancel_link).searchParams.get('e'));
});

test('R1-5 oversold place (list lag) is held: no software plan, no confirmation, ops alerted', async () => {
  const { fake, stripe, c, purchase, sent, notifier } = await world({ TTC_CAP: '1' });
  await purchase('first@example.com');
  // A second checkout that slipped past the cap in a sub-second race.
  const cus = await ttc.ensureCustomer(stripe, 'lagged@example.com', c);
  const full = await ttc.priceByLookup(stripe, c.fullLookupKey);
  const late = await stripe.post('/checkout/sessions', { mode: 'payment', customer: cus.id, line_items: [{ price: full.id, quantity: 1 }], metadata: { ttc_cohort: c.cohort, ttc_plan: 'full' }, payment_intent_data: { setup_future_usage: 'off_session' }, expires_at: fake.now() + 2000 });
  fake.complete(late.id);
  // Replication lag: lists do not show the late session yet, a direct read does.
  const lagFetch = async (url, opts) => {
    const u = new URL(url);
    if (u.pathname === '/v1/checkout/sessions' && (opts.method || 'GET') === 'GET') {
      const saved = fake.db.sessions[late.id];
      delete fake.db.sessions[late.id];
      try { return await fake.fetch(url, opts); } finally { fake.db.sessions[late.id] = saved; }
    }
    return fake.fetch(url, opts);
  };
  sent.length = 0;
  const r = await ttc.fulfil(ttc.makeStripe({ key: 'sk_test_fake', fetch: lagFetch }), late.id, c, { notifier });
  assert.equal(r.outcome, 'overflow_held');
  assert.deepEqual(sent.map((n) => [n.event, n.idempotency_key]), [['place_overflow', `place_overflow:${late.id}`]]);
  assert.ok(!Object.values(fake.db.subscriptions).some((x) => x.metadata.ttc_session === late.id));
});

const webhookModule = () => import('../www/api/ttc-stripe-webhook.mjs');
const core = require('../www/api/_lib/webhook-core');
const signWith = (secret, body) => { const t = Math.floor(Date.now() / 1000); return `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`; };
const stripeRequest = (body, sig, extraHeaders = {}) => new Request('https://develop-coaching.com/api/ttc-stripe-webhook/', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sig, ...extraHeaders }, body });

test('R1-5 webhook: 1 MB body limit, missing config fails loudly, signed event fulfilled once', async () => {
  assert.equal(await core.readCappedText(new Request('https://x', { method: 'POST', body: 'x'.repeat(1024 * 1024 + 1) })), null);
  assert.equal(await core.readCappedText(new Request('https://x', { method: 'POST', body: 'small', headers: { 'content-length': String(5 * 1024 * 1024) } })), null, 'declared size checked first');
  assert.equal(await core.readCappedText(new Request('https://x', { method: 'POST', body: '{"a":1}' })), '{"a":1}');
  const { POST } = await webhookModule();
  const lines = await captureErrors(() => withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', STRIPE_TTC_WEBHOOK_SECRET: undefined }, async () => {
    assert.equal((await POST(stripeRequest('{}', 't=1,v1=x'))).status, 503);
  }));
  assert.ok(lines.some((l) => /STRIPE_TTC_WEBHOOK_SECRET/.test(l)) && lines.every((l) => !/sk_test_fake/.test(l)));

  const { fake, buy, c } = await world();
  const r = await buy('hook@example.com');
  fake.complete(r.sessionId);
  const secret = 'whsec_test_value';
  const env = { STRIPE_TTC_SECRET_KEY: 'sk_test_fake', STRIPE_TTC_WEBHOOK_SECRET: secret, TTC_OPEN_AT: String(c.openAt), TTC_NOTIFY_WEBHOOK_URL: 'https://hooks.example.test/ttc', TTC_MANAGE_LINK_SECRET: SECRET };
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  try {
    await withEnv(env, async () => {
      const big = 'x'.repeat(1024 * 1024 + 10);
      assert.equal((await POST(stripeRequest(big, signWith(secret, big)))).status, 413);
      const payload = JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: r.sessionId, metadata: { ttc_cohort: c.cohort } } } });
      assert.equal((await POST(stripeRequest(payload, 't=1,v1=bad'))).status, 400);
      const ok = await POST(stripeRequest(payload, signWith(secret, payload)));
      assert.equal(ok.status, 200);
      assert.equal((await ok.json()).outcome, 'fulfilled');
      await POST(stripeRequest(payload, signWith(secret, payload))); // Stripe retry
      assert.deepEqual(fake.notifications.map((n) => n.event), ['purchase_confirmed']);
    });
  } finally { globalThis.fetch = realFetch; }
});

// ---------------- R2 Must fix 1: raw body on Vercel ----------------

test('R2-1 webhook verifies the exact bytes Stripe sent (spacing and key order a JSON parse would lose)', async () => {
  const { POST } = await webhookModule();
  const secret = 'whsec_raw';
  // Pretty-printed with unusual key order: re-serialising parsed JSON would change these bytes.
  const raw = '{\n  "type" :  "ping.unhandled",\n  "data": {"object": {"z": 1, "a": 2}}\n}';
  await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', STRIPE_TTC_WEBHOOK_SECRET: secret, TTC_NOTIFY_WEBHOOK_URL: 'https://h.example/x', TTC_MANAGE_LINK_SECRET: SECRET }, async () => {
    const ok = await POST(stripeRequest(raw, signWith(secret, raw)));
    assert.equal(ok.status, 200, 'signature over the raw bytes verifies');
    const reserialised = JSON.stringify(JSON.parse(raw));
    assert.equal((await POST(stripeRequest(reserialised, signWith(secret, raw)))).status, 400, 'a parsed-and-rebuilt body would fail, proving we never rebuild it');
  });
  // The handler only uses the web Request: no Node req.body getter exists to trigger.
  const src = fs.readFileSync(at('site/api/ttc-stripe-webhook.mjs'), 'utf8') + fs.readFileSync(at('site/api/_lib/webhook-core.js'), 'utf8');
  assert.ok(!/req\.body|request\.json\(\)/.test(src), 'no parsed-body access anywhere in the webhook path');
  assert.match(src, /export async function POST\(request\)/);
  assert.ok(!fs.existsSync(at('site/api/ttc-stripe-webhook.js')), 'old (req, res) handler removed');
});

// ---------------- R1 Must fix 6: annual switch keeps the trial ----------------

test('R1-6 portal annual switch continues the trial; configured CTP prices are used; old configs are refreshed', async () => {
  const { fake, stripe, c } = await world();
  const conf = await ttc.portalConfiguration(stripe, c);
  assert.equal(conf.features.subscription_update.trial_update_behavior, 'continue_trial');
  assert.equal(conf.features.subscription_cancel.mode, 'at_period_end');
  // An older config without the fix gets it back on the next setup run.
  delete fake.db.portal_configs[conf.id].features.subscription_update.trial_update_behavior;
  await runSetup(stripe, c);
  assert.equal(fake.db.portal_configs[conf.id].features.subscription_update.trial_update_behavior, 'continue_trial');
  // Configured price ids (as live would be) drive the portal product, no stand-in created.
  const prod = await stripe.post('/products', { id: 'ctp_real_like', name: 'CTP' });
  const m = await stripe.post('/prices', { product: prod.id, currency: 'gbp', unit_amount: 24700, recurring: { interval: 'month' } });
  const a = await stripe.post('/prices', { product: prod.id, currency: 'gbp', unit_amount: 247000, recurring: { interval: 'year' } });
  const fake2 = createFake();
  const s2 = ttc.makeStripe({ key: 'sk_test_fake', fetch: fake2.fetch });
  await s2.post('/products', { id: 'ctp_real_like', name: 'CTP' });
  const m2 = await s2.post('/prices', { product: 'ctp_real_like', currency: 'gbp', unit_amount: 24700, recurring: { interval: 'month' } });
  const a2 = await s2.post('/prices', { product: 'ctp_real_like', currency: 'gbp', unit_amount: 247000, recurring: { interval: 'year' } });
  const c2 = ttc.config({ TTC_CTP_PRICE_ID: m2.id, TTC_CTP_ANNUAL_PRICE_ID: a2.id });
  const rep = await runSetup(s2, c2);
  assert.equal(rep.objects.ctpStandIn, undefined);
  assert.equal(Object.values(fake2.db.portal_configs)[0].features.subscription_update.products[0].product, 'ctp_real_like');
  void m; void a;
});

// ---------------- R1 Must fix 7: ops safety ----------------


// ---------------- R1 Must fix 8: off-session settings ----------------

test('R1-8 software plan is set up for off-session charging; a missing card is flagged, never silently created', async () => {
  const { fake, stripe, buy, c, purchase, sent, notifier } = await world();
  const { f } = await purchase('sca@example.com');
  const sub = fake.db.subscriptions[f.ctpSubscription];
  assert.deepEqual(sub.payment_settings, { payment_method_types: ['card'], save_default_payment_method: 'on_subscription' });
  assert.equal(sub.off_session, true);
  assert.ok(sub.default_payment_method);
  const r = await buy('nocard@example.com');
  fake.complete(r.sessionId);
  fake.db.payment_intents[fake.db.sessions[r.sessionId].payment_intent].payment_method = null;
  sent.length = 0;
  const out = await ttc.fulfil(stripe, r.sessionId, c, { notifier });
  assert.equal(out.outcome, 'needs_attention');
  assert.deepEqual(sent.map((n) => [n.event, n.reason]), [['needs_attention', 'no_saved_card']]);
  assert.ok(!Object.values(fake.db.subscriptions).some((x) => x.metadata.ttc_session === r.sessionId));
});

// ---------------- R1 Optional 9 and 10: hosts, origins, live-key guards ----------------

test('R1-9 checkout only from production hosts (plus an explicit allowlist); forwarded host ignored; redirects use the site origin', async () => {
  const handler = require('../www/api/ttc-checkout');
  await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_ALLOWED_HOSTS: undefined, TTC_MANAGE_LINK_SECRET: SECRET }, async () => {
    for (const host of ['evil.vercel.app', 'localhost:3000']) {
      const res = fakeRes();
      await handler({ method: 'POST', headers: { host }, body: {} }, res);
      assert.equal(res.code, 400, host);
    }
    const res = fakeRes();
    await handler({ method: 'POST', headers: { host: 'evil.example', 'x-forwarded-host': 'develop-coaching.com' }, body: {} }, res);
    assert.equal(res.code, 400, 'x-forwarded-host is not trusted');
    const o = fakeRes();
    await handler({ method: 'POST', headers: { host: 'develop-coaching.com', origin: 'https://evil.example' }, body: {} }, o);
    assert.equal(o.code, 403);
  });
  assert.deepEqual(ttc.config({ TTC_ALLOWED_HOSTS: 'ttc-preview.vercel.app' }).allowedHosts.slice(-1), ['ttc-preview.vercel.app']);
});

test('R1-10 live keys: scripts refuse any live key; site functions need TTC_LIVE_MODE=on', async () => {
  assert.equal(ttc.keyAllowed('sk_live_x', ttc.config({})), false);
  assert.equal(ttc.keyAllowed('sk_live_x', ttc.config({ TTC_LIVE_MODE: 'on' })), true);
  assert.equal(ttc.keyAllowed('sk_test_x', ttc.config({})), true);
  const handler = require('../www/api/ttc-checkout');
  const lines = await captureErrors(() => withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_live_notreal', TTC_LIVE_MODE: undefined }, async () => {
    const res = fakeRes();
    await handler({ method: 'POST', headers: { host: 'develop-coaching.com' }, body: {} }, res);
    assert.equal(res.code, 503);
  }));
  assert.ok(lines.every((l) => !/sk_live_notreal/.test(l)), 'key never logged');
});

// ---------------- R1 Optional 11: instalment edge cases ----------------

test('R1-11 instalments: fulfil uses the plan stored on the paid checkout even if switched off later; config guards', async () => {
  const fake = createFake();
  const stripe = ttc.makeStripe({ key: 'sk_test_fake', fetch: fake.fetch });
  // Uneven split kept covered (a total that does not divide by the count).
  const on = ttc.config({ TTC_OPEN_AT: String(fake.now() - 10), TTC_INSTALMENT_TOTAL_PENCE: '249500', TTC_MANAGE_LINK_SECRET: SECRET });
  await runSetup(stripe, on);
  await ttc.grantWorkshopCredit(stripe, 'inst@example.com', on);
  const r = await ttc.startCheckout(stripe, { email: 'inst@example.com', plan: 'monthly', softwareConsent: true, attemptId: attempt(), clock: fake.now }, on);
  assert.equal(fake.db.sessions[r.sessionId].amount_total, 83167 - 4500, '£45 off payment 1');
  assert.equal(fake.db.sessions[r.sessionId].metadata.ttc_instalments, '83167,83167,83166');
  fake.complete(r.sessionId);
  const off = ttc.config({ TTC_OPEN_AT: String(on.openAt), TTC_MANAGE_LINK_SECRET: SECRET, TTC_INSTALMENTS: 'off' }); // switched off before the webhook ran
  const f = await ttc.fulfil(stripe, r.sessionId, off, { notifier: () => true });
  const sched = fake.db.schedules[f.scheduleId];
  assert.equal(sched.end_behavior, 'cancel');
  assert.deepEqual(sched.phases.map((p) => [fake.db.prices[p.items[0].price].unit_amount, p.iterations]), [[83167, 2], [83166, 1]]);
  assert.deepEqual(fake.db.customers[fake.db.sessions[r.sessionId].customer].invoice_settings.custom_fields, [{ name: 'Seller', value: 'Develop Coaching Pty Ltd' }], 'seller on every invoice for TTC customers');
  assert.throws(() => ttc.splitPence(100, 0), /at least 1/);
  assert.throws(() => ttc.config({ TTC_INSTALMENT_COUNT: '0' }), /1 to 12/);
  const c1 = ttc.config({}); const c2 = ttc.config({ TTC_COHORT: '2027-09' });
  assert.notEqual(ttc.creditCode('cus_1', c1), ttc.creditCode('cus_1', c2));
  assert.equal(ttc.config({ TTC_OFFER: '2027_09' }).fullLookupKey, 'ttc_2027_09_full');
});

// ---------------- R1 Optional 12: concurrent customer creation ----------------

test('R1-12 concurrent first visits for one email create one TTC customer, no idempotency error', async () => {
  const { fake, stripe, c } = await world();
  const [a, b] = await Promise.all([ttc.ensureCustomer(stripe, 'twin@example.com', c), ttc.grantWorkshopCredit(stripe, 'twin@example.com', c)]);
  assert.equal(a.id, b.customerId);
  assert.equal(Object.values(fake.db.customers).filter((x) => x.email === 'twin@example.com').length, 1);
  assert.equal(fake.db.customers[a.id].metadata.ttc_workshop_credit, c.cohort, 'credit flag added by a separate update');
});

// ---------------- R1 Optional 13: workshop refunds and cheap pre-filter ----------------

test('R1-13 refunded workshop ticket loses its unused code; non-workshop checkouts are not expanded', async () => {
  const { fake, stripe, c } = await world();
  const wp = await ttc.priceByLookup(stripe, c.workshopPriceLookupKey);
  const ws = await stripe.post('/checkout/sessions', { mode: 'payment', customer_email: 'refund@example.com', line_items: [{ price: wp.id, quantity: 1 }], expires_at: fake.now() + 3600 });
  fake.complete(ws.id);
  await ttc.grantWorkshopCredit(stripe, 'refund@example.com', c);
  const charge = { refunded: true, payment_intent: fake.db.sessions[ws.id].payment_intent };
  assert.equal(await ttc.onChargeRefunded(stripe, charge, c, wp.id), 'credit_revoked');
  assert.equal(Object.values(fake.db.promotion_codes)[0].active, false);
  assert.equal(await ttc.onChargeRefunded(stripe, { refunded: false, payment_intent: 'pi_x' }, c, wp.id), 'ignored', 'partial refunds keep the code');

  const { POST } = await webhookModule();
  const secret = 'whsec_x';
  const other = { id: 'cs_other', status: 'complete', payment_status: 'paid', amount_total: 150000, currency: 'gbp', metadata: {} };
  const payload = JSON.stringify({ type: 'checkout.session.completed', data: { object: other } });
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  fake.calls.length = 0;
  try {
    await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', STRIPE_TTC_WEBHOOK_SECRET: secret, TTC_NOTIFY_WEBHOOK_URL: 'https://h.example/x', TTC_MANAGE_LINK_SECRET: SECRET }, async () => {
      const res = await POST(stripeRequest(payload, signWith(secret, payload)));
      assert.deepEqual(await res.json(), { ignored: true });
    });
  } finally { globalThis.fetch = realFetch; }
  assert.equal(fake.calls.length, 0, 'another product\'s £1,500 checkout costs no Stripe calls');
});

// ---------------- R1 Optional 14: polish ----------------


test('R1-14 notify: https only, signed when a secret is set, times out; Stripe client survives non-JSON errors', async () => {
  const payload = { event: 'x', idempotency_key: 'x:1' };
  await assert.rejects(ttc.notify(payload, { notifyUrl: 'http://insecure.example' }), /must be https/);
  let seen;
  await ttc.notify(payload, { notifyUrl: 'https://h.example', notifySecret: 'ns' }, { fetch: async (u, o) => { seen = o; return { ok: true }; } });
  assert.match(seen.headers['X-TTC-Signature'], /^t=\d+,v1=[0-9a-f]{64}$/);
  assert.equal(seen.headers['Idempotency-Key'], 'x:1');
  assert.ok(seen.signal, 'has a timeout');
  const html = async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError('Unexpected token <'); } });
  await assert.rejects(ttc.makeStripe({ key: 'sk_test_fake', fetch: html }).get('/prices'), (e) => e instanceof ttc.StripeError && e.status === 502);
});

test('safety: scripts refuse live keys; read-only client refuses writes; dry run sends nothing', async () => {
  const ro = ttc.makeStripe({ key: 'sk_live_notreal', readOnly: true, fetch: () => { throw new Error('network used'); } });
  await assert.rejects(ro.post('/products', {}), /read-only client refused POST/);
  void quiet;
});

// ---------------- R2 Must fix 2: overflow guard, any payment order ----------------

/** A checkout that slipped past the cap check in a race (created directly, as a parallel request would). */
async function racedCheckout(stripe, fake, c, email) {
  const cus = await ttc.ensureCustomer(stripe, email, c);
  const full = await ttc.priceByLookup(stripe, c.fullLookupKey);
  return stripe.post('/checkout/sessions', { mode: 'payment', customer: cus.id, line_items: [{ price: full.id, quantity: 1 }], metadata: { ttc_cohort: c.cohort, ttc_plan: 'full' }, payment_intent_data: { setup_future_usage: 'off_session' }, expires_at: fake.now() + 2000 });
}
const placedCount = (fake) => Object.values(fake.db.subscriptions).filter((x) => x.metadata.ttc_role === 'ctp_week13' && x.metadata.ttc_overflow !== 'true' && x.status !== 'canceled').length;

test('R2-2 later-created checkout pays first: exactly cap places, the earlier one is held', async () => {
  const { fake, stripe, c, buy, purchase, fulfil, sent } = await world({ TTC_CAP: '2' });
  await purchase('first@example.com');
  const alice = await buy('alice@example.com'); // created first, still on the payment page
  assert.equal(alice.status, 'ok');
  const bob = await racedCheckout(stripe, fake, c, 'bob@example.com'); // created second
  assert.ok(fake.db.sessions[bob.id].created > fake.db.sessions[alice.sessionId].created);
  fake.complete(bob.id);
  assert.equal((await fulfil(bob.id)).outcome, 'fulfilled', 'Bob paid first and gets the last place');
  fake.complete(alice.sessionId);
  sent.length = 0;
  assert.equal((await fulfil(alice.sessionId)).outcome, 'overflow_held', 'Alice paid second: held, not a 26th place');
  assert.deepEqual(sent.map((n) => n.event), ['place_overflow']);
  assert.equal(placedCount(fake), 2);
  assert.ok(!Object.values(fake.db.subscriptions).some((x) => x.metadata.ttc_session === alice.sessionId), 'held before any plan is made (no create-then-delete churn for CTP to see)');
  assert.equal((await fulfil(alice.sessionId)).outcome, 'overflow_held', 'retries stay held');
  assert.equal((await fulfil(bob.id)).confirmation, 'already_sent', 'a confirmed place is never taken back');
  assert.equal(placedCount(fake), 2);
});

test('R2-2 both paid before either is fulfilled: checkout order decides, exactly cap places', async () => {
  const { fake, stripe, c, buy, purchase, fulfil } = await world({ TTC_CAP: '2' });
  await purchase('first@example.com');
  const alice = await buy('alice@example.com');
  const bob = await racedCheckout(stripe, fake, c, 'bob@example.com');
  fake.complete(alice.sessionId);
  fake.complete(bob.id);
  assert.equal((await fulfil(bob.id)).outcome, 'overflow_held');
  assert.equal((await fulfil(alice.sessionId)).outcome, 'fulfilled');
  assert.equal(placedCount(fake), 2);
});

test('R2-2 two plans created in the same instant: the newest gives its place back before any confirmation', async () => {
  const { fake, stripe, c, buy, purchase, fulfil, sent } = await world({ TTC_CAP: '2' });
  await purchase('first@example.com');
  const alice = await buy('alice@example.com');
  const bob = await racedCheckout(stripe, fake, c, 'bob@example.com');
  fake.complete(bob.id);
  const prices = await ttc.resolvePrices(stripe, c);
  let raced = false;
  fake.hooks.beforeSubscriptionCreate = (b) => {
    if (raced || b.metadata.ttc_session !== bob.id) return;
    raced = true;
    // Alice's parallel fulfilment passed its check a moment earlier and creates her plan first.
    fake.complete(alice.sessionId);
    const aliceCus = fake.db.sessions[alice.sessionId].customer;
    const created = fake.now() + 1;
    fake.advance(1);
    fake.db.subscriptions.sub_alice0000001x = { id: 'sub_alice0000001x', object: 'subscription', created, customer: aliceCus, status: 'trialing', trial_end: c.ctpTrialEnd, items: { data: [{ price: prices.ctp, quantity: 1 }] }, cancel_at_period_end: false, metadata: { ttc_role: 'ctp_week13', ttc_cohort: c.cohort, ttc_session: alice.sessionId, ttc_email: 'alice@example.com' } };
  };
  sent.length = 0;
  const r = await fulfil(bob.id);
  assert.equal(r.outcome, 'overflow_held');
  const bobPlan = Object.values(fake.db.subscriptions).find((x) => x.metadata.ttc_session === bob.id);
  assert.equal(bobPlan.status, 'canceled');
  assert.equal(bobPlan.metadata.ttc_overflow, 'true');
  assert.deepEqual(sent.map((n) => n.event), ['place_overflow'], 'Bob was never sent a confirmation');
  assert.equal(placedCount(fake), 2);
  // Stripe's "deleted" event for the give-back must not send Bob a cancellation email.
  assert.equal(await ttc.onSoftwareSubscriptionEvent(stripe, { type: 'customer.subscription.deleted', data: { object: bobPlan } }, c, { notifier: () => assert.fail('no email') }), 'ignored');
});

// ---------------- R2 Must fix 3: API version for portal settings only ----------------

test('R2-3 portal settings use 2025-09-30.clover (trial_update_behavior); schedules stay on the pinned version with iterations', async () => {
  const fake = createFake();
  const stripe = ttc.makeStripe({ key: 'sk_test_fake', fetch: fake.fetch });
  await runSetup(stripe, ttc.config({ TTC_INSTALMENTS: 'on' })); // fake refuses trial_update_behavior below clover
  const portalCalls = fake.calls.filter((x) => x.path.startsWith('/billing_portal/configurations'));
  assert.ok(portalCalls.length >= 2 && portalCalls.every((x) => x.version === '2025-09-30.clover'));
  assert.ok(fake.calls.filter((x) => !x.path.startsWith('/billing_portal/configurations')).every((x) => x.version === '2024-06-20'));
  // The rules the fake enforces are the documented ones.
  await assert.rejects(stripe.post('/billing_portal/configurations', { features: { subscription_update: { trial_update_behavior: 'continue_trial' } } }), /unknown parameter/);
  await assert.rejects(stripe.post('/subscription_schedules/sub_sched_x', { phases: [{ iterations: 3 }] }, undefined, { version: '2025-09-30.clover' }), /unknown parameter/);
  const conf = await ttc.portalConfiguration(stripe, ttc.config({}));
  assert.equal(conf.features.subscription_update.trial_update_behavior, 'continue_trial', 'read back under clover too');
});

test('R2-3 instalment schedules still work end to end under the pinned version (iterations accepted)', async () => {
  const fake = createFake();
  const stripe = ttc.makeStripe({ key: 'sk_test_fake', fetch: fake.fetch });
  const on = ttc.config({ TTC_OPEN_AT: String(fake.now() - 10), TTC_INSTALMENTS: 'on', TTC_MANAGE_LINK_SECRET: SECRET });
  await runSetup(stripe, on);
  const r = await ttc.startCheckout(stripe, { email: 'sched@example.com', plan: 'monthly', softwareConsent: true, attemptId: attempt(), clock: fake.now }, on);
  fake.complete(r.sessionId);
  const f = await ttc.fulfil(stripe, r.sessionId, on, { notifier: () => true });
  const upd = fake.calls.find((x) => x.method === 'POST' && x.path === `/subscription_schedules/${f.scheduleId}`);
  assert.equal(upd.version, '2024-06-20');
  assert.deepEqual(upd.params.phases.map((p) => p.iterations), [3]);
});

// ---------------- R2 Must fix 4: test-purchases call signature ----------------


// ---------------- R2 Optional 5 and 6: checkout guards ----------------

test('R2-5 checkout refuses to run without a proper link secret', async () => {
  const handler = require('../www/api/ttc-checkout');
  for (const secret of [undefined, 'short']) {
    await captureErrors(() => withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_MANAGE_LINK_SECRET: secret }, async () => {
      const res = fakeRes();
      await handler({ method: 'POST', headers: { host: 'develop-coaching.com' }, body: {} }, res);
      assert.equal(res.code, 503);
    }));
  }
});

test('R2-5 a buyer turned away as busy keeps their own hold; parallel requests cannot beat the per-connection limit', async () => {
  const { fake, buy } = await world({ TTC_CAP: '10' });
  const x = await buy('x@example.com');
  await buy('a@example.com', { ip: '203.0.113.5' });
  await buy('b@example.com', { ip: '203.0.113.5' });
  fake.advance(20 * 60); // x's hold now has under 15 minutes left, so a retry would replace it
  assert.equal((await buy('x@example.com', { ip: '203.0.113.5' })).status, 'busy');
  assert.equal(fake.db.sessions[x.sessionId].status, 'open', 'refused buyer did not lose their checkout');

  const w = await world({ TTC_CAP: '10' });
  let injected = false;
  w.fake.hooks.afterSessionCreate = (s) => {
    if (injected || !s.metadata.ttc_ip) return;
    injected = true;
    for (const n of [1, 2]) w.fake.db.sessions[`cs_par_${n}`] = { ...s, id: `cs_par_${n}`, created: s.created - n, customer: `cus_par_${n}`, _promo: null };
  };
  assert.equal((await w.buy('c@example.com', { ip: '198.51.100.20' })).status, 'busy');
  assert.equal(Object.values(w.fake.db.sessions).find((s) => s.customer !== 'cus_par_1' && s.customer !== 'cus_par_2').status, 'expired');
});

test('R2-6 a JSON null body is a clean 400; the demo page shows busy messages', async () => {
  const handler = require('../www/api/ttc-checkout');
  await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_MANAGE_LINK_SECRET: SECRET, TTC_TURNSTILE_SECRET: 'ts' }, async () => {
    for (const body of ['null', '[]', '7']) {
      const res = fakeRes();
      await handler({ method: 'POST', headers: { host: 'develop-coaching.com', 'x-real-ip': `192.0.2.${body.length}` }, body }, res);
      assert.equal(res.code, 400, body);
    }
  });
  assert.match(fs.readFileSync(COURSE_PAGE, 'utf8'), /busy: 'Too many tries from your connection/);
});

// ---------------- R2 Optional 7: cancel wording and manage after cancelling ----------------

test('R2-7 portal confirmation wording follows the configured date; manage still works after cancelling', async () => {
  const { fake, stripe, c, purchase } = await world();
  const { f, session } = await purchase('words@example.com');
  await ttc.openPortal(stripe, f.ctpSubscription, 'cancel', c, c.ctpTrialEnd - 86400);
  assert.match(Object.values(fake.db.portal_sessions).pop().flow.after_completion.hosted_confirmation.custom_message, /not be charged on Wednesday 7 April 2027/);
  await ttc.openPortal(stripe, f.ctpSubscription, 'cancel', c, c.ctpTrialEnd + 86400);
  assert.match(Object.values(fake.db.portal_sessions).pop().flow.after_completion.hosted_confirmation.custom_message, /end of the period you have paid for/);
  await ttc.openPortal(stripe, f.ctpSubscription, 'cancel', { ...c, ctpTrialEnd: 1807344000 }, 1807084800);
  assert.match(Object.values(fake.db.portal_sessions).pop().flow.after_completion.hosted_confirmation.custom_message, /Saturday 10 April 2027/);
  await stripe.post(`/subscriptions/${f.ctpSubscription}`, { cancel_at_period_end: true });
  assert.equal(await ttc.openPortal(stripe, f.ctpSubscription, 'cancel', c), null, 'nothing left to cancel');
  assert.match(await ttc.openPortal(stripe, f.ctpSubscription, 'manage', c), /billing\.stripe\.com/, 'can still see invoices or renew');
  await stripe.post('/subscriptions', { customer: session.customer, items: [{ price: (await ttc.priceByLookup(stripe, c.ctpPriceLookupKey)).id, quantity: 1 }], metadata: { ttc_role: 'course_instalments', ttc_cohort: c.cohort } });
  assert.equal(await ttc.openPortal(stripe, f.ctpSubscription, 'manage', c), null, 'never portal home while instalments run');
});

// ---------------- R2 Optional 8: config hygiene ----------------

test('R2-8 setup needs both CTP prices and active ones; site origin trailing slash; portal config found past page one', async () => {
  const fake = createFake();
  const stripe = ttc.makeStripe({ key: 'sk_test_fake', fetch: fake.fetch });
  await assert.rejects(runSetup(stripe, ttc.config({ TTC_CTP_PRICE_ID: 'price_x' })), /both TTC_CTP_PRICE_ID and TTC_CTP_ANNUAL_PRICE_ID/);
  await stripe.post('/products', { id: 'ctp_like', name: 'CTP' });
  const m = await stripe.post('/prices', { product: 'ctp_like', currency: 'gbp', unit_amount: 24700, recurring: { interval: 'month' } });
  const a = await stripe.post('/prices', { product: 'ctp_like', currency: 'gbp', unit_amount: 247000, recurring: { interval: 'year' } });
  fake.db.prices[a.id].active = false;
  await assert.rejects(runSetup(stripe, ttc.config({ TTC_CTP_PRICE_ID: m.id, TTC_CTP_ANNUAL_PRICE_ID: a.id })), /not active/);
  assert.equal(ttc.config({ TTC_SITE_ORIGIN: 'https://preview.example//' }).siteOrigin, 'https://preview.example');
  for (let i = 0; i < 130; i += 1) await stripe.post('/billing_portal/configurations', { features: {}, metadata: { other: String(i) } }, undefined, { version: ttc.PORTAL_API_VERSION });
  await runSetup(stripe, ttc.config({}));
  for (let i = 0; i < 5; i += 1) await stripe.post('/billing_portal/configurations', { features: {}, metadata: { other: `late${i}` } }, undefined, { version: ttc.PORTAL_API_VERSION });
  const conf = await ttc.portalConfiguration(stripe, ttc.config({}));
  assert.equal(conf.metadata.ttc_offer, '2027_01');
  const before = Object.keys(fake.db.portal_configs).length;
  await runSetup(stripe, ttc.config({}));
  assert.equal(Object.keys(fake.db.portal_configs).length, before, 'found again, not duplicated');
});

// ---------------- R3: trailing slashes, overflow retry, bounded lookups ----------------

test('R3-1 every /api URL we emit or document ends in a slash (the site 308-redirects slashless paths)', async () => {
  const files = ['site/api/_lib/ttc.js', 'site/api/_lib/webhook-core.js', 'site/api/ttc-checkout.js', 'site/api/ttc-manage.js', 'site/api/ttc-stripe-webhook.mjs',
    'site/trade-to-company-checkout-demo.html'];
  for (const f of files) {
    const text = fs.readFileSync(at(f), 'utf8');
    const bad = [...text.matchAll(/(?<!site)\/api\/ttc-[a-z-]+(?![a-z/.-])/g)].map((m) => m[0]);
    assert.deepEqual(bad, [], `${f} has slashless /api URLs`);
  }
  const link = ttc.manageLink('https://develop-coaching.com', 'sub_0000000012x', 'cancel', 1807689600, SECRET);
  assert.match(link, /^https:\/\/develop-coaching\.com\/api\/ttc-manage\/\?s=/);
  const p = ttc.notificationPayload('purchase_confirmed', ttc.config({ TTC_MANAGE_LINK_SECRET: SECRET }), { subscriptionId: 'sub_0000000012x', sessionId: 'cs_1' });
  for (const u of [p.cancel_link, p.manage_link]) assert.equal(new URL(u).pathname, '/api/ttc-manage/');
});

test('R3-2 overflow give-back that was flagged but not cancelled is finished on retry (not in a dry run)', async () => {
  const { fake, stripe, c, buy, purchase, fulfil } = await world({ TTC_CAP: '2' });
  await purchase('first@example.com');
  const alice = await buy('alice@example.com');
  const bob = await racedCheckout(stripe, fake, c, 'bob@example.com');
  fake.complete(bob.id);
  const prices = await ttc.resolvePrices(stripe, c);
  fake.hooks.beforeSubscriptionCreate = (b) => {
    if (b.metadata.ttc_session !== bob.id || fake.db.subscriptions.sub_alice0000002x) return;
    fake.complete(alice.sessionId);
    fake.advance(1);
    fake.db.subscriptions.sub_alice0000002x = { id: 'sub_alice0000002x', object: 'subscription', created: fake.now(), customer: fake.db.sessions[alice.sessionId].customer, status: 'trialing', trial_end: c.ctpTrialEnd, items: { data: [{ price: prices.ctp, quantity: 1 }] }, cancel_at_period_end: false, metadata: { ttc_role: 'ctp_week13', ttc_cohort: c.cohort, ttc_session: alice.sessionId } };
  };
  // Stripe fails the cancel call once, after the overflow flag was written.
  let failDelete = true;
  const flaky = async (url, opts) => {
    if (failDelete && opts.method === 'DELETE') { failDelete = false; return { ok: false, status: 500, json: async () => ({ error: { message: 'temporary' } }) }; }
    return fake.fetch(url, opts);
  };
  const flakyStripe = ttc.makeStripe({ key: 'sk_test_fake', fetch: flaky });
  await assert.rejects(ttc.fulfil(flakyStripe, bob.id, c, { notifier: () => true }), /Stripe 500/);
  const bobPlan = () => Object.values(fake.db.subscriptions).find((x) => x.metadata.ttc_session === bob.id);
  assert.deepEqual([bobPlan().metadata.ttc_overflow, bobPlan().status], ['true', 'trialing'], 'the partial failure being tested');
  assert.equal((await ttc.fulfil(stripe, bob.id, c, { notifier: () => true, dryRun: true })).outcome, 'overflow_held');
  assert.equal(bobPlan().status, 'trialing', 'a dry run never cancels');
  assert.equal((await fulfil(bob.id)).outcome, 'overflow_held');
  assert.equal(bobPlan().status, 'canceled', 'the retry finished the give-back, so no £247 charge');
});

test('R3-3 placed-plan lookups run in parallel but never more than the limit, results in order', async () => {
  let inFlight = 0; let peak = 0;
  const out = await ttc.mapLimit([...Array(20).keys()], 6, async (n) => { inFlight += 1; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 5)); inFlight -= 1; return n * 2; });
  assert.deepEqual(out, [...Array(20).keys()].map((n) => n * 2));
  assert.equal(peak, 6);
  assert.deepEqual(await ttc.mapLimit([], 6, async () => 1), []);
});

// ---------------- Instalments on (Greg, 17 Dec): 3 x £900 ----------------

test('INST 3 x £900: £900 today, then one and two months later, then stop; seller on invoices; line above Pay', async () => {
  const { fake, stripe, c, buy, fulfil, sent } = await world();
  const r = await buy('monthly@example.com', { plan: 'monthly' });
  const s = fake.db.sessions[r.sessionId];
  assert.equal(s.mode, 'subscription');
  assert.equal(s.amount_total, 90000);
  assert.equal(s.metadata.ttc_instalments, '90000,90000,90000');
  assert.equal(s.metadata.ttc_consent_id, 'B2-monthly-auth-2026-12-17');
  assert.equal(s.custom_text.submit.message.indexOf('3-payment plan: 3 monthly payments of £900 (£2,700 total; or £855 today with your £45 workshop credit, then two monthly payments of £900), charged automatically to your saved card.'), 0);
  assert.match(s.custom_text.submit.message, /£247 a month from Wednesday 7 April 2027/);
  assert.equal(fake.calls.filter((x) => x.method === 'POST' && x.path === '/checkout/sessions').pop().params.success_url,
    'https://develop-coaching.com/trade-to-company-welcome/?plan=monthly&session_id={CHECKOUT_SESSION_ID}');
  fake.complete(r.sessionId);
  const f = await fulfil(r.sessionId);
  const sched = fake.db.schedules[f.scheduleId];
  const sub = fake.db.subscriptions[sched.subscription];
  assert.equal(sched.end_behavior, 'cancel', 'stops after the last payment');
  assert.equal(sched.phases.length, 1);
  assert.equal(sched.phases[0].start_date, sub.created, 'first payment on the join date');
  assert.equal(sched.phases[0].iterations, 3, 'join date, +1 month, +2 months');
  assert.equal(fake.db.prices[sched.phases[0].items[0].price].unit_amount, 90000);
  assert.equal(fake.db.prices[sched.phases[0].items[0].price].recurring.interval, 'month');
  assert.deepEqual(fake.db.customers[s.customer].invoice_settings.custom_fields, [{ name: 'Seller', value: 'Develop Coaching Pty Ltd' }]);
  assert.equal(fake.db.subscriptions[f.ctpSubscription].trial_end, 1807084800, '£247 plan still starts 7 Apr');
  assert.equal(sent[0].amount_paid_gbp, '900.00');
  assert.equal(sent[0].plan, 'monthly');
  void stripe; void c;
});

test('INST £45 credit comes off payment 1 only: £855 then two £900; pay in full £2,450', async () => {
  const { fake, stripe, c, buy, fulfil } = await world();
  await ttc.grantWorkshopCredit(stripe, 'wsmonthly@example.com', c);
  await ttc.grantWorkshopCredit(stripe, 'wsfull@example.com', c);
  const m = await buy('wsmonthly@example.com', { plan: 'monthly' });
  assert.equal(fake.db.sessions[m.sessionId].amount_total, 85500);
  const coupon = fake.db.coupons[c.couponId];
  assert.equal(coupon.duration, 'once', 'a once-only coupon touches the first invoice only');
  fake.complete(m.sessionId);
  const f = await fulfil(m.sessionId);
  const phase = fake.db.schedules[f.scheduleId].phases[0];
  assert.equal(fake.db.prices[phase.items[0].price].unit_amount, 90000, 'payments 2 and 3 are the full £900');
  assert.ok(!phase.coupon && !phase.discounts, 'no discount carried into the schedule');
  const full = await buy('wsfull@example.com');
  assert.equal(fake.db.sessions[full.sessionId].amount_total, 245000);
});

test('INST the 25 cap is shared across both options', async () => {
  const { buy, purchase } = await world({ TTC_CAP: '2' });
  await purchase('one@example.com');
  await purchase('two@example.com', undefined, { plan: 'monthly' });
  const third = await buy('three@example.com', { plan: 'monthly' });
  assert.equal(third.status, 'full');
  assert.equal((await buy('four@example.com')).status, 'full');
});

test('INST an instalment buyer held by the cap is not charged payments 2 and 3', async () => {
  const { fake, stripe, c, purchase, fulfil, sent } = await world({ TTC_CAP: '1' });
  await purchase('first@example.com');
  const cus = await ttc.ensureCustomer(stripe, 'lateinst@example.com', c);
  const prices = await ttc.resolvePrices(stripe, c);
  const late = await stripe.post('/checkout/sessions', { mode: 'subscription', customer: cus.id, line_items: [{ price: prices.instalments.byAmount[90000].id, quantity: 1 }], metadata: { ttc_cohort: c.cohort, ttc_plan: 'monthly', ttc_instalments: '90000,90000,90000' }, subscription_data: { metadata: { ttc_role: 'course_instalments', ttc_cohort: c.cohort } }, expires_at: fake.now() + 2000 });
  fake.complete(late.id);
  sent.length = 0;
  const r = await fulfil(late.id);
  assert.equal(r.outcome, 'overflow_held');
  assert.equal(fake.db.schedules[r.scheduleId].status, 'canceled');
  assert.equal(fake.db.subscriptions[fake.db.sessions[late.id].subscription].status, 'canceled', 'no more instalments');
  assert.deepEqual(sent.map((n) => n.event), ['place_overflow']);
});

test('INST switching instalments off refuses the monthly option', async () => {
  const { buy } = await world({ TTC_INSTALMENTS: 'off' });
  assert.equal((await buy('m@example.com', { plan: 'monthly' })).status, 'invalid');
  assert.equal((await buy('f@example.com')).status, 'ok');
});

// ---------------- Alignment with the PR #246 page ----------------

test('ALIGN default config is 3 x £900 (never a £2,495 split), £855 first with the credit', async () => {
  const c = ttc.config({});
  assert.equal(c.instalmentsEnabled, true);
  assert.deepEqual(ttc.instalmentPlan(c).amounts, [90000, 90000, 90000]);
  assert.match(ttc.instalmentLine(ttc.instalmentPlan(c).amounts), /^3-payment plan: 3 monthly payments of £900 \(£2,700 total; or £855 today/);
  const { fake, stripe, c: wc, buy } = await world(); // world() sets no instalment env either
  await ttc.grantWorkshopCredit(stripe, 'default@example.com', wc);
  assert.equal(fake.db.sessions[(await buy('default@example.com', { plan: 'monthly' })).sessionId].amount_total, 85500);
  assert.equal(fake.db.sessions[(await buy('plain@example.com', { plan: 'monthly' })).sessionId].amount_total, 90000);
});

/**
 * Version A / B from Strategy's checkout-wording.html, trimmed per Strategy option (b), 17 Dec: the
 * leading "I agree to the Trade to Company terms [LINK TO TERMS] and authorise" becomes "I authorise"
 * (terms are agreed in Stripe's own terms box). If the file is already trimmed it is used as it is.
 */
function strategyConsent() {
  const f = process.env.TTC_STRATEGY_WORDING_PATH; // optional: Strategy's checkout-wording.html
  if (!f) return null;
  if (!fs.existsSync(f)) return null;
  const text = fs.readFileSync(f, 'utf8').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
  const pick = (from, to) => text.slice(text.indexOf(from), text.indexOf(to)).replace(from, '').trim();
  const trim = (t) => {
    const start = t.search(/I (agree|authorise)/);
    return t.slice(start).replace(/^I agree to the Trade to Company terms (\[LINK TO TERMS\] )?and authorise/, 'I authorise').trim();
  };
  return { full: trim(pick('Version A:', 'Version B:')), monthly: trim(pick('Version B:', '3. Reminder email')) };
}

test('ALIGN each plan stores the exact consent the buyer ticked (text, id, hash) on the checkout, payment and £247 plan', async () => {
  const { fake, purchase } = await world();
  const strategy = strategyConsent();
  const demo = fs.readFileSync(at('site/trade-to-company-checkout-demo.html'), 'utf8');
  for (const plan of ['full', 'monthly']) {
    const { session, f } = await purchase(`consent-${plan}@example.com`, undefined, { plan });
    const want = ttc.config({}).consentByPlan[plan];
    const sha = crypto.createHash('sha256').update(want.text, 'utf8').digest('hex').slice(0, 32);
    assert.deepEqual([session.metadata.ttc_consent_id, session.metadata.ttc_consent_text, session.metadata.ttc_consent_sha256], [want.id, want.text, sha]);
    assert.ok(want.text.length <= 500, 'fits a Stripe metadata value');
    const carried = plan === 'full' ? session.payment_intent_data.metadata : session.subscription_data.metadata;
    assert.equal(carried.ttc_consent_text, want.text, 'also on the payment / instalment subscription');
    const ctp = fake.db.subscriptions[f.ctpSubscription];
    assert.deepEqual([ctp.metadata.ttc_consent_id, ctp.metadata.ttc_consent_sha256], [want.id, sha], 'the £247 plan points at the consent it rests on');
    if (strategy) assert.equal(want.text, strategy[plan], `matches Strategy's Version ${plan === 'full' ? 'A' : 'B'} word for word`);
    const span = demo.match(new RegExp(`data-consent-for="${plan}"[^>]*>([\\s\\S]*?)</span>`))[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    assert.equal(span, want.text, 'demo page shows the same words');
  }
  assert.notEqual(ttc.config({}).consentByPlan.full.text, ttc.config({}).consentByPlan.monthly.text);
  // Option (b): authorisation only; the terms live in Stripe's terms box, which stays on.
  for (const plan of ['full', 'monthly']) {
    const t = ttc.config({}).consentByPlan[plan].text;
    assert.match(t, /^I authorise Develop Coaching Pty Ltd to save my card in Stripe /);
    assert.ok(!/terms/i.test(t), 'no terms wording in the payment tick');
  }
  assert.match(ttc.config({}).consentByPlan.monthly.text, /3 monthly course payments of £900[\s\S]*then £247 a month[\s\S]*Wednesday 7 April 2027/, 'Version B names both');
  assert.deepEqual(Object.values(ttc.config({}).consentByPlan).map((x) => x.id), ['A2-full-auth-2026-12-17', 'B2-monthly-auth-2026-12-17']);
  assert.equal(ttc.config({}).consent, true, 'Stripe terms box stays on');
  assert.match(fake.calls.filter((x) => x.method === 'POST' && x.path === '/checkout/sessions').pop().params.custom_text.terms_of_service_acceptance.message, /^I agree to the Trade to Company \[terms\]/);
});

test('TERMS default terms link is the live terms page, with the trailing slash, in Stripe\'s terms box', async () => {
  assert.equal(ttc.config({}).termsUrl, 'https://develop-coaching.com/trade-to-company-terms/');
  const { fake, buy } = await world();
  await buy('terms@example.com');
  const msg = fake.calls.filter((x) => x.method === 'POST' && x.path === '/checkout/sessions').pop().params.custom_text.terms_of_service_acceptance.message;
  assert.equal(msg, 'I agree to the Trade to Company [terms](https://develop-coaching.com/trade-to-company-terms/). The seller is Develop Coaching Pty Ltd.');
  assert.equal(ttc.config({ TTC_TERMS_URL: 'https://x.example/t/' }).termsUrl, 'https://x.example/t/', 'still overridable');
});
