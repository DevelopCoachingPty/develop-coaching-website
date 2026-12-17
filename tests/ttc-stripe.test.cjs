'use strict';
// Trade to Company checkout: Option A (card saved for every buyer, software opt-in later, no automatic
// plan), no place limit, 3 x £900 with its own tick, £45 customer-restricted workshop credit.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const { execFileSync, spawnSync } = require('child_process');
const path = require('path');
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
const SECRET = 's'.repeat(40);
const attempt = () => crypto.randomUUID();
const CARD_NOTICE = 'We save your card so you can add the software later with one tap if you want it. You will not be charged for software unless you choose it.';
const TICK = 'I authorise Develop Coaching Pty Ltd to take my 3 monthly course payments of £900 from this card. If you have a £45 workshop credit, it comes off the first payment.';
const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex').slice(0, 32);

async function world(env = {}, fakeOpts = {}) {
  const fake = createFake(fakeOpts);
  const stripe = ttc.makeStripe({ key: 'sk_test_fake', fetch: fake.fetch });
  const c = ttc.config({ TTC_OPEN_AT: String(fake.now() - 10), TTC_SIGNING_SECRET: SECRET, ...env });
  await runSetup(stripe, c);
  const sent = [];
  const notifier = (p) => { sent.push(p); return true; };
  const fulfil = (id) => ttc.fulfil(stripe, id, c, { notifier });
  /** Like the join form: 3-payment buyers tick the plain wording, and re-tick if the server swaps it. */
  const buy = async (email, extra = {}) => {
    const input = { email, businessName: 'Test Builders Ltd', plan: 'full', attemptId: attempt(), clock: fake.now, ...extra };
    if (input.plan === 'monthly' && extra.paymentConsent === undefined) { input.paymentConsent = true; input.consentId = input.consentId || ttc.instalmentConsent(c).id; }
    let r = await ttc.startCheckout(stripe, input, c);
    return r;
  };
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
const sessionPosts = (fake) => fake.calls.filter((x) => x.method === 'POST' && x.path === '/checkout/sessions');

// ---------------- Option A: card saved, no software plan ----------------

test('A pay in full: £2,495, card saved, card notice near Pay, no tick, no software anything', async () => {
  const { fake, purchase, fulfil, sent } = await world();
  const { session } = await purchase('full@example.com', { last4: '1881' }, { businessName: '  One  Build Ltd ' });
  const p = sessionPosts(fake).pop().params;
  assert.equal(session.amount_total, 249500);
  assert.equal(session.mode, 'payment');
  assert.equal(p.payment_intent_data.setup_future_usage, 'off_session', 'card saved for a later one-tap opt-in');
  assert.equal(p.custom_text.submit.message, CARD_NOTICE);
  assert.equal(p.custom_text.terms_of_service_acceptance.message, 'I agree to the Trade to Company [terms](https://develop-coaching.com/trade-to-company-terms/). The seller is Develop Coaching Pty Ltd.');
  assert.equal(p.consent_collection.terms_of_service, 'required');
  assert.deepEqual([session.metadata.ttc_card_notice_id, session.metadata.ttc_card_notice_text, session.metadata.ttc_card_notice_sha256], ['N1-card-2026-12-17', CARD_NOTICE, sha(CARD_NOTICE)]);
  assert.equal(session.metadata.ttc_consent_id, undefined, 'no tick for pay in full');
  assert.equal(p.success_url, 'https://develop-coaching.com/trade-to-company-welcome/?plan=full&session_id={CHECKOUT_SESSION_ID}');
  assert.equal(Object.keys(fake.db.subscriptions).length, 0, 'no subscription at all');
  const cus = fake.db.customers[session.customer];
  assert.equal(cus.invoice_settings.default_payment_method, fake.db.payment_intents[session.payment_intent].payment_method, 'saved card is the default');
  assert.equal(cus.metadata.business_name, 'One Build Ltd');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event, 'purchase_confirmed');
  assert.equal(sent[0].card_last4, '1881');
  assert.ok(!JSON.stringify(sent[0]).match(/247|software|cancel_link|trial|reminder/i), 'no software lines in the confirmation');
  assert.equal((await fulfil(session.id)).confirmation, 'already_sent');
  assert.equal(sent.length, 1);
});

test('A 3 x £900: card saved for the course payments, required tick stored, schedule stops after payment 3', async () => {
  const { fake, buy, fulfil, sent } = await world();
  const r = await buy('monthly@example.com', { plan: 'monthly' });
  const s = fake.db.sessions[r.sessionId];
  assert.equal(s.mode, 'subscription');
  assert.equal(s.amount_total, 90000);
  assert.deepEqual([s.metadata.ttc_consent_id, s.metadata.ttc_consent_text, s.metadata.ttc_consent_sha256], ['C2-monthly-2026-12-17', TICK, sha(TICK)]);
  assert.equal(s.metadata.ttc_card_notice_text, CARD_NOTICE);
  assert.equal(s.subscription_data.metadata.ttc_consent_text, TICK, 'also on the instalment subscription');
  assert.equal(s.custom_text.submit.message, `3-payment plan: 3 monthly payments of £900 (£2,700 total; or £855 today with your £45 workshop credit, then two monthly payments of £900), charged automatically to your saved card. ${CARD_NOTICE}`);
  fake.complete(r.sessionId);
  const f = await fulfil(r.sessionId);
  const sched = fake.db.schedules[f.scheduleId];
  assert.equal(sched.end_behavior, 'cancel');
  assert.deepEqual(sched.phases.map((ph) => [fake.db.prices[ph.items[0].price].unit_amount, ph.iterations, ph.start_date]), [[90000, 3, fake.db.subscriptions[sched.subscription].created]]);
  assert.deepEqual(Object.values(fake.db.subscriptions).map((x) => x.metadata.ttc_role), ['course_instalments'], 'the only subscription is the course instalments');
  assert.ok(fake.db.customers[s.customer].invoice_settings.default_payment_method);
  assert.equal(sent[0].instalments_gbp, '900.00,900.00,900.00');
});

test('A the 3-payment tick is required; pay in full needs none', async () => {
  const { fake, buy } = await world();
  const r = await buy('notick@example.com', { plan: 'monthly', paymentConsent: false });
  assert.equal(r.status, 'invalid');
  assert.match(r.message, /3 monthly course payments/);
  assert.equal(Object.keys(fake.db.sessions).length, 0);
  assert.equal((await buy('full-notick@example.com')).status, 'ok');
});

test('ONE-TICK the same wording and the same answer for every email; the credit applies silently on Stripe\'s page', async () => {
  const { fake, stripe, c, buy } = await world();
  await ttc.grantWorkshopCredit(stripe, 'ws@example.com', c);
  const ws = await buy('ws@example.com', { plan: 'monthly' });
  const plain = await buy('plain@example.com', { plan: 'monthly' });
  assert.deepEqual([ws.status, plain.status], ['ok', 'ok']);
  assert.deepEqual(Object.keys(ws).filter((k) => k !== 'credit').sort(), Object.keys(plain).filter((k) => k !== 'credit').sort());
  const [sw, sp] = [fake.db.sessions[ws.sessionId], fake.db.sessions[plain.sessionId]];
  for (const k of ['ttc_consent_id', 'ttc_consent_text', 'ttc_consent_sha256']) assert.equal(sw.metadata[k], sp.metadata[k], k);
  assert.deepEqual([sw.metadata.ttc_consent_id, sw.metadata.ttc_consent_text], ['C2-monthly-2026-12-17', TICK]);
  assert.deepEqual([sw.amount_total, sp.amount_total], [85500, 90000], 'credit only shows as the price on Stripe\'s checkout page');
  // A stale wording id gets the identical answer whatever the email (checked before the email is looked up).
  const callsBefore = fake.calls.length;
  const a = await buy('ws@example.com', { plan: 'monthly', consentId: 'C1-monthly-2026-12-17' });
  const b = await buy('plain@example.com', { plan: 'monthly', consentId: 'C1-monthly-2026-12-17' });
  assert.deepEqual(a, b);
  assert.deepEqual([a.status, a.consentId, a.consentText, a.message], ['confirm_consent', 'C2-monthly-2026-12-17', TICK, 'The payment wording has changed. Please tick it to continue.']);
  assert.equal(fake.calls.length, callsBefore, 'no Stripe lookup at all before answering');
});

test('A £45 credit: £2,450 in full, £855 then two £900 on 3 payments', async () => {
  const { fake, stripe, c, buy, fulfil } = await world();
  await ttc.grantWorkshopCredit(stripe, 'wsfull@example.com', c);
  await ttc.grantWorkshopCredit(stripe, 'wsm@example.com', c);
  assert.equal(fake.db.sessions[(await buy('wsfull@example.com')).sessionId].amount_total, 245000);
  const m = await buy('wsm@example.com', { plan: 'monthly' });
  assert.equal(fake.db.sessions[m.sessionId].amount_total, 85500);
  fake.complete(m.sessionId);
  const f = await fulfil(m.sessionId);
  assert.equal(fake.db.coupons[c.couponId].duration, 'once');
  assert.equal(fake.db.prices[fake.db.schedules[f.scheduleId].phases[0].items[0].price].unit_amount, 90000);
});

test('A wordings: exact text, under Stripe\'s 500-character limit, demo page matches the server', () => {
  const c = ttc.config({});
  assert.equal(c.cardNotice.text, CARD_NOTICE);
  assert.deepEqual(ttc.instalmentConsent(c), { id: 'C2-monthly-2026-12-17', text: TICK });
  for (const t of [CARD_NOTICE, TICK]) assert.ok(t.length <= 500);
  const demo = fs.readFileSync(at('site/trade-to-company-checkout-demo.html'), 'utf8');
  assert.ok(demo.includes(CARD_NOTICE) && demo.includes(TICK));
  assert.ok(!/credit applies|withCredit/.test(demo), 'the page never states a buyer\'s credit');
  assert.ok(!/£247|week 13|7 April|cancel the software/i.test(demo), 'no software plan on the page');
});

test('A no software-plan code is left in the site functions', () => {
  const src = ['site/api/_lib/ttc.js', 'site/api/_lib/webhook-core.js', 'site/api/ttc-checkout.js', 'site/api/ttc-stripe-webhook.mjs'].map((f) => fs.readFileSync(at(f), 'utf8')).join('\n');
  assert.ok(!/ctp_week13|trial_end|week13|24700|£247|billing_portal|TTC_SOFTWARE_MODE|cancelSoftware|onSoftwareSubscription/.test(src));
  assert.ok(!fs.existsSync(at('site/api/ttc-manage.js')), 'manage link endpoint removed');
});

// ---------------- No place limit; emergency stop ----------------

test('CAP there is no limit: 30 buyers all get a checkout and all are booked', async () => {
  const { fake, purchase } = await world();
  for (let i = 0; i < 30; i += 1) assert.equal((await purchase(`b${i}@example.com`, undefined, i % 2 ? { plan: 'monthly' } : {})).f.outcome, 'fulfilled');
  assert.equal(Object.values(fake.db.customers).filter((x) => x.metadata.ttc_placed_session).length, 30);
  assert.equal(ttc.config({ TTC_CAP: '25' }).cap, undefined, 'the old cap setting does nothing');
});

test('CAP emergency stop: TTC_SOLD_OUT=on closes sales with the contact message; off by default', async () => {
  assert.equal(ttc.config({}).soldOut, false);
  const { fake, buy } = await world({ TTC_SOLD_OUT: 'on' });
  const r = await buy('late@example.com');
  assert.equal(r.status, 'closed');
  assert.equal(r.message, 'Bookings for Trade to Company are closed. Email hello@develop-coaching.com and we will let you know about the next one.');
  assert.equal(Object.keys(fake.db.sessions).length, 0);
});

// ---------------- Unverified email: neutral answers, hold tokens, duplicates ----------------

test('SEC an email that is already booked gets the same response as a new one; a second payment is held for a refund', async () => {
  const { fake, buy, purchase, fulfil, sent } = await world();
  const first = await purchase('twice@example.com');
  const again = await buy('twice@example.com');
  const fresh = await buy('fresh@example.com');
  assert.deepEqual(Object.keys(again).sort(), Object.keys(fresh).sort());
  assert.equal(again.status, 'ok');
  fake.complete(again.sessionId);
  sent.length = 0;
  assert.equal((await fulfil(again.sessionId)).outcome, 'duplicate_held');
  assert.deepEqual(sent.map((n) => [n.event, n.reason]), [['needs_attention', 'duplicate_booking']]);
  assert.equal(fake.db.customers[first.session.customer].metadata.ttc_placed_session, first.session.id, 'the first booking stays');
  assert.equal((await fulfil(again.sessionId)).outcome, 'duplicate_held', 'retries stay held');
});

test('SEC an instalment duplicate is held and its later payments stopped (retried until the cancel works)', async () => {
  const { fake, stripe, c, buy, purchase } = await world();
  await purchase('dupe@example.com');
  const again = await buy('dupe@example.com', { plan: 'monthly' });
  fake.complete(again.sessionId);
  let failOnce = true;
  const flaky = async (url, opts) => {
    if (failOnce && /\/cancel$/.test(new URL(url).pathname)) { failOnce = false; return { ok: false, status: 500, json: async () => ({ error: { message: 'temporary' } }) }; }
    return fake.fetch(url, opts);
  };
  await assert.rejects(ttc.fulfil(ttc.makeStripe({ key: 'sk_test_fake', fetch: flaky }), again.sessionId, c, { notifier: () => true }), /Stripe 500/);
  const sub = () => fake.db.subscriptions[fake.db.sessions[again.sessionId].subscription];
  assert.equal(sub().status, 'active', 'the partial failure being tested');
  assert.equal((await ttc.fulfil(stripe, again.sessionId, c, { notifier: () => true, dryRun: true })).outcome, 'duplicate_held');
  assert.equal(sub().status, 'active', 'a dry run never cancels');
  assert.equal((await ttc.fulfil(stripe, again.sessionId, c, { notifier: () => true })).outcome, 'duplicate_held');
  assert.equal(sub().status, 'canceled', 'the retry stopped payments 2 and 3');
});

test('SEC two payments for one email landing together: exactly one booking', async () => {
  const { fake, c, buy, fulfil } = await world();
  const a = await buy('race@example.com');
  const b = await buy('race@example.com');
  fake.complete(a.sessionId);
  fake.complete(b.sessionId);
  // b's claim lands between a's claim and a's re-read.
  let injected = false;
  const racing = async (url, opts) => {
    const res = await fake.fetch(url, opts);
    const body = String(opts.body || '');
    if (!injected && opts.method === 'POST' && body.includes(`ttc_placed_session%5D=${a.sessionId}`)) {
      injected = true;
      await fake.fetch(url, { ...opts, body: body.replace(a.sessionId, b.sessionId) });
    }
    return res;
  };
  const ra = await ttc.fulfil(ttc.makeStripe({ key: 'sk_test_fake', fetch: racing }), a.sessionId, c, { notifier: () => true });
  const rb = await fulfil(b.sessionId);
  assert.ok(injected, 'the race was actually staged');
  assert.deepEqual([ra.outcome, rb.outcome].sort(), ['duplicate_held', 'fulfilled']);
});

test('SEC only the same browser (hold token) gets its checkout back; others never touch it', async () => {
  const { fake, c, buy } = await world();
  const victim = await buy('victim@example.com');
  assert.match(victim.holdToken, /^cs_test_[A-Za-z0-9_]+\.[A-Za-z0-9_-]{32}$/);
  const same = await buy('victim@example.com', { holdToken: victim.holdToken });
  assert.equal(same.url, victim.url);
  assert.equal(same.reused, true);
  const other = await buy('other@example.com');
  const victimCus = fake.db.sessions[victim.sessionId].customer;
  for (const holdToken of [undefined, other.holdToken, `${victim.sessionId}.${'A'.repeat(32)}`, ttc.holdToken(victim.sessionId, 'cus_someone_else', c)]) {
    const r = await buy('victim@example.com', { holdToken });
    assert.equal(r.status, 'ok');
    assert.notEqual(r.url, victim.url);
    assert.equal(fake.db.sessions[victim.sessionId].status, 'open');
  }
  assert.equal(ttc.checkHoldToken('é'.repeat(60), victimCus, c), null);
  fake.advance(20 * 60);
  const replaced = await buy('victim@example.com', { holdToken: victim.holdToken });
  assert.equal(fake.db.sessions[victim.sessionId].status, 'expired', 'own browser can replace its hold');
  fake.complete(replaced.sessionId);
  assert.equal((await buy('victim@example.com', { holdToken: replaced.holdToken })).status, 'paid');
  assert.equal((await buy('victim@example.com')).status, 'ok', 'without the token: the same neutral response as anyone');
});

test('SEC a repeated attempt id never returns another person\'s open checkout', async () => {
  const { fake, stripe, c } = await world();
  const base = { email: 'v2@example.com', businessName: 'V2 Build', plan: 'full', clock: fake.now };
  const victim = await ttc.startCheckout(stripe, { ...base, attemptId: attempt() }, c);
  const id = attempt();
  const mine = await ttc.startCheckout(stripe, { ...base, attemptId: id }, c);
  fake.db.sessions[mine.sessionId].status = 'expired';
  fake.advance(90);
  const r = await ttc.startCheckout(stripe, { ...base, attemptId: id }, c);
  assert.ok(fake.calls.some((x) => x.idempotencyKey && x.idempotencyKey.endsWith(id)));
  assert.notEqual(r.url, victim.url);
  assert.equal(r.status, 'unavailable');
});

test('SEC checkout link lifetime 31 minutes, inside Stripe\'s 30-minute minimum', async () => {
  assert.equal(ttc.config({}).holdMinutes, 31);
  const { fake, buy } = await world();
  const s = fake.db.sessions[(await buy('hold@example.com')).sessionId];
  assert.ok(s.expires_at - fake.now() >= 30 * 60 && s.expires_at - fake.now() <= 31 * 60 + 5);
});

// ---------------- Endpoint: Turnstile, rate limits, guards ----------------

test('EP per-IP and per-email limits (through the endpoint), Turnstile required when set', async () => {
  const handler = require('../www/api/ttc-checkout');
  handler._reset();
  const t = Date.now();
  for (let i = 0; i < 6; i += 1) assert.equal(handler._limited('ip', '192.0.2.50', t + i), false);
  assert.equal(handler._limited('ip', '192.0.2.50', t + 7), true);
  handler._reset();
  await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_SIGNING_SECRET: SECRET, TTC_TURNSTILE_SECRET: undefined }, async () => {
    const codes = [];
    for (let i = 0; i < 6; i += 1) {
      const res = fakeRes();
      await handler({ method: 'POST', headers: { host: 'develop-coaching.com', 'x-real-ip': `198.51.100.${10 + i}` }, body: { email: 'Hoarder@Example.com ', plan: 'monthly', attemptId: attempt() } }, res);
      codes.push(res.code);
    }
    assert.deepEqual(codes, [400, 400, 400, 400, 400, 429]);
  });
  handler._reset();
  await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_SIGNING_SECRET: SECRET, TTC_TURNSTILE_SECRET: ttc.TURNSTILE_TEST_PASS }, async () => {
    const res = fakeRes();
    await handler({ method: 'POST', headers: { host: 'develop-coaching.com', 'x-real-ip': '192.0.2.70' }, body: { email: 'tt@example.com', plan: 'full', attemptId: attempt() } }, res);
    assert.equal(res.code, 400);
    assert.match(res.body.message, /quick check/);
  });
  handler._reset();
});

test('EP Turnstile rules: offline test secrets, own hostname only, test secret refused with a live key', async () => {
  const handler = require('../www/api/ttc-checkout');
  const noNetwork = async () => { throw new Error('network used'); };
  assert.equal(await ttc.verifyTurnstile('XXXX.DUMMY.TOKEN.XXXX', '', ttc.TURNSTILE_TEST_PASS, noNetwork), true);
  assert.equal(await ttc.verifyTurnstile('XXXX.DUMMY.TOKEN.XXXX', '', ttc.TURNSTILE_TEST_FAIL, noNetwork), false);
  assert.equal(await ttc.verifyTurnstile(undefined, '', ttc.TURNSTILE_TEST_PASS, noNetwork), false);
  const cf = (hostname) => async () => ({ json: async () => ({ success: true, hostname }) });
  assert.equal(await ttc.verifyTurnstile('t', '', 's', cf('evil.example'), ['develop-coaching.com']), false);
  assert.equal(await ttc.verifyTurnstile('t', '', 's', cf('develop-coaching.com'), ['develop-coaching.com']), true);
  await captureErrors(() => withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_live_notreal', TTC_LIVE_MODE: 'on', TTC_SIGNING_SECRET: SECRET, TTC_TURNSTILE_SECRET: ttc.TURNSTILE_TEST_PASS }, async () => {
    const res = fakeRes();
    await handler({ method: 'POST', headers: { host: 'develop-coaching.com' }, body: {} }, res);
    assert.equal(res.code, 503);
  }));
});

test('EP GET gives the join form its settings and the exact wordings', async () => {
  const handler = require('../www/api/ttc-checkout');
  await withEnv({ TTC_TURNSTILE_SITE_KEY: '1x00000000000000000000AA' }, async () => {
    const res = fakeRes();
    await handler({ method: 'GET', headers: {} }, res);
    assert.equal(res.body.turnstileSiteKey, '1x00000000000000000000AA');
    assert.equal(res.body.instalments, true);
    assert.deepEqual(res.body.cardNotice, { id: 'N1-card-2026-12-17', text: CARD_NOTICE });
    assert.deepEqual(res.body.monthlyConsent, { id: 'C2-monthly-2026-12-17', text: TICK }, 'one wording only');
  });
});

test('EP confirm_consent goes back to the page with the wording; ok includes the hold token', async () => {
  const handler = require('../www/api/ttc-checkout');
  handler._reset();
  const { fake, stripe, c } = await world({}, { start: Math.floor(Date.now() / 1000) }); // the endpoint uses the real clock
  await ttc.grantWorkshopCredit(stripe, 'epws@example.com', c);
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  try {
    await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_SIGNING_SECRET: SECRET, TTC_OPEN_AT: String(c.openAt) }, async () => {
      const res = fakeRes();
      await handler({ method: 'POST', headers: { host: 'develop-coaching.com', 'x-real-ip': '192.0.2.80' }, body: { email: 'epws@example.com', businessName: 'EP Build', plan: 'monthly', attemptId: attempt(), paymentConsent: true, consentId: 'C1-monthly-2026-12-17' } }, res);
      assert.deepEqual(res.body, { status: 'confirm_consent', consentId: 'C2-monthly-2026-12-17', consentText: TICK, message: ttc.MESSAGES.confirmConsent(c) });
      const ok = fakeRes();
      await handler({ method: 'POST', headers: { host: 'develop-coaching.com', 'x-real-ip': '192.0.2.81' }, body: { email: 'new@example.com', businessName: 'New Build Ltd', plan: 'full', attemptId: attempt() } }, ok);
      assert.equal(ok.body.status, 'ok');
      assert.ok(ok.body.holdToken && ok.body.url);
    });
  } finally { globalThis.fetch = realFetch; handler._reset(); }
});

test('EP checkout guards: POST/GET only, hosts, origin, null body, signing secret, live keys', async () => {
  const handler = require('../www/api/ttc-checkout');
  handler._reset();
  const del = fakeRes(); await handler({ method: 'DELETE', headers: {} }, del); assert.equal(del.code, 405);
  for (const secret of [undefined, 'short']) {
    await captureErrors(() => withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_SIGNING_SECRET: secret }, async () => {
      const res = fakeRes(); await handler({ method: 'POST', headers: { host: 'develop-coaching.com' }, body: {} }, res); assert.equal(res.code, 503);
    }));
  }
  await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_SIGNING_SECRET: SECRET, TTC_ALLOWED_HOSTS: undefined }, async () => {
    for (const host of ['evil.vercel.app', 'localhost:3000']) { const res = fakeRes(); await handler({ method: 'POST', headers: { host }, body: {} }, res); assert.equal(res.code, 400, host); }
    const fwd = fakeRes(); await handler({ method: 'POST', headers: { host: 'evil.example', 'x-forwarded-host': 'develop-coaching.com' }, body: {} }, fwd); assert.equal(fwd.code, 400);
    const o = fakeRes(); await handler({ method: 'POST', headers: { host: 'develop-coaching.com', origin: 'https://evil.example' }, body: {} }, o); assert.equal(o.code, 403);
    for (const body of ['null', '[]', '7']) { const res = fakeRes(); await handler({ method: 'POST', headers: { host: 'develop-coaching.com', 'x-real-ip': `192.0.2.${body.length + 100}` }, body }, res); assert.equal(res.code, 400, body); }
  });
  const lines = await captureErrors(() => withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_live_notreal', TTC_LIVE_MODE: undefined, TTC_SIGNING_SECRET: SECRET }, async () => {
    const res = fakeRes(); await handler({ method: 'POST', headers: { host: 'develop-coaching.com' }, body: {} }, res); assert.equal(res.code, 503);
  }));
  assert.ok(lines.every((l) => !/sk_live_notreal/.test(l)));
  handler._reset();
});

// ---------------- Webhook ----------------

const webhookModule = () => import('../www/api/ttc-stripe-webhook.mjs');
const core = require('../www/api/_lib/webhook-core');
const signWith = (secret, body) => { const t = Math.floor(Date.now() / 1000); return `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`; };
const stripeRequest = (body, sig) => new Request('https://develop-coaching.com/api/ttc-stripe-webhook/', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sig }, body });

test('WH size limit, missing config is loud, signed event fulfilled once, raw bytes verified', async () => {
  assert.equal(await core.readCappedText(new Request('https://x', { method: 'POST', body: 'x'.repeat(1024 * 1024 + 1) })), null);
  assert.equal(await core.readCappedText(new Request('https://x', { method: 'POST', body: 'small', headers: { 'content-length': String(5 * 1024 * 1024) } })), null);
  const { POST } = await webhookModule();
  const lines = await captureErrors(() => withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', STRIPE_TTC_WEBHOOK_SECRET: undefined }, async () => {
    assert.equal((await POST(stripeRequest('{}', 't=1,v1=x'))).status, 503);
  }));
  assert.ok(lines.some((l) => /STRIPE_TTC_WEBHOOK_SECRET/.test(l)) && lines.every((l) => !/sk_test_fake/.test(l)));
  const { fake, buy, c } = await world();
  const r = await buy('hook@example.com');
  fake.complete(r.sessionId);
  const secret = 'whsec_test_value';
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  try {
    await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', STRIPE_TTC_WEBHOOK_SECRET: secret, TTC_OPEN_AT: String(c.openAt), TTC_NOTIFY_WEBHOOK_URL: 'https://hooks.example.test/ttc', TTC_SIGNING_SECRET: undefined }, async () => {
      const big = 'x'.repeat(1024 * 1024 + 10);
      assert.equal((await POST(stripeRequest(big, signWith(secret, big)))).status, 413);
      const payload = JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: r.sessionId, metadata: { ttc_cohort: c.cohort } } } });
      assert.equal((await POST(stripeRequest(payload, 't=1,v1=bad'))).status, 400);
      const ok = await POST(stripeRequest(payload, signWith(secret, payload)));
      assert.equal((await ok.json()).outcome, 'fulfilled', 'the webhook needs no signing secret');
      await POST(stripeRequest(payload, signWith(secret, payload)));
      assert.deepEqual(fake.notifications.map((n) => n.event), ['purchase_confirmed']);
      const raw = '{\n  "type" :  "customer.subscription.updated",\n  "data": {"object": {"z": 1}}\n}';
      assert.deepEqual(await (await POST(stripeRequest(raw, signWith(secret, raw)))).json(), { ignored: true }, 'subscription events are ignored now');
      assert.equal((await POST(stripeRequest(JSON.stringify(JSON.parse(raw)), signWith(secret, raw)))).status, 400, 'rebuilt body fails: raw bytes are what is verified');
    });
  } finally { globalThis.fetch = realFetch; }
});

test('WH workshop sales grant the credit (cheap pre-filter), refunds revoke it', async () => {
  const { fake, stripe, c } = await world();
  const wp = await ttc.priceByLookup(stripe, c.workshopPriceLookupKey);
  const ws = await stripe.post('/checkout/sessions', { mode: 'payment', customer_email: 'refund@example.com', line_items: [{ price: wp.id, quantity: 1 }], expires_at: fake.now() + 3600 });
  fake.complete(ws.id);
  const { POST } = await webhookModule();
  const secret = 'whsec_x';
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  try {
    await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', STRIPE_TTC_WEBHOOK_SECRET: secret, TTC_NOTIFY_WEBHOOK_URL: 'https://h.example/x' }, async () => {
      const sale = JSON.stringify({ type: 'checkout.session.completed', data: { object: fake.db.sessions[ws.id] } });
      assert.equal((await (await POST(stripeRequest(sale, signWith(secret, sale)))).json()).outcome, 'credit_granted');
      fake.calls.length = 0;
      const other = JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: 'cs_other', status: 'complete', payment_status: 'paid', amount_total: 150000, currency: 'gbp', metadata: {} } } });
      assert.deepEqual(await (await POST(stripeRequest(other, signWith(secret, other)))).json(), { ignored: true });
      assert.equal(fake.calls.length, 0, 'another product\'s checkout costs no Stripe calls');
      const refund = JSON.stringify({ type: 'charge.refunded', data: { object: { refunded: true, payment_intent: fake.db.sessions[ws.id].payment_intent } } });
      assert.equal((await (await POST(stripeRequest(refund, signWith(secret, refund)))).json()).outcome, 'credit_revoked');
    });
  } finally { globalThis.fetch = realFetch; }
  assert.equal(Object.values(fake.db.promotion_codes)[0].active, false);
});

// ---------------- Workshop credit, customers, setup ----------------

test('CR workshop credit: auto by email, a friend cannot use it, single use', async () => {
  const { fake, stripe, c, buy, purchase } = await world();
  const wp = await ttc.priceByLookup(stripe, c.workshopPriceLookupKey);
  const ws = await stripe.post('/checkout/sessions', { mode: 'payment', customer_email: 'workshop@example.com', line_items: [{ price: wp.id, quantity: 1 }], expires_at: fake.now() + 3600 });
  fake.complete(ws.id);
  assert.equal((await ttc.grantCreditsFromWorkshopSales(stripe, c, wp.id, fake.now() - 100)).length, 1);
  assert.equal((await ttc.grantCreditsFromWorkshopSales(stripe, c, wp.id, fake.now() - 100))[0].created, false);
  const friend = await buy('friend@example.com');
  assert.equal(fake.db.sessions[friend.sessionId].amount_total, 249500);
  const promo = Object.values(fake.db.promotion_codes)[0];
  await assert.rejects(stripe.post('/checkout/sessions', { mode: 'payment', customer: fake.db.sessions[friend.sessionId].customer, discounts: [{ promotion_code: promo.id }], line_items: [{ price: (await ttc.priceByLookup(stripe, c.fullLookupKey)).id, quantity: 1 }], expires_at: fake.now() + 3600 }), /cannot be redeemed by this customer/);
  const { session } = await purchase('workshop@example.com');
  assert.equal(session.amount_total, 245000);
  assert.equal(promo.times_redeemed, 1);
  assert.ok(sessionPosts(fake).every((x) => !x.params.allow_promotion_codes));
});

test('CR another product\'s customer with the same email is never reused or changed', async () => {
  const { fake, stripe, c, purchase } = await world();
  const other = await stripe.post('/customers', { email: 'shared@example.com', name: 'Mastermind Member', metadata: { app: 'mastermind' }, invoice_settings: { default_payment_method: 'pm_mastermind' } });
  const before = JSON.stringify(fake.db.customers[other.id]);
  const { session } = await purchase('shared@example.com');
  assert.notEqual(session.customer, other.id);
  assert.equal(JSON.stringify(fake.db.customers[other.id]), before);
  assert.deepEqual(fake.db.customers[session.customer].invoice_settings.custom_fields, [{ name: 'Seller', value: 'Develop Coaching Pty Ltd' }, { name: 'Business', value: 'Test Builders Ltd' }]);
  await ttc.grantWorkshopCredit(stripe, 'shared@example.com', c);
  assert.equal(Object.values(fake.db.promotion_codes)[0].customer, session.customer);
});

test('CR concurrent first visits create one TTC customer', async () => {
  const { fake, stripe, c } = await world();
  const [a, b] = await Promise.all([ttc.ensureCustomer(stripe, 'twin@example.com', c), ttc.grantWorkshopCredit(stripe, 'twin@example.com', c)]);
  assert.equal(a.id, b.customerId);
  assert.equal(Object.values(fake.db.customers).filter((x) => x.email === 'twin@example.com').length, 1);
});

test('SETUP idempotent; course prices, coupon and workshop stand-in only (no software price, no portal)', async () => {
  const fake = createFake();
  const stripe = ttc.makeStripe({ key: 'sk_test_fake', fetch: fake.fetch });
  const c = ttc.config({});
  const first = await runSetup(stripe, c);
  const writes = fake.calls.filter((x) => x.method === 'POST').length;
  await runSetup(stripe, c);
  assert.equal(fake.calls.filter((x) => x.method === 'POST').length, writes, 'second run writes nothing');
  assert.deepEqual(first.objects.instalmentAmounts, [90000, 90000, 90000]);
  assert.deepEqual(Object.values(fake.db.prices).map((p) => p.unit_amount).sort((a, b) => a - b), [4500, 90000, 249500]);
  assert.equal(Object.keys(fake.db.portal_configs).length, 0);
  assert.ok(fake.calls.every((x) => x.version === ttc.STRIPE_VERSION));
  const off = await runSetup(ttc.makeStripe({ key: 'sk_test_fake', fetch: createFake().fetch }), ttc.config({ TTC_INSTALMENTS: 'off' }));
  assert.match(off.objects.instalmentPrices, /^OFF/);
});

test('INST maths and switches: whole-pence split, schedule phases, off switch, plan stored on the checkout', async () => {
  assert.deepEqual(ttc.splitPence(249500, 3), [83167, 83167, 83166]);
  const phases = ttc.schedulePhases({ amounts: [83167, 83167, 83166], byAmount: { 83167: { id: 'a' }, 83166: { id: 'b' } } }, 123, ttc.config({}));
  assert.deepEqual(phases.map((p) => [p.items[0].price, p.iterations, p.start_date, p.proration_behavior]), [['a', 2, 123, 'none'], ['b', 1, undefined, 'none']]);
  assert.throws(() => ttc.config({ TTC_INSTALMENT_COUNT: '0' }), /1 to 12/);
  assert.notEqual(ttc.creditCode('cus_1', ttc.config({})), ttc.creditCode('cus_1', ttc.config({ TTC_COHORT: '2027-09' })));
  const off = await world({ TTC_INSTALMENTS: 'off' });
  assert.equal((await off.buy('m@example.com', { plan: 'monthly' })).status, 'invalid');
  const on = await world();
  const r = await on.buy('kept@example.com', { plan: 'monthly' });
  on.fake.complete(r.sessionId);
  const f = await ttc.fulfil(on.stripe, r.sessionId, ttc.config({ TTC_OPEN_AT: String(on.c.openAt), TTC_INSTALMENTS: 'off' }), { notifier: () => true });
  assert.equal(on.fake.db.schedules[f.scheduleId].phases[0].iterations, 3, 'switched off later: fulfilment uses the plan stored on the checkout');
});

// ---------------- Client, ops, safety ----------------

test('CLIENT lists never cut short, expiry races never throw, non-JSON errors handled, odd input safe', async () => {
  const endless = async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: 'x1' }], has_more: true }) });
  await assert.rejects(ttc.makeStripe({ key: 'sk_test_fake', fetch: endless }).listAll('/x', {}, { maxPages: 3 }), /refusing to guess/);
  const html = async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError('<'); } });
  await assert.rejects(ttc.makeStripe({ key: 'sk_test_fake', fetch: html }).get('/prices'), (e) => e instanceof ttc.StripeError && e.status === 502);
  const { fake, stripe, buy } = await world();
  const a = await buy('race1@example.com');
  fake.complete(a.sessionId);
  assert.equal(await ttc.expireQuietly(stripe, a.sessionId), 'complete');
  assert.equal(ttc.safeEqual('a', 'é'), false);
  assert.equal(ttc.verifySignature('{}', `t=${Math.floor(Date.now() / 1000)},v1=${'é'.repeat(64)}`, 'whsec'), false);
});


test('SAFETY scripts refuse live keys; read-only client refuses writes; dry run sends nothing', async () => {
  await assert.rejects(ttc.makeStripe({ key: 'sk_live_notreal', readOnly: true, fetch: () => { throw new Error('network'); } }).post('/products', {}), /read-only client refused POST/);
  assert.equal(ttc.keyAllowed('sk_live_x', ttc.config({})), false);
  assert.equal(ttc.keyAllowed('sk_live_x', ttc.config({ TTC_LIVE_MODE: 'on' })), true);
});

test('URLS every /api URL we emit or document ends in a slash; terms link default', () => {
  for (const f of ['site/api/_lib/ttc.js', 'site/api/_lib/webhook-core.js', 'site/api/ttc-checkout.js', 'site/api/ttc-stripe-webhook.mjs', 'site/trade-to-company-checkout-demo.html']) {
    const bad = [...fs.readFileSync(at(f), 'utf8').matchAll(/(?<!site)\/api\/ttc-[a-z-]+(?![a-z/.-])/g)].map((m) => m[0]);
    assert.deepEqual(bad, [], f);
  }
  assert.equal(ttc.config({}).termsUrl, 'https://develop-coaching.com/trade-to-company-terms/');
  assert.equal(ttc.config({ TTC_SITE_ORIGIN: 'https://p.example//' }).siteOrigin, 'https://p.example');
});

test('NOTIFY https only, signed when a secret is set, idempotency key', async () => {
  const payload = { event: 'x', idempotency_key: 'x:1' };
  await assert.rejects(ttc.notify(payload, { notifyUrl: 'http://insecure.example' }), /must be https/);
  let seen;
  await ttc.notify(payload, { notifyUrl: 'https://h.example', notifySecret: 'ns' }, { fetch: async (u, o) => { seen = o; return { ok: true }; } });
  assert.match(seen.headers['X-TTC-Signature'], /^t=\d+,v1=[0-9a-f]{64}$/);
  assert.equal(seen.headers['Idempotency-Key'], 'x:1');
});

// ---------------- R4 ----------------

test('R4-1 a held 3-payment duplicate retried after Stripe forgot the idempotency key: no new schedule, still held', async () => {
  const { fake, buy, purchase, fulfil } = await world();
  await purchase('late-dupe@example.com');
  const again = await buy('late-dupe@example.com', { plan: 'monthly' });
  fake.complete(again.sessionId);
  assert.equal((await fulfil(again.sessionId)).outcome, 'duplicate_held');
  const sub = fake.db.subscriptions[fake.db.sessions[again.sessionId].subscription];
  assert.deepEqual([sub.status, sub.schedule], ['canceled', null], 'like Stripe: ended and detached');
  fake.clearIdempotency(); // more than 24 hours later
  assert.equal((await fulfil(again.sessionId)).outcome, 'duplicate_held');
  assert.equal(Object.keys(fake.db.schedules).length, 1, 'no new schedule attempted on a cancelled subscription');
});



test('R4-2 same-instant payments for one email: the earliest checkout wins in every delivery order', async () => {
  for (const order of ['later-first', 'earlier-first', 'together']) {
    const { fake, buy, fulfil } = await world();
    const a = await buy('tie@example.com'); // created first
    const b = await buy('tie@example.com');
    fake.complete(a.sessionId);
    fake.complete(b.sessionId);
    let ra; let rb;
    if (order === 'later-first') { rb = await fulfil(b.sessionId); ra = await fulfil(a.sessionId); }
    else if (order === 'earlier-first') { ra = await fulfil(a.sessionId); rb = await fulfil(b.sessionId); }
    else { [ra, rb] = await Promise.all([fulfil(a.sessionId), fulfil(b.sessionId)]); } // read A, read B, write A, re-read A, write B
    assert.deepEqual([ra.outcome, rb.outcome], ['fulfilled', 'duplicate_held'], order);
    assert.equal(fake.db.customers[fake.db.sessions[a.sessionId].customer].metadata.ttc_placed_session, a.sessionId, order);
    assert.equal(fake.notifications.length, 0);
  }
});

test('R4-3 (superseded by ONE-TICK) the wording message never mentions a credit; the page has no credit-specific wording logic', async () => {
  assert.equal(ttc.MESSAGES.confirmConsent(ttc.config({})), 'The payment wording has changed. Please tick it to continue.');
  const demo = fs.readFileSync(at('site/trade-to-company-checkout-demo.html'), 'utf8');
  assert.match(demo, /function resetConsent\(\)/);
  assert.ok(!/plainConsent|withCredit|credit wording/.test(demo));
});


test('R4-5 dead code and stale comments removed; credit amount comes from config', () => {
  assert.equal(ttc.ukIso, undefined);
  const src = ['site/api/_lib/ttc.js', 'site/api/ttc-checkout.js'].map((f) => fs.readFileSync(at(f), 'utf8')).join('\n');
  assert.ok(!/create-then-rank|per-connection|place counting|connection tags|taken \/ held \/ free/.test(src));
  assert.match(ttc.instalmentLine([90000, 90000, 90000], 5000), /or £850 today with your £50 workshop credit/);
});

test('R4-6 Turnstile fails closed without a hostname or with the wrong action; a missing card is flagged', async () => {
  const cf = (json) => async () => ({ json: async () => json });
  const hosts = ['develop-coaching.com'];
  assert.equal(await ttc.verifyTurnstile('t', '', 's', cf({ success: true, action: 'ttc-checkout' }), hosts, 'ttc-checkout'), false, 'no hostname, right action');
  assert.equal(await ttc.verifyTurnstile('t', '', 's', cf({ success: true, hostname: 'develop-coaching.com', action: 'other' }), hosts, 'ttc-checkout'), false);
  assert.equal(await ttc.verifyTurnstile('t', '', 's', cf({ success: true, hostname: 'develop-coaching.com', action: 'ttc-checkout' }), hosts, 'ttc-checkout'), true);
  const { fake, buy, fulfil, sent } = await world();
  const r = await buy('nocard@example.com');
  fake.complete(r.sessionId);
  fake.db.payment_intents[fake.db.sessions[r.sessionId].payment_intent].payment_method = null;
  const f = await fulfil(r.sessionId);
  assert.deepEqual([f.outcome, f.warning], ['fulfilled', 'no_saved_card']);
  assert.deepEqual(sent.map((n) => [n.event, n.reason]), [['needs_attention', 'no_saved_card'], ['purchase_confirmed', '']]);
});

// ---------------- BIZNAME: asked once, on the join form ----------------

test('BIZNAME validated server-side: required, trimmed, 2 to 100 characters, plain text; refused before any Stripe call', async () => {
  const { fake, buy } = await world();
  const before = fake.calls.length;
  for (const bad of [undefined, '', '   ', 'B', 'a'.repeat(101), '<b>Builders</b>', 'https://evil.example', 'Build\u0000ers', 42]) {
    const r = await buy('biz@example.com', { businessName: bad });
    assert.equal(r.status, 'invalid', JSON.stringify(bad));
    assert.match(r.message, /business name/);
  }
  assert.equal(fake.calls.length, before, 'nothing sent to Stripe');
  for (const [given, stored] of [['  Smith &  Sons Ltd ', 'Smith & Sons Ltd'], ['O’Brien Builders', "O'Brien Builders"], ['Builders (UK) Ltd', 'Builders (UK) Ltd'], ['Café Build', 'Café Build'], ['Line\nBreak Ltd', 'Line Break Ltd']]) {
    const r = await buy(`ok${stored.length}@example.com`, { businessName: given });
    assert.equal(fake.db.sessions[r.sessionId].metadata.ttc_business_name, stored);
  }
});

test('BIZNAME Stripe does not ask again; the name is on the checkout, the receipt invoice and (after payment) the customer and later invoices', async () => {
  const { fake, buy, fulfil, sent } = await world();
  const full = await buy('bizfull@example.com', { businessName: 'One Build Ltd' });
  const p = sessionPosts(fake).pop().params;
  assert.equal(p.custom_fields, undefined, 'no Stripe custom field asking for it');
  assert.equal(p.metadata.ttc_business_name, 'One Build Ltd');
  assert.equal(p.payment_intent_data.metadata.ttc_business_name, 'One Build Ltd');
  assert.deepEqual(p.invoice_creation.invoice_data.custom_fields, [{ name: 'Seller', value: 'Develop Coaching Pty Ltd' }, { name: 'Business', value: 'One Build Ltd' }]);
  const cusId = fake.db.sessions[full.sessionId].customer;
  assert.equal(fake.db.customers[cusId].metadata.business_name, undefined, 'nothing written to the customer at checkout start');
  fake.complete(full.sessionId);
  await fulfil(full.sessionId);
  assert.equal(fake.db.customers[cusId].metadata.business_name, 'One Build Ltd');
  assert.equal(sent[0].business_name, 'One Build Ltd');
  const m = await buy('bizm@example.com', { businessName: 'Monthly Build Co', plan: 'monthly' });
  assert.equal(fake.db.sessions[m.sessionId].subscription_data.metadata.ttc_business_name, 'Monthly Build Co');
  fake.complete(m.sessionId);
  await fulfil(m.sessionId);
  assert.deepEqual(fake.db.customers[fake.db.sessions[m.sessionId].customer].invoice_settings.custom_fields, [{ name: 'Seller', value: 'Develop Coaching Pty Ltd' }, { name: 'Business', value: 'Monthly Build Co' }], 'payments 2 and 3 show the business');
  const demo = fs.readFileSync(at('site/trade-to-company-checkout-demo.html'), 'utf8');
  assert.match(demo, /id="joinBusinessName"[^>]*required/);
  assert.match(demo, /businessName: business\.value\.trim\(\)/);
});

test('BIZNAME someone typing a booked buyer\'s email cannot change their business name', async () => {
  const { fake, buy, purchase, fulfil } = await world();
  const real = await purchase('booked@example.com', undefined, { businessName: 'Real Build Ltd' });
  const fakeTry = await buy('booked@example.com', { businessName: 'Impostor Ltd' });
  const cus = fake.db.customers[real.session.customer];
  assert.equal(cus.metadata.business_name, 'Real Build Ltd', 'unchanged by an unpaid checkout');
  fake.complete(fakeTry.sessionId);
  assert.equal((await fulfil(fakeTry.sessionId)).outcome, 'duplicate_held');
  assert.equal(cus.metadata.business_name, 'Real Build Ltd', 'unchanged by a held duplicate payment');
});
