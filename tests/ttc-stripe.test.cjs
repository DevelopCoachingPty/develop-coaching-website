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
// Endpoint tests run on a preview host with a test key (the production host needs live mode and a live key).
const PREVIEW = 'ttc-preview.vercel.app';
process.env.TTC_ALLOWED_HOSTS = PREVIEW;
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
  assert.equal(p.success_url, 'https://develop-coaching.com/trade-to-company-welcome/?plan=full&value=2495.00&session_id={CHECKOUT_SESSION_ID}');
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
  assert.equal(s.custom_text.submit.message, `**3 payments in total, then it stops by itself.** Nothing is taken after payment 3. 3-payment plan: 3 monthly payments of £900 (£2,700 total; or £855 today with your £45 workshop credit, then two monthly payments of £900), charged automatically to your saved card. ${CARD_NOTICE}`);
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
  assert.equal(r.message, 'Bookings for Trade to Company are now closed. If you have any questions, email hello@develop-coaching.com.');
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
      await handler({ method: 'POST', headers: { host: PREVIEW, 'x-real-ip': `198.51.100.${10 + i}` }, body: { email: 'Hoarder@Example.com ', plan: 'monthly', attemptId: attempt() } }, res);
      codes.push(res.code);
    }
    assert.deepEqual(codes, [400, 400, 400, 400, 400, 429]);
  });
  handler._reset();
  await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_SIGNING_SECRET: SECRET, TTC_TURNSTILE_SECRET: ttc.TURNSTILE_TEST_PASS }, async () => {
    const res = fakeRes();
    await handler({ method: 'POST', headers: { host: PREVIEW, 'x-real-ip': '192.0.2.70' }, body: { email: 'tt@example.com', plan: 'full', attemptId: attempt() } }, res);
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
    await handler({ method: 'POST', headers: { host: PREVIEW }, body: {} }, res);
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
      await handler({ method: 'POST', headers: { host: PREVIEW, 'x-real-ip': '192.0.2.80' }, body: { email: 'epws@example.com', businessName: 'EP Build', plan: 'monthly', attemptId: attempt(), paymentConsent: true, consentId: 'C1-monthly-2026-12-17' } }, res);
      assert.deepEqual(res.body, { status: 'confirm_consent', consentId: 'C2-monthly-2026-12-17', consentText: TICK, message: ttc.MESSAGES.confirmConsent(c) });
      const ok = fakeRes();
      await handler({ method: 'POST', headers: { host: PREVIEW, 'x-real-ip': '192.0.2.81' }, body: { email: 'new@example.com', businessName: 'New Build Ltd', plan: 'full', attemptId: attempt() } }, ok);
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
      const res = fakeRes(); await handler({ method: 'POST', headers: { host: PREVIEW }, body: {} }, res); assert.equal(res.code, 503);
    }));
  }
  await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_SIGNING_SECRET: SECRET, TTC_ALLOWED_HOSTS: PREVIEW }, async () => {
    for (const host of ['evil.vercel.app', 'localhost:3000']) { const res = fakeRes(); await handler({ method: 'POST', headers: { host }, body: {} }, res); assert.equal(res.code, 400, host); }
    const fwd = fakeRes(); await handler({ method: 'POST', headers: { host: 'evil.example', 'x-forwarded-host': 'develop-coaching.com' }, body: {} }, fwd); assert.equal(fwd.code, 400);
    const o = fakeRes(); await handler({ method: 'POST', headers: { host: PREVIEW, origin: 'https://evil.example' }, body: {} }, o); assert.equal(o.code, 403);
    for (const body of ['null', '[]', '7']) { const res = fakeRes(); await handler({ method: 'POST', headers: { host: PREVIEW, 'x-real-ip': `192.0.2.${body.length + 100}` }, body }, res); assert.equal(res.code, 400, body); }
  });
  const lines = await captureErrors(() => withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_live_notreal', TTC_LIVE_MODE: undefined, TTC_SIGNING_SECRET: SECRET }, async () => {
    const res = fakeRes(); await handler({ method: 'POST', headers: { host: PREVIEW }, body: {} }, res); assert.equal(res.code, 503);
  }));
  assert.ok(lines.every((l) => !/sk_live_notreal/.test(l)));
  handler._reset();
});

// ---------------- Webhook ----------------

const webhookModule = () => import('../www/api/ttc-stripe-webhook.mjs');
const core = require('../www/api/_lib/webhook-core');
const signWith = (secret, body) => { const t = Math.floor(Date.now() / 1000); return `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`; };
const stripeRequest = (body, sig) => new Request(`https://${PREVIEW}/api/ttc-stripe-webhook/`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sig }, body });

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
      const ch = Object.values(fake.db.charges).find((x) => x.payment_intent === fake.db.sessions[ws.id].payment_intent);
      fake.refund(ch.id);
      const refund = JSON.stringify({ type: 'charge.refunded', data: { object: { id: ch.id, refunded: true } } });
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

// ---------------- Opus review of PR #246 ----------------

test('OPUS-1 checkout closes automatically: none starts in the last 31 minutes before 00:00 UK on 13 Jan 2027', async () => {
  const close = 1799798400;
  assert.equal(new Date(close * 1000).toISOString(), '2027-01-13T00:00:00.000Z', 'midnight UK (GMT in January)');
  assert.equal(ttc.config({}).closeAt, close);
  const c = ttc.config({});
  assert.equal(ttc.salesClosed(c, close - 32 * 60), false, '23:28 on Tue 12 Jan: open');
  assert.equal(ttc.salesClosed(c, close - 31 * 60 + 1), true, 'a 31-minute checkout would run past midnight: closed');
  assert.equal(ttc.salesClosed(c, close + 1), true);
  for (const [now, want] of [[close - 3600, 'ok'], [close - 20 * 60, 'closed'], [close + 60, 'closed']]) {
    const { fake, stripe, c: wc } = await world({}, { start: now - 100 });
    const r = await ttc.startCheckout(stripe, { email: 'late@example.com', businessName: 'Late Ltd', plan: 'full', attemptId: attempt(), clock: () => now }, wc);
    assert.equal(r.status, want, new Date(now * 1000).toISOString());
    if (want === 'closed') {
      assert.equal(r.message, 'Bookings for Trade to Company are now closed. If you have any questions, email hello@develop-coaching.com.');
      assert.ok(!/next one/.test(r.message));
      assert.equal(Object.keys(fake.db.sessions).length, 0);
    } else assert.ok(fake.db.sessions[r.sessionId].expires_at <= close, 'the checkout link ends before the close');
  }
  // Greg can let a latecomer in up to the internal cut-off (end of Tue 19 Jan), never later.
  assert.equal(ttc.config({ TTC_CLOSE_AT: '1800100000' }).closeAt, 1800100000);
  assert.equal(ttc.config({ TTC_CLOSE_AT: '1900000000' }).closeAt, 1799798400, 'past the 19 Jan cut-off: ignored, back to the default');
  assert.equal(ttc.config({ TTC_CLOSE_AT: '1800403200' }).closeAt, 1800403200, 'exactly the cut-off is allowed');
});

test('OPUS-1 GET /api/ttc-checkout/ tells the page when sales are closed', async () => {
  const handler = require('../www/api/ttc-checkout');
  const now = Math.floor(Date.now() / 1000);
  for (const [closeAt, want] of [[now + 10 * 60, true], [now + 3 * 3600, false]]) {
    await withEnv({ TTC_CLOSE_AT: String(closeAt), TTC_SOLD_OUT: undefined }, async () => {
      const res = fakeRes();
      await handler({ method: 'GET', headers: {} }, res);
      assert.equal(res.body.closed, want);
      assert.equal(res.body.closeAt, closeAt);
    });
  }
  await withEnv({ TTC_SOLD_OUT: 'on', TTC_CLOSE_AT: String(now + 3 * 3600) }, async () => {
    const res = fakeRes(); await handler({ method: 'GET', headers: {} }, res); assert.equal(res.body.closed, true, 'emergency stop too');
  });
});

test('OPUS-4 product name is "Trade to Company (January 2027)"; "founding" appears nowhere', async () => {
  const fake = createFake();
  await runSetup(ttc.makeStripe({ key: 'sk_test_fake', fetch: fake.fetch }), ttc.config({}));
  assert.equal(fake.db.products.ttc_2027_01.name, 'Trade to Company (January 2027)');
  for (const dir of ['www/api', 'www/trade-to-company', 'www/trade-to-company-welcome', 'www/trade-to-company-terms', 'www/trade-to-company-call-booked', 'tests']) {
    // The live name checker and this test file search for the word, so they are the two exceptions.
    for (const f of fs.readdirSync(path.join(REPO, dir), { recursive: true }).filter((x) => /\.(js|mjs|cjs|html|py)$/.test(x) && !/ttc-stripe\.test\.cjs$/.test(x))) {
      const text = fs.readFileSync(path.join(REPO, dir, f), 'utf8');
      assert.ok(!/founding/i.test(text), `${dir}/${f}`);
    }
  }
});

test('OPUS-5 a failed instalment: ops alert and one buyer email (with Stripe\'s pay page) per failed invoice', async () => {
  const { fake, stripe, c, buy, fulfil, sent, notifier } = await world();
  const r = await buy('fails@example.com', { plan: 'monthly', businessName: 'Fail Build' });
  fake.complete(r.sessionId);
  await fulfil(r.sessionId);
  sent.length = 0;
  const subIdNow = fake.db.sessions[r.sessionId].subscription;
  const inv = fake.failInvoice(subIdNow);
  assert.equal(await ttc.onInvoicePaymentFailed(stripe, { id: inv.id }, c, { notifier }), 'payment_failed_notified');
  assert.deepEqual(sent.map((n) => [n.event, n.reason]), [['needs_attention', 'instalment_payment_failed'], ['instalment_payment_failed', '']]);
  const buyer = sent[1];
  assert.deepEqual([buyer.email, buyer.business_name, buyer.amount_due_gbp, buyer.pay_link], ['fails@example.com', 'Fail Build', '900.00', inv.hosted_invoice_url]);
  assert.ok(buyer.next_retry);
  assert.equal(buyer.idempotency_key, `instalment_payment_failed:${inv.id}`, 'Stripe retries reuse the key, so one email per invoice');
  // Another product's failed invoice is ignored.
  const otherCus = await stripe.post('/customers', { email: 'other@example.com', metadata: {} });
  const otherSub = await stripe.post('/subscriptions', { customer: otherCus.id, items: [{ price: (await ttc.priceByLookup(stripe, c.fullLookupKey)).id, quantity: 1 }], metadata: { app: 'ctp' } });
  assert.equal(await ttc.onInvoicePaymentFailed(stripe, { id: fake.failInvoice(otherSub.id).id }, c, { notifier }), 'ignored');
});

test('OPUS-5 a 3-payment plan ending early tells ops; ending after payment 3 or by our own stop does not', async () => {
  const { fake, stripe, c, buy, purchase, fulfil, sent, notifier } = await world();
  const r = await buy('early@example.com', { plan: 'monthly' });
  fake.complete(r.sessionId);
  await fulfil(r.sessionId);
  const sid = fake.db.sessions[r.sessionId].subscription;
  sent.length = 0;
  fake.endSubscription(sid); // e.g. Stripe gave up after failed retries
  assert.equal(await ttc.onInstalmentsEnded(stripe, { id: sid }, c, { notifier }), 'stopped_early_notified');
  assert.deepEqual([sent[0].reason, sent[0].paid_instalments], ['instalments_stopped_early', '1']);
  const done = await buy('done@example.com', { plan: 'monthly' });
  fake.complete(done.sessionId);
  await fulfil(done.sessionId);
  const dsid = fake.db.sessions[done.sessionId].subscription;
  fake.payInvoice(dsid, 90000); fake.payInvoice(dsid, 90000); fake.endSubscription(dsid);
  assert.equal(await ttc.onInstalmentsEnded(stripe, { id: dsid }, c, { notifier }), 'completed');
  await purchase('dup@example.com');
  const dup = await buy('dup@example.com', { plan: 'monthly' });
  fake.complete(dup.sessionId);
  assert.equal((await fulfil(dup.sessionId)).outcome, 'duplicate_held');
  assert.equal(await ttc.onInstalmentsEnded(stripe, { id: fake.db.sessions[dup.sessionId].subscription }, c, { notifier }), 'stopped_by_us');
});

test('OPUS-5 the webhook routes invoice.payment_failed and customer.subscription.deleted', async () => {
  const { fake, buy, fulfil, c } = await world();
  const r = await buy('route@example.com', { plan: 'monthly' });
  fake.complete(r.sessionId);
  await fulfil(r.sessionId);
  const sid = fake.db.sessions[r.sessionId].subscription;
  const inv = fake.failInvoice(sid);
  const { POST } = await webhookModule();
  const secret = 'whsec_route';
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  try {
    await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', STRIPE_TTC_WEBHOOK_SECRET: secret, TTC_OPEN_AT: String(c.openAt), TTC_NOTIFY_WEBHOOK_URL: 'https://h.example/x' }, async () => {
      const failed = JSON.stringify({ type: 'invoice.payment_failed', data: { object: { id: inv.id } } });
      assert.equal((await (await POST(stripeRequest(failed, signWith(secret, failed)))).json()).outcome, 'payment_failed_notified');
      fake.endSubscription(sid);
      const ended = JSON.stringify({ type: 'customer.subscription.deleted', data: { object: { id: sid } } });
      assert.equal((await (await POST(stripeRequest(ended, signWith(secret, ended)))).json()).outcome, 'stopped_early_notified');
    });
  } finally { globalThis.fetch = realFetch; }
  assert.deepEqual(fake.notifications.map((n) => n.reason || n.event), ['instalment_payment_failed', 'instalment_payment_failed', 'instalments_stopped_early']);
});

test('OPUS-6 a missing email URL never stops the 3-payment limit being attached', async () => {
  const { fake, buy, c } = await world();
  const r = await buy('nourl@example.com', { plan: 'monthly' });
  fake.complete(r.sessionId);
  const { POST } = await webhookModule();
  const secret = 'whsec_nourl';
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  try {
    await captureErrors(() => withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', STRIPE_TTC_WEBHOOK_SECRET: secret, TTC_OPEN_AT: String(c.openAt), TTC_NOTIFY_WEBHOOK_URL: undefined }, async () => {
      const payload = JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: r.sessionId, metadata: { ttc_cohort: c.cohort } } } });
      const res = await POST(stripeRequest(payload, signWith(secret, payload)));
      assert.equal(res.status, 500, 'the email step fails, so Stripe retries');
    }));
  } finally { globalThis.fetch = realFetch; }
  const sub = fake.db.subscriptions[fake.db.sessions[r.sessionId].subscription];
  assert.ok(sub.schedule, 'but the schedule is already attached');
  assert.equal(fake.db.schedules[sub.schedule].end_behavior, 'cancel');
});

test('OPUS-6 the daily check attaches a missing 3-payment limit and alerts ops; the cron endpoint needs its secret', async () => {
  const { fake, stripe, c, buy, purchase, sent, notifier } = await world();
  await purchase('fine@example.com');
  const r = await buy('missed@example.com', { plan: 'monthly' });
  fake.complete(r.sessionId); // the webhook never ran
  const res = await ttc.dailyCheck(stripe, c, { notifier });
  assert.deepEqual(res.unscheduledFixed, [r.sessionId]);
  assert.equal(res.errors.length, 0);
  const sub = fake.db.subscriptions[fake.db.sessions[r.sessionId].subscription];
  assert.equal(fake.db.schedules[sub.schedule].end_behavior, 'cancel', 'limit attached');
  assert.ok(sent.some((n) => n.reason === 'daily_check'));
  sent.length = 0;
  assert.deepEqual((await ttc.dailyCheck(stripe, c, { notifier })).unscheduledFixed, [], 'quiet once fixed');
  assert.ok(!sent.some((n) => n.reason === 'daily_check'));
  const cron = require('../www/api/ttc-cron');
  const cronSecret = 'c'.repeat(40);
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  try {
    await withEnv({ CRON_SECRET: cronSecret, STRIPE_TTC_SECRET_KEY: 'sk_test_fake', TTC_OPEN_AT: String(c.openAt), TTC_NOTIFY_WEBHOOK_URL: 'https://h.example/x' }, async () => {
      for (const auth of [undefined, 'Bearer wrong', `Bearer ${cronSecret}x`]) {
        const bad = fakeRes(); await cron({ method: 'GET', headers: { host: PREVIEW, authorization: auth } }, bad); assert.equal(bad.code, 401);
      }
      const ok = fakeRes(); await cron({ method: 'GET', headers: { host: PREVIEW, authorization: `Bearer ${cronSecret}` } }, ok);
      assert.equal(ok.code, 200);
      assert.deepEqual(Object.keys(ok.body).sort(), ['checked', 'errors', 'pastDue', 'unscheduledFixed'], 'counts only, no buyer details');
    });
  } finally { globalThis.fetch = realFetch; }
});

test('OPUS-7 a full refund of an instalment charge stops the remaining payments; partial refunds do not', async () => {
  const { fake, stripe, c, buy, fulfil, sent, notifier } = await world();
  const r = await buy('buyback@example.com', { plan: 'monthly' });
  fake.complete(r.sessionId);
  await fulfil(r.sessionId);
  const sid = fake.db.sessions[r.sessionId].subscription;
  const charge = Object.values(fake.db.charges).find((x) => x.invoice && fake.db.invoices[x.invoice].subscription === sid);
  assert.equal(await ttc.onChargeRefunded(stripe, { id: charge.id }, c, null, { notifier }), 'ignored', 'not refunded (or only partly): nothing changes');
  sent.length = 0;
  fake.refund(charge.id);
  assert.equal(await ttc.onChargeRefunded(stripe, { id: charge.id }, c, null, { notifier }), 'instalments_stopped');
  const sub = fake.db.subscriptions[sid];
  assert.deepEqual([sub.status, sub.metadata.ttc_stopped], ['canceled', 'refund'], 'no payment 2 or 3');
  assert.deepEqual(sent.map((n) => n.reason), ['buyback_refund']);
  assert.equal(await ttc.onChargeRefunded(stripe, { id: charge.id }, c, null, { notifier }), 'already_stopped', 'repeat delivery is harmless');
  assert.equal(await ttc.onInstalmentsEnded(stripe, { id: sid }, c, { notifier }), 'stopped_by_us', 'no second alert when Stripe reports the end');
});

test('OPUS-10/11 live mode needs Turnstile; the production host needs live mode and a live key; previews need a test key', async () => {
  const handler = require('../www/api/ttc-checkout');
  handler._reset();
  const call = async (vars, host) => {
    let res;
    await captureErrors(() => withEnv({ TTC_SIGNING_SECRET: SECRET, TTC_ALLOWED_HOSTS: PREVIEW, ...vars }, async () => {
      res = fakeRes();
      await handler({ method: 'POST', headers: { host, 'x-real-ip': `192.0.2.${Math.floor(Math.random() * 200)}` }, body: { email: 'x@example.com', businessName: 'X Ltd', plan: 'full', attemptId: attempt() } }, res);
    }));
    return res.code;
  };
  assert.equal(await call({ STRIPE_TTC_SECRET_KEY: 'sk_live_x', TTC_LIVE_MODE: 'on', TTC_TURNSTILE_SECRET: undefined }, 'develop-coaching.com'), 503, 'live without Turnstile');
  assert.equal(await call({ STRIPE_TTC_SECRET_KEY: 'sk_test_x', TTC_LIVE_MODE: undefined, TTC_TURNSTILE_SECRET: undefined }, 'develop-coaching.com'), 503, 'production with a test key');
  assert.equal(await call({ STRIPE_TTC_SECRET_KEY: 'sk_live_x', TTC_LIVE_MODE: 'on', TTC_TURNSTILE_SECRET: 'real-secret' }, PREVIEW), 503, 'preview with a live key');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ success: false }) });
  try {
    assert.equal(await call({ STRIPE_TTC_SECRET_KEY: 'sk_live_x', TTC_LIVE_MODE: 'on', TTC_TURNSTILE_SECRET: 'real-secret' }, 'develop-coaching.com'), 400, 'production, live mode, live key, Turnstile: gets as far as the bot check');
  } finally { globalThis.fetch = realFetch; }
  assert.equal(ttc.hostKeyProblem('develop-coaching.com', 'sk_live_x', ttc.config({ TTC_LIVE_MODE: 'on' })), '');
  assert.equal(ttc.hostKeyProblem(PREVIEW, 'sk_test_x', ttc.config({})), '');
  await withEnv({ STRIPE_TTC_SECRET_KEY: 'sk_test_fake', STRIPE_TTC_WEBHOOK_SECRET: 'whsec_x' }, async () => {
    const lines = await captureErrors(async () => {
      const r = await core.handleStripeWebhook({ payload: '{}', signature: 'x', host: 'develop-coaching.com' });
      assert.equal(r.status, 503, 'webhook on the production host with a test key');
    });
    assert.ok(lines.some((l) => /production host/.test(l)));
  });
  handler._reset();
});

test('OPUS-16 purchase tracking gets the real amount paid today (after any £45 credit)', async () => {
  const { fake, stripe, c, buy } = await world();
  await ttc.grantWorkshopCredit(stripe, 'trk1@example.com', c);
  await ttc.grantWorkshopCredit(stripe, 'trk2@example.com', c);
  const cases = [['trk0@example.com', 'full', '2495.00'], ['trk1@example.com', 'full', '2450.00'], ['trk3@example.com', 'monthly', '900.00'], ['trk2@example.com', 'monthly', '855.00']];
  for (const [email, plan, value] of cases) {
    await buy(email, { plan });
    assert.match(sessionPosts(fake).pop().params.success_url, new RegExp(`\\?plan=${plan}&value=${value.replace('.', '\\.')}&session_id=\\{CHECKOUT_SESSION_ID\\}$`), email);
  }
});

// ---------------- Re-review of PR #246 ----------------

test('N1 the daily job runs on the *.vercel.app production URL Vercel calls crons on (live key, live mode)', async () => {
  const { fake, c, purchase } = await world();
  await purchase('cronlive@example.com');
  const cron = require('../www/api/ttc-cron');
  const cronSecret = 'c'.repeat(40);
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  try {
    for (const [key, live] of [['sk_live_notreal', 'on'], ['sk_test_fake', undefined]]) {
      await withEnv({ CRON_SECRET: cronSecret, STRIPE_TTC_SECRET_KEY: key, TTC_LIVE_MODE: live, TTC_OPEN_AT: String(c.openAt), TTC_NOTIFY_WEBHOOK_URL: 'https://h.example/x' }, async () => {
        const res = fakeRes();
        await cron({ method: 'GET', headers: { host: 'develop-coaching-website-abc123.vercel.app', authorization: `Bearer ${cronSecret}` } }, res);
        assert.equal(res.code, 200, key);
        assert.ok(res.body.checked >= 1);
      });
    }
    await captureErrors(() => withEnv({ CRON_SECRET: cronSecret, STRIPE_TTC_SECRET_KEY: 'sk_live_notreal', TTC_LIVE_MODE: undefined }, async () => {
      const res = fakeRes();
      await cron({ method: 'GET', headers: { host: 'x.vercel.app', authorization: `Bearer ${cronSecret}` } }, res);
      assert.equal(res.code, 503, 'a live key still needs TTC_LIVE_MODE=on');
    }));
  } finally { globalThis.fetch = realFetch; }
});

test('N2 one failed-payment email per invoice: Stripe retries and redeliveries send nothing more; a failed send is retried', async () => {
  const { fake, stripe, c, buy, fulfil, sent, notifier } = await world();
  const r = await buy('retry@example.com', { plan: 'monthly' });
  fake.complete(r.sessionId);
  await fulfil(r.sessionId);
  const inv = fake.failInvoice(fake.db.sessions[r.sessionId].subscription);
  // The email tool is down for the first delivery: nothing is stamped, so the next delivery sends.
  await assert.rejects(ttc.onInvoicePaymentFailed(stripe, { id: inv.id }, c, { notifier: () => { throw new Error('email tool down'); } }));
  assert.equal(fake.db.invoices[inv.id].metadata, undefined);
  sent.length = 0;
  assert.equal(await ttc.onInvoicePaymentFailed(stripe, { id: inv.id }, c, { notifier }), 'payment_failed_notified');
  inv.attempt_count = 2; inv.next_payment_attempt += 3 * 86400; // Stripe retries the same invoice
  assert.equal(await ttc.onInvoicePaymentFailed(stripe, { id: inv.id }, c, { notifier }), 'already_notified');
  assert.equal(await ttc.onInvoicePaymentFailed(stripe, { id: inv.id }, c, { notifier }), 'already_notified', 'redelivery');
  assert.deepEqual(sent.map((n) => n.event), ['needs_attention', 'instalment_payment_failed'], 'one ops alert and one buyer email in total');
  assert.ok(fake.db.invoices[inv.id].metadata.ttc_fail_notified);
});

test('N2 the daily check does not re-alert ops every morning about a held duplicate or a missing card', async () => {
  const { fake, stripe, c, buy, purchase, sent, notifier } = await world();
  await purchase('daily@example.com');
  const dup = await buy('daily@example.com', { plan: 'monthly' });
  fake.complete(dup.sessionId);
  const full = await buy('nocard2@example.com');
  fake.complete(full.sessionId);
  fake.db.payment_intents[fake.db.sessions[full.sessionId].payment_intent].payment_method = null;
  sent.length = 0;
  await ttc.dailyCheck(stripe, c, { notifier });
  const day1 = sent.filter((n) => n.event === 'needs_attention').map((n) => n.reason).sort();
  assert.deepEqual(day1.filter((x) => x !== 'daily_check'), ['duplicate_booking', 'no_saved_card']);
  sent.length = 0;
  await ttc.dailyCheck(stripe, c, { notifier });
  await ttc.dailyCheck(stripe, c, { notifier });
  assert.deepEqual(sent.filter((n) => n.event === 'needs_attention' && n.reason !== 'daily_check').map((n) => n.reason), [], 'days 2 and 3: quiet');
  assert.equal(fake.db.subscriptions[fake.db.sessions[dup.sessionId].subscription].metadata.ttc_alerted, 'duplicate_booking');
  assert.equal(fake.db.payment_intents[fake.db.sessions[full.sessionId].payment_intent].metadata.ttc_alerted, 'no_saved_card');
});

test('N6 a partial refund of an instalment changes nothing but tells ops; a full refund of payment 2 stops payment 3', async () => {
  const { fake, stripe, c, buy, fulfil, sent, notifier } = await world();
  const r = await buy('partial@example.com', { plan: 'monthly' });
  fake.complete(r.sessionId);
  await fulfil(r.sessionId);
  const sid = fake.db.sessions[r.sessionId].subscription;
  const ch1 = Object.values(fake.db.charges).find((x) => x.invoice && fake.db.invoices[x.invoice].subscription === sid);
  sent.length = 0;
  fake.refund(ch1.id, 10000);
  assert.equal(await ttc.onChargeRefunded(stripe, { id: ch1.id }, c, null, { notifier }), 'partial_refund_alerted');
  assert.deepEqual([sent[0].reason, sent[0].amount_paid_gbp], ['partial_refund_no_change', '100.00']);
  assert.equal(fake.db.subscriptions[sid].status, 'active', 'plan carries on');
  const inv2 = fake.payInvoice(sid, 90000); // payment 2 taken
  fake.refund(inv2.charge);
  assert.equal(await ttc.onChargeRefunded(stripe, { id: inv2.charge }, c, null, { notifier }), 'instalments_stopped');
  assert.equal(fake.db.subscriptions[sid].status, 'canceled', 'payment 3 will not be taken');
  // A pay-in-full refund has no plan to stop.
  const { purchase } = { purchase: null };
  void purchase;
});

test('N3/N5 final terms version (go-live list is in the PR body)', () => {
  assert.equal(ttc.config({}).termsVersion, '2026-12-17', 'final terms version, no draft marker');
});

// ---------- PASTDUE: the shared account leaves a plan PAST DUE after the last retry (not cancelled) ----------

async function pastDuePlan(email) {
  const w = await world();
  const r = await w.buy(email, { plan: 'monthly' });
  w.fake.complete(r.sessionId);
  await w.fulfil(r.sessionId);
  const sid = w.fake.db.sessions[r.sessionId].subscription;
  const inv = w.fake.failInvoice(sid); // payment 2 declines (checkout already paid payment 1)
  return { ...w, sid, inv };
}

test('PASTDUE-1 first failure: one alert and one buyer email; last retry failed: one more ops alert; the plan is never stopped automatically', async () => {
  const { fake, stripe, c, sent, notifier, sid, inv } = await pastDuePlan('pastdue@example.com');
  sent.length = 0;
  assert.equal(await ttc.onInvoicePaymentFailed(stripe, { id: inv.id }, c, { notifier }), 'payment_failed_notified');
  for (let i = 2; i <= 3; i++) { inv.attempt_count = i; inv.next_payment_attempt += 5 * 86400; assert.equal(await ttc.onInvoicePaymentFailed(stripe, { id: inv.id }, c, { notifier }), 'already_notified'); }
  fake.retriesExhausted(inv.id);
  assert.equal(await ttc.onInvoicePaymentFailed(stripe, { id: inv.id }, c, { notifier }), 'no_more_retries_notified');
  assert.equal(await ttc.onInvoicePaymentFailed(stripe, { id: inv.id }, c, { notifier }), 'already_notified', 'redelivery of the last failure');
  assert.deepEqual(sent.map((n) => [n.event, n.reason]), [['needs_attention', 'instalment_payment_failed'], ['instalment_payment_failed', ''], ['needs_attention', 'instalment_no_more_retries']]);
  const last = sent[2];
  assert.equal(last.paid_instalments, '1');
  assert.equal(last.email, 'pastdue@example.com');
  assert.equal(last.idempotency_key, `needs_attention:${inv.id}:instalment_no_more_retries`);
  const sub = fake.db.subscriptions[sid];
  assert.equal(sub.status, 'past_due', 'left past due, as the account settings do');
  assert.ok(!sub.metadata.ttc_stopped, 'not stopped by us');
  const sched = fake.db.schedules[sub.schedule];
  assert.equal(sched.status, 'active', 'payment 3 is still due');
});

test('PASTDUE-2 Smart Retries off or a 3DS card (no retry at all): both alerts on the first failure, once', async () => {
  const { fake, stripe, c, sent, notifier, inv } = await pastDuePlan('noretry@example.com');
  fake.retriesExhausted(inv.id);
  sent.length = 0;
  assert.equal(await ttc.onInvoicePaymentFailed(stripe, { id: inv.id }, c, { notifier }), 'no_more_retries_notified');
  assert.equal(await ttc.onInvoicePaymentFailed(stripe, { id: inv.id }, c, { notifier }), 'already_notified');
  assert.deepEqual(sent.map((n) => n.reason || n.event), ['instalment_payment_failed', 'instalment_payment_failed', 'instalment_no_more_retries']);
});

test('PASTDUE-3 webhook missed: the daily check sends the buyer email and the last-retry alert once, then stays quiet', async () => {
  const { fake, stripe, c, sent, notifier, inv } = await pastDuePlan('missed@example.com');
  sent.length = 0;
  let r = await ttc.dailyCheck(stripe, c, { notifier });
  assert.equal(r.pastDue.length, 1);
  assert.deepEqual(sent.map((n) => n.reason || n.event), ['instalment_payment_failed', 'instalment_payment_failed'], 'day 1: the missed first-failure messages');
  sent.length = 0;
  await ttc.dailyCheck(stripe, c, { notifier });
  assert.deepEqual(sent, [], 'day 2: quiet while Stripe retries');
  fake.retriesExhausted(inv.id);
  await ttc.dailyCheck(stripe, c, { notifier });
  await ttc.dailyCheck(stripe, c, { notifier });
  assert.deepEqual(sent.map((n) => n.reason), ['instalment_no_more_retries'], 'one last-retry alert over two mornings');
});

test('PASTDUE-4 the buyer pays late through the link: no more messages and the plan carries on', async () => {
  const { fake, stripe, c, sent, notifier, sid, inv } = await pastDuePlan('late@example.com');
  await ttc.onInvoicePaymentFailed(stripe, { id: inv.id }, c, { notifier });
  fake.payOpen(inv.id);
  fake.retriesExhausted(inv.id);
  sent.length = 0;
  assert.equal(await ttc.onInvoicePaymentFailed(stripe, { id: inv.id }, c, { notifier }), 'not_owed', 'a late event for a paid invoice says nothing');
  const r = await ttc.dailyCheck(stripe, c, { notifier });
  assert.deepEqual(r.pastDue, []);
  assert.deepEqual(sent, []);
  assert.equal(fake.db.subscriptions[sid].status, 'active');
});

test('PASTDUE-5 a held pay-in-full duplicate run twice through the daily check: one alert in total and it stays held', async () => {
  const { fake, stripe, c, buy, purchase, sent, notifier, fulfil } = await world();
  const first = await purchase('heldfull@example.com');
  const again = await buy('heldfull@example.com');
  fake.complete(again.sessionId);
  sent.length = 0;
  await ttc.dailyCheck(stripe, c, { notifier });
  await ttc.dailyCheck(stripe, c, { notifier });
  assert.deepEqual(sent.filter((n) => n.reason !== 'daily_check').map((n) => n.reason), ['duplicate_booking'], 'one alert over two runs');
  assert.equal((await fulfil(again.sessionId)).outcome, 'duplicate_held', 'still held');
  assert.equal(fake.db.customers[first.session.customer].metadata.ttc_placed_session, first.session.id, 'the first booking stays');
  assert.equal(fake.db.payment_intents[fake.db.sessions[again.sessionId].payment_intent].metadata.ttc_alerted, 'duplicate_booking');
});

// ---------- CHECKOUT-TEXT: the 3-payment limit is said first on Stripe Checkout ----------

test('CHECKOUT-TEXT the 3-payment price sits on its own product whose description leads with the limit; pay in full is unchanged', async () => {
  const { fake, stripe, c, buy } = await world();
  const m = await buy('limit@example.com', { plan: 'monthly' });
  const ms = fake.db.sessions[m.sessionId];
  const mPrice = fake.db.prices[ms._line_items[0].price];
  assert.equal(mPrice.product, c.instalmentProductId);
  const mProduct = fake.db.products[mPrice.product];
  assert.ok(mProduct.description.startsWith('3 payments only. Ends automatically after payment 3. 12 live weekly sessions'), mProduct.description);
  assert.equal(mProduct.name, 'Trade to Company (January 2027)', 'same name on Checkout, receipts and invoices');
  assert.ok(ms.custom_text.submit.message.startsWith('**3 payments in total, then it stops by itself.** Nothing is taken after payment 3. 3-payment plan:'));
  assert.ok(ms.custom_text.submit.message.length <= 1200, 'Stripe custom text limit');
  const f = await buy('limitfull@example.com');
  const fs2 = fake.db.sessions[f.sessionId];
  const fProduct = fake.db.products[fake.db.prices[fs2._line_items[0].price].product];
  assert.equal(fProduct.id, c.productId);
  assert.ok(fProduct.description.startsWith('12 live weekly sessions'), 'pay in full keeps the plain description');
  assert.ok(!/payments in total/.test(fs2.custom_text.submit.message), 'pay in full has no 3-payment line');
  assert.equal(ttc.instalmentConsent(c).text, 'I authorise Develop Coaching Pty Ltd to take my 3 monthly course payments of £900 from this card. If you have a £45 workshop credit, it comes off the first payment.', 'the tick wording (and so its stored hash) is unchanged');
  assert.deepEqual(fake.db.coupons[c.couponId].applies_to.products.sort(), [c.productId, c.instalmentProductId].sort(), 'the £45 credit works on both plans');
});

test('CHECKOUT-TEXT setup moves an old 3-payment price onto the new product (lookup key transferred), then is idempotent; checkout refuses a price on the wrong product', async () => {
  const fake = createFake();
  const stripe = ttc.makeStripe({ key: 'sk_test_fake', fetch: fake.fetch });
  const c = ttc.config({ TTC_OPEN_AT: String(fake.now() - 10), TTC_SIGNING_SECRET: SECRET });
  await stripe.post('/products', { id: c.productId, name: 'Trade to Company (January 2027)', description: 'old' });
  const old = await stripe.post('/prices', { product: c.productId, currency: 'gbp', unit_amount: 90000, recurring: { interval: 'month' }, lookup_key: ttc.instalmentLookupKey(c, 90000) });
  await stripe.post('/prices', { product: c.productId, currency: 'gbp', unit_amount: c.fullPence, lookup_key: c.fullLookupKey });
  await assert.rejects(ttc.resolvePrices(stripe, c), /not on the 3-payment product/, 'only the product guard can fail here');
  const r1 = await runSetup(stripe, c);
  assert.equal(r1.objects.instalmentPrices[0].movedFrom, old.id);
  const now = await ttc.priceByLookup(stripe, ttc.instalmentLookupKey(c, 90000));
  assert.equal(now.product, c.instalmentProductId);
  assert.equal(fake.db.prices[old.id].lookup_key, null, 'the old price lost the key and is otherwise untouched');
  assert.equal(fake.db.prices[old.id].active, true);
  const r2 = await runSetup(stripe, c);
  assert.equal(r2.objects.instalmentPrices[0].existed, true, 'second run changes nothing');
  assert.equal((await ttc.resolvePrices(stripe, c)).instalments.byAmount[90000].id, now.id);
});

// ---------- LIVE MODE (R2): site-code parts (the setup/ops script tests run in the private folder) ----------
const FAKE_RK_LIVE = ['rk', 'live', 'notreal_placeholder'].join('_'); // not a key: shape only




test('LIVE fulfil dry run: the 3-payment schedule update is printed, never sent', async () => {
  const { fake, stripe, c, buy } = await world();
  const r = await buy('dryfulfil@example.com', { plan: 'monthly' });
  fake.complete(r.sessionId);
  const sub = fake.db.sessions[r.sessionId].subscription;
  const sched = await stripe.post('/subscription_schedules', { from_subscription: sub });
  const n = fake.calls.length;
  const lines = [];
  await ttc.fulfil(stripe, r.sessionId, c, { dryRun: true, log: (l) => lines.push(l), notifier: () => true });
  assert.deepEqual(fake.calls.slice(n).filter((x) => x.method !== 'GET'), []);
  assert.ok(lines.some((l) => l.includes(`WOULD POST /v1/subscription_schedules/${sched.id}`)));
});



test('LIVE redaction: Stripe errors never show a key or webhook secret', async () => {
  const leaky = async () => ({ ok: false, status: 401, json: async () => ({ error: { message: `Invalid API Key provided: ${FAKE_RK_LIVE}xyz, also sk_test_abc123 and whsec_abcdef` } }) });
  const stripe = ttc.makeStripe({ key: FAKE_RK_LIVE, fetch: leaky });
  await assert.rejects(stripe.get('/prices/x'), (e) => !/rk_live_n|sk_test_a|whsec_a/.test(e.message) && /rk_live_\[redacted\]/.test(e.message) && /whsec_\[redacted\]/.test(e.message));
});


// ---------- FIRSTNAME: "Hi Sam" in emails, from the Checkout billing name ----------

test('FIRSTNAME parsing: first word, plain letters only, blank for missing, company or odd values; title-cased only when all caps or all lower', () => {
  const cases = [
    ['Sam Smith', 'Sam'], ['  sam   smith ', 'Sam'], ['SAM SMITH', 'Sam'], ['McDonald Bob', 'McDonald'], ['jean-luc picard', 'Jean-Luc'],
    ['o’neil murphy', "O'Neil"], ['ÉMILE ZOLA', 'Émile'], ['Dr Sam Lee', 'Sam'], ['Mrs. jo bloggs', 'Jo'], ['Cher', 'Cher'],
    ['', ''], [null, ''], [undefined, ''], ['   ', ''],
    ['Acme Builders Ltd', ''], ['ACME LIMITED', ''], ['Smith & Sons', ''], ['Bob Smith Co.', ''], ['Brick Pty', ''], ['Sam Smith Construction', ''],
    ['<script>alert(1)</script>', ''], ['<b>Sam</b> Smith', ''], ['Sam<img src=x onerror=alert(1)>', ''], ['javascript:alert(1)', ''],
    ['=HYPERLINK("http://x")', ''], ['Sam" onmouseover="x', ''], ['{{first_name}}', ''], ['Sam1 Smith', ''], ['sam@example.com', ''],
    ['A'.repeat(31) + ' Smith', ''], ['Sam\nBcc: evil@example.com', ''], ['Sam\tSmith', 'Sam'],
  ];
  for (const [input, want] of cases) assert.equal(ttc.firstNameFrom(input), want, JSON.stringify(input));
  for (const [input] of cases) assert.ok(!/[<>"&=:{}/\\]/.test(ttc.firstNameFrom(input)), 'plain text only');
});

test('FIRSTNAME end to end: sent in the welcome email, stored on the TTC customer, reused in a later failed-payment email; blank and hostile names send ""', async () => {
  const { fake, stripe, c, buy, fulfil, sent, notifier } = await world();
  const r = await buy('named@example.com', { plan: 'monthly' });
  fake.complete(r.sessionId, { billingName: 'SAM SMITH' });
  sent.length = 0;
  await fulfil(r.sessionId);
  const welcome = sent.find((n) => n.event === 'purchase_confirmed');
  assert.equal(welcome.first_name, 'Sam');
  const cus = fake.db.customers[fake.db.sessions[r.sessionId].customer];
  assert.equal(cus.metadata.ttc_first_name, 'Sam');
  const inv = fake.failInvoice(fake.db.sessions[r.sessionId].subscription);
  sent.length = 0;
  await ttc.onInvoicePaymentFailed(stripe, { id: inv.id }, c, { notifier });
  assert.equal(sent.find((n) => n.event === 'instalment_payment_failed').first_name, 'Sam', 'the later email uses the stored name');
  cus.metadata.ttc_first_name = '<b>Sam</b>'; // edited by hand in the Dashboard
  const inv2 = fake.failInvoice(fake.db.sessions[r.sessionId].subscription);
  sent.length = 0;
  await ttc.onInvoicePaymentFailed(stripe, { id: inv2.id }, c, { notifier });
  assert.equal(sent.find((n) => n.event === 'instalment_payment_failed').first_name, '', 'a stored value is re-checked, never trusted');
  for (const [email, billingName] of [['blank@example.com', ''], ['firm@example.com', 'Acme Builders Ltd'], ['evil@example.com', '<script>alert(1)</script>']]) {
    const b = await buy(email);
    fake.complete(b.sessionId, { billingName });
    sent.length = 0;
    await fulfil(b.sessionId);
    const w = sent.find((n) => n.event === 'purchase_confirmed');
    assert.equal(w.first_name, '', billingName);
    assert.ok(!JSON.stringify(sent).includes('<script'), 'nothing hostile reaches the email tool');
    assert.equal(fake.db.customers[fake.db.sessions[b.sessionId].customer].metadata.ttc_first_name, undefined, 'nothing stored');
  }
  assert.ok(Object.keys(ttc.notificationPayload('needs_attention', c, {})).includes('first_name'), 'every payload has the field (blank when unknown)');
});

// ---------- BONUS: fast-action bonus pack until 23:59:59 UK on Fri 8 Jan 2027 ----------

test('BONUS deadline: default is 23:59:59 UK on 8 Jan 2027; TTC_BONUS_UNTIL can only move it earlier', () => {
  const DEFAULT = 1799452799;
  assert.equal(new Date(DEFAULT * 1000).toISOString(), '2027-01-08T23:59:59.000Z', 'GMT in January, so UK time = UTC');
  assert.equal(ttc.config({}).bonusUntil, DEFAULT);
  assert.equal(ttc.config({ TTC_BONUS_UNTIL: '1799000000' }).bonusUntil, 1799000000, 'earlier is allowed');
  assert.equal(ttc.config({ TTC_BONUS_UNTIL: String(DEFAULT) }).bonusUntil, DEFAULT);
  for (const later of [String(DEFAULT + 1), '1800403200', '1799452799000', '9999999999']) assert.equal(ttc.config({ TTC_BONUS_UNTIL: later }).bonusUntil, DEFAULT, `later ${later} is ignored`);
  for (const junk of ['', 'abc', '-5', '0', '1.5', '1799000000.5', ' ', 'Infinity', '1e9', '20270108', '2027010823', '179945279', '0179945279']) assert.equal(ttc.config({ TTC_BONUS_UNTIL: junk }).bonusUntil, DEFAULT, `junk ${JSON.stringify(junk)} is ignored`);
  assert.equal(ttc.config({ TTC_BONUS_UNTIL: '1797552000' }).bonusUntil, 1797552000, 'a valid past time (18 Dec 2026) ends the bonus at once');
  assert.equal(ttc.config({ TTC_BONUS_UNTIL: ' 1799000000 ' }).bonusUntil, 1799000000, 'surrounding spaces are fine');
});

test('BONUS GET config returns bonusUntil next to closeAt (so the page can hide its bonus box by itself)', async () => {
  const handler = require('../www/api/ttc-checkout');
  for (const [env, want] of [[{ TTC_BONUS_UNTIL: undefined }, 1799452799], [{ TTC_BONUS_UNTIL: '1799100000' }, 1799100000], [{ TTC_BONUS_UNTIL: '1800000000' }, 1799452799]]) {
    await withEnv(env, async () => {
      const res = fakeRes();
      await handler({ method: 'GET', headers: {} }, res);
      assert.equal(res.body.bonusUntil, want);
      assert.equal(res.body.closeAt, 1799798400);
    });
  }
});

test('BONUS payload: bonus_eligible is on purchase_confirmed only; yes when Stripe created the checkout at or before the deadline, by Stripe time not arrival time', async () => {
  const { fake, c, buy, fulfil, sent } = await world();
  const welcome = async (email, created, plan = 'full') => {
    const r = await buy(email, { plan });
    fake.complete(r.sessionId);
    fake.db.sessions[r.sessionId].created = created;
    sent.length = 0;
    await fulfil(r.sessionId);
    return sent.find((n) => n.event === 'purchase_confirmed');
  };
  assert.equal((await welcome('ontime@example.com', c.bonusUntil)).bonus_eligible, 'yes', 'created exactly at the deadline');
  assert.equal((await welcome('late@example.com', c.bonusUntil + 1)).bonus_eligible, 'no', 'one second later');
  assert.equal((await welcome('early3@example.com', c.bonusUntil - 86400, 'monthly')).bonus_eligible, 'yes', '3-payment plan too');
  fake.advance(c.bonusUntil + 3 * 86400 - fake.now()); // the webhook (or the daily check) arrives days late
  assert.ok(fake.now() > c.bonusUntil);
  assert.equal((await welcome('retry@example.com', c.bonusUntil - 60)).bonus_eligible, 'yes', 'a late delivery keeps the bonus');
  assert.equal(ttc.notificationPayload('purchase_confirmed', c, {}).bonus_eligible, 'no', 'unknown means no');
  for (const bad of [0, -1, null, undefined, '1799000000', 1799000000.5]) {
    assert.equal((await welcome(`bad${String(bad).replace(/\W/g, '')}@example.com`, bad)).bonus_eligible, 'no', `malformed created ${String(bad)} fails closed`);
  }
  for (const ev of ['instalment_payment_failed', 'needs_attention']) assert.ok(!('bonus_eligible' in ttc.notificationPayload(ev, c, { bonusEligible: true })), `${ev} has no bonus field`);
});

test('BONUS GET config: exactly these keys, so no internal field can leak later', async () => {
  const handler = require('../www/api/ttc-checkout');
  await withEnv({ TTC_TURNSTILE_SITE_KEY: '1x00000000000000000000AA' }, async () => {
    const res = fakeRes();
    await handler({ method: 'GET', headers: {} }, res);
    assert.equal(res.code, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ['bonusUntil', 'cardNotice', 'closeAt', 'closed', 'instalments', 'monthlyConsent', 'turnstileSiteKey']);
  });
});

// ---------- BUYBACK: until the end of Wed 27 Jan 2027, refund every paid payment in full ----------

async function twoPaid(email) {
  const w = await world();
  const r = await w.buy(email, { plan: 'monthly' });
  w.fake.complete(r.sessionId);
  await w.fulfil(r.sessionId);
  const sid = w.fake.db.sessions[r.sessionId].subscription;
  const inv1 = Object.values(w.fake.db.invoices).find((i) => i.subscription === sid && i.status === 'paid');
  const inv2 = w.fake.payInvoice(sid, 90000); // payment 2, taken on 18 Jan
  return { ...w, sid, ch1: inv1.charge, ch2: inv2.charge };
}

test('BUYBACK terms version: TTC_TERMS_VERSION sets the new terms date; invalid or older values keep the default', () => {
  assert.equal(ttc.config({}).termsVersion, '2026-12-17');
  assert.equal(ttc.config({ TTC_TERMS_VERSION: '2026-12-19' }).termsVersion, '2026-12-19');
  assert.equal(ttc.config({ TTC_TERMS_VERSION: ' 2027-01-05 ' }).termsVersion, '2027-01-05');
  for (const bad of ['', '2027-02-30', '19-12-2026', '2026-12-1', '2026-12-16', 'latest', '2026-12-19T00:00']) assert.equal(ttc.config({ TTC_TERMS_VERSION: bad }).termsVersion, '2026-12-17', JSON.stringify(bad));
});

test('BUYBACK 18 Dec joiner, 2 paid, both refunded: plan stops on the first, payment 3 never runs, ops sees "paid 2, refunded 1" then "paid 2, refunded 2"', async () => {
  const { fake, stripe, c, sent, notifier, sid, ch1, ch2 } = await twoPaid('dec18@example.com');
  sent.length = 0;
  fake.refund(ch1);
  assert.equal(await ttc.onChargeRefunded(stripe, { id: ch1 }, c, null, { notifier }), 'instalments_stopped');
  assert.deepEqual([fake.db.subscriptions[sid].status, fake.db.subscriptions[sid].metadata.ttc_stopped], ['canceled', 'refund'], 'no payment 3');
  fake.refund(ch2);
  assert.equal(await ttc.onChargeRefunded(stripe, { id: ch2 }, c, null, { notifier }), 'already_stopped');
  const alerts = sent.filter((n) => n.reason === 'buyback_refund');
  assert.equal(alerts.length, 2, 'one alert per refunded payment');
  assert.match(alerts[0].details, /^paid 2, refunded 1, voided 0\. STILL NOT REFUNDED: £900 paid \d{4}-\d\d-\d\d \(in_[^)]+\)\. Refund it in full too\.$/);
  assert.equal(alerts[0].paid_instalments, '2');
  assert.equal(alerts[1].details, 'paid 2, refunded 2, voided 0. Every paid instalment is refunded.');
  assert.equal(Object.values(fake.db.invoices).filter((i) => i.subscription === sid).length, 2, 'never a third invoice');
});

test('BUYBACK only one of two paid payments refunded: the plan stops and the alert flags the one still to refund', async () => {
  const { fake, stripe, c, sent, notifier, ch1, ch2 } = await twoPaid('onlyone@example.com');
  sent.length = 0;
  fake.refund(ch2); // ops refunded payment 2 only
  assert.equal(await ttc.onChargeRefunded(stripe, { id: ch2 }, c, null, { notifier }), 'instalments_stopped');
  const a = sent.find((n) => n.reason === 'buyback_refund');
  assert.match(a.details, /paid 2, refunded 1, voided 0\. STILL NOT REFUNDED: /);
  const inv1 = fake.db.charges[ch1].invoice;
  assert.ok(a.details.includes(inv1), 'names the unrefunded invoice');
});

test('BUYBACK an open failed invoice is voided, so its old pay link cannot take money', async () => {
  const { fake, stripe, c, sent, notifier, sid, ch1, ch2 } = await twoPaid('pastdue-bb@example.com');
  const open = fake.failInvoice(sid); // payment 3 failed and is still retrying
  fake.db.invoices[open.id].status = 'open';
  const unc = fake.failInvoice(sid);
  fake.db.invoices[unc.id].status = 'uncollectible';
  sent.length = 0;
  fake.refund(ch1); fake.refund(ch2);
  await ttc.onChargeRefunded(stripe, { id: ch1 }, c, null, { notifier });
  assert.deepEqual([fake.db.invoices[open.id].status, fake.db.invoices[unc.id].status], ['void', 'void']);
  assert.match(sent.find((n) => n.reason === 'buyback_refund').details, /^paid 2, refunded 2, voided 2\. Every paid instalment is refunded\.$/);
  const lines = [];
  const { fake: f2, stripe: s2, c: c2, sid: sid2, ch1: d1 } = await twoPaid('dry-bb@example.com');
  const open2 = f2.failInvoice(sid2); f2.db.invoices[open2.id].status = 'open';
  f2.refund(d1);
  const n = f2.calls.length;
  await ttc.onChargeRefunded(s2, { id: d1 }, c2, null, { notifier: () => true, dryRun: true, log: (l) => lines.push(l) });
  assert.deepEqual(f2.calls.slice(n).filter((x) => x.method !== 'GET'), [], 'dry run: nothing voided or stopped');
  assert.ok(lines.some((l) => l.includes(`WOULD POST /v1/invoices/${open2.id}/void`)));
});

test('BUYBACK partial refund: plan NOT stopped and the alert says so plainly', async () => {
  const { fake, stripe, c, sent, notifier, sid, ch1 } = await twoPaid('partial-bb@example.com');
  sent.length = 0;
  fake.refund(ch1, 10000);
  assert.equal(await ttc.onChargeRefunded(stripe, { id: ch1 }, c, null, { notifier }), 'partial_refund_alerted');
  assert.equal(fake.db.subscriptions[sid].status, 'active');
  const a = sent.find((n) => n.reason === 'partial_refund_no_change');
  assert.ok(a.details.startsWith('partial refund: plan NOT stopped, remaining payments may still run'));
  sent.length = 0;
  assert.equal(await ttc.onChargeRefunded(stripe, { id: ch1 }, c, null, { notifier }), 'partial_refund_alerted', 'retry');
  assert.deepEqual(sent, [], 'a retried partial-refund event sends nothing more');
  fake.refund(ch1, 20000); // a second, bigger partial refund is a new event
  await ttc.onChargeRefunded(stripe, { id: ch1 }, c, null, { notifier });
  assert.equal(sent.length, 1);
  fake.endSubscription(sid);
  fake.refund(ch1, 30000);
  sent.length = 0;
  assert.equal(await ttc.onChargeRefunded(stripe, { id: ch1 }, c, null, { notifier }), 'partial_refund_ended_plan');
  assert.deepEqual(sent, [], 'no "plan NOT stopped" warning on a plan that has ended');
});

test('BUYBACK webhook retries: the same refund delivered again sends nothing more and writes nothing more; a failed alert is retried', async () => {
  const { fake, stripe, c, sent, notifier, sid, ch1 } = await twoPaid('retry-bb@example.com');
  fake.refund(ch1);
  await assert.rejects(ttc.onChargeRefunded(stripe, { id: ch1 }, c, null, { notifier: () => { throw new Error('email tool down'); } }));
  assert.equal(fake.db.subscriptions[sid].status, 'canceled', 'the plan is stopped even though the alert failed');
  sent.length = 0;
  assert.equal(await ttc.onChargeRefunded(stripe, { id: ch1 }, c, null, { notifier }), 'already_stopped');
  assert.equal(sent.filter((n) => n.reason === 'buyback_refund').length, 1, 'the retry sends the missed alert once');
  const n = fake.calls.length;
  for (let i = 0; i < 3; i += 1) assert.equal(await ttc.onChargeRefunded(stripe, { id: ch1 }, c, null, { notifier }), 'already_stopped');
  assert.equal(sent.filter((x) => x.reason === 'buyback_refund').length, 1, 'redeliveries: no second alert');
  assert.deepEqual(fake.calls.slice(n).filter((x) => x.method !== 'GET'), [], 'redeliveries: no writes');
  assert.equal(await ttc.onInstalmentsEnded(stripe, { id: sid }, c, { notifier }), 'stopped_by_us', 'no "stopped early" alert either');
});

test('BUYBACK a plan that ended another way (held duplicate) is left alone when its payment is refunded: no buy-back alert', async () => {
  const { fake, stripe, c, buy, purchase, sent, notifier, fulfil } = await world();
  await purchase('twice-bb@example.com', undefined, { plan: 'monthly' });
  const dup = await buy('twice-bb@example.com', { plan: 'monthly' });
  fake.complete(dup.sessionId);
  assert.equal((await fulfil(dup.sessionId)).outcome, 'duplicate_held');
  const sid = fake.db.sessions[dup.sessionId].subscription;
  assert.equal(fake.db.subscriptions[sid].metadata.ttc_stopped, 'duplicate_booking');
  const ch = Object.values(fake.db.charges).find((x) => x.invoice && fake.db.invoices[x.invoice].subscription === sid);
  fake.refund(ch.id); // ops refunds the held duplicate, as the runbook says
  sent.length = 0;
  const n = fake.calls.length;
  assert.equal(await ttc.onChargeRefunded(stripe, { id: ch.id }, c, null, { notifier }), 'already_stopped');
  assert.deepEqual(sent, [], 'no buy-back alert for a held duplicate');
  assert.deepEqual(fake.calls.slice(n).filter((x) => x.method !== 'GET'), []);
});

test('BUYBACK-R2 voidOpenInvoices and buybackTally refuse anything but a subscription id, before any Stripe call', async () => {
  const calls = [];
  const spy = { listAll: async (...a) => { calls.push(a); return []; }, post: async (...a) => { calls.push(a); }, get: async (...a) => { calls.push(a); }, getOrNull: async () => null };
  for (const bad of [undefined, null, '', 'cus_123', 'in_123', 'sub_', 'sub_x&status=open', 'sub_x/../in_1', 42]) {
    await assert.rejects(ttc.voidOpenInvoices(spy, bad), /not a subscription id/, String(bad));
    await assert.rejects(ttc.buybackTally(spy, bad), /not a subscription id/, String(bad));
  }
  assert.deepEqual(calls, [], 'no list and no void was ever sent');
});

test('BUYBACK-R2 an invoice that is not this plan\'s (or no longer open) is never voided, even if a list returns it', async () => {
  const voids = [];
  const listed = { open: [{ id: 'in_other', subscription: 'sub_OTHER', status: 'open' }, { id: 'in_paid', subscription: 'sub_MINE', status: 'paid' }, { id: 'in_mine', subscription: { id: 'sub_MINE' }, status: 'open' }], uncollectible: [], draft: [{ id: 'in_draft_other', subscription: 'sub_OTHER', status: 'draft', auto_advance: true }] };
  const stub = { listAll: async (p, q) => listed[q.status] || [], post: async (p, b) => { voids.push([p, b]); return {}; }, get: async () => ({}) };
  const r = await ttc.voidOpenInvoices(stub, 'sub_MINE');
  assert.deepEqual(voids.map((v) => v[0]), ['/invoices/in_mine/void']);
  assert.deepEqual(r, { voided: 1, paused: 0 });
});

test('BUYBACK-R2 a CostTracker (non-TTC) refund does nothing; another customer\'s open invoice is untouched by a TTC buy-back', async () => {
  const { fake, stripe, c, sent, notifier, buy, fulfil } = await world();
  const otherCus = await stripe.post('/customers', { email: 'ctp@example.com', metadata: { app: 'costtracker' } });
  const fullPrice = await ttc.priceByLookup(stripe, c.fullLookupKey);
  const otherSub = await stripe.post('/subscriptions', { customer: otherCus.id, items: [{ price: fullPrice.id }] });
  const paidOther = fake.payInvoice(otherSub.id, 24700);
  const openOther = fake.failInvoice(otherSub.id, 24700);
  fake.db.invoices[openOther.id].status = 'open';
  sent.length = 0;
  let n = fake.calls.length;
  fake.refund(paidOther.charge);
  assert.equal(await ttc.onChargeRefunded(stripe, { id: paidOther.charge }, c, null, { notifier }), 'ignored');
  fake.db.charges[paidOther.charge].refunded = false; fake.db.charges[paidOther.charge].amount_refunded = 1000;
  assert.equal(await ttc.onChargeRefunded(stripe, { id: paidOther.charge }, c, null, { notifier }), 'ignored', 'partial too');
  assert.deepEqual(fake.calls.slice(n).filter((x) => x.method !== 'GET'), []);
  assert.deepEqual(sent, []);
  // Now a TTC buy-back on the same account.
  const r = await buy('ttc-bb-iso@example.com', { plan: 'monthly' });
  fake.complete(r.sessionId);
  await fulfil(r.sessionId);
  const sid = fake.db.sessions[r.sessionId].subscription;
  const ch = Object.values(fake.db.charges).find((x) => x.invoice && fake.db.invoices[x.invoice].subscription === sid);
  fake.refund(ch.id);
  await ttc.onChargeRefunded(stripe, { id: ch.id }, c, null, { notifier });
  assert.equal(fake.db.invoices[openOther.id].status, 'open', 'CostTracker invoice untouched');
  assert.notEqual(fake.db.subscriptions[otherSub.id].status, 'canceled', 'CostTracker plan untouched');
  assert.equal(fake.db.subscriptions[otherSub.id].metadata.ttc_stopped, undefined);
});

test('BUYBACK-R2 a void racing a payment: still-open means retry (webhook 500); paid or void since is fine and later flagged; no idempotency key on /void', async () => {
  const { fake, stripe, c, sent, notifier, sid, ch1, ch2 } = await twoPaid('race-bb@example.com');
  const open = fake.failInvoice(sid); fake.db.invoices[open.id].status = 'open';
  const busy = { ...stripe, post: async (p, b, k) => (p === `/invoices/${open.id}/void` ? Promise.reject(new ttc.StripeError(400, { error: { message: 'payment in progress' } })) : stripe.post(p, b, k)) };
  fake.refund(ch1);
  await assert.rejects(ttc.onChargeRefunded(busy, { id: ch1 }, c, null, { notifier }), /payment in progress/, 'still open: the webhook fails so Stripe retries');
  assert.equal(fake.db.subscriptions[sid].status, 'canceled', 'the plan is stopped anyway');
  // The payment wins the race: on the retry the 400 is re-checked and the invoice is paid.
  const LATE = Date.UTC(2027, 1, 3, 12) / 1000; // paid on 3 Feb, long after the invoice was created
  const won = { ...stripe, post: async (p, b, k) => { if (p === `/invoices/${open.id}/void`) { const iv = fake.db.invoices[open.id]; Object.assign(iv, { status: 'paid', amount_paid: iv.amount_due, next_payment_attempt: null, charge: ch2, status_transitions: { paid_at: LATE } }); throw new ttc.StripeError(400, { error: { message: 'invoice is paid' } }); } return stripe.post(p, b, k); } };
  assert.deepEqual(await ttc.voidOpenInvoices(won, sid), { voided: 0, paused: 0 }, 'a payment that won the race is not counted as voided');
  sent.length = 0;
  assert.equal(await ttc.onChargeRefunded(won, { id: ch1 }, c, null, { notifier }), 'already_stopped');
  const a = sent.find((n) => n.reason === 'buyback_refund');
  assert.match(a.details, /^paid 3, refunded 1, voided 0\. STILL NOT REFUNDED: /, 'the late payment is flagged for refund');
  assert.ok(a.details.includes('paid 2027-02-03'), 'shows the day it was actually paid');
  // And the plain path voids without an idempotency key (a cached 400 would block retries for 24 hours).
  const w2 = await twoPaid('nokey-bb@example.com');
  const o2 = w2.fake.failInvoice(w2.sid); w2.fake.db.invoices[o2.id].status = 'open';
  w2.fake.refund(w2.ch1);
  await ttc.onChargeRefunded(w2.stripe, { id: w2.ch1 }, w2.c, null, { notifier: w2.notifier });
  const voidCall = w2.fake.calls.find((x) => x.path === `/invoices/${o2.id}/void`);
  assert.ok(voidCall && !voidCall.idempotencyKey);
  assert.equal(w2.fake.db.invoices[o2.id].status, 'void');
});

test('BUYBACK-R2 concurrent refunds of payments 1 and 2: one alert each, both stamped, and redeliveries send nothing', async () => {
  const { fake, stripe, c, sent, notifier, sid, ch1, ch2 } = await twoPaid('concurrent-bb@example.com');
  fake.refund(ch1); fake.refund(ch2);
  sent.length = 0;
  const outcomes = await Promise.all([ttc.onChargeRefunded(stripe, { id: ch1 }, c, null, { notifier }), ttc.onChargeRefunded(stripe, { id: ch2 }, c, null, { notifier })]);
  assert.ok(outcomes.includes('instalments_stopped'));
  const meta = fake.db.subscriptions[sid].metadata;
  const keys = Object.keys(meta).filter((k) => k.startsWith('ttc_bb_'));
  assert.equal(keys.length, 2, 'two independent stamps, none overwritten');
  assert.ok(keys.every((k) => k.length <= 40));
  await Promise.all([ttc.onChargeRefunded(stripe, { id: ch1 }, c, null, { notifier }), ttc.onChargeRefunded(stripe, { id: ch2 }, c, null, { notifier }), ttc.onChargeRefunded(stripe, { id: ch1 }, c, null, { notifier })]);
  assert.equal(sent.filter((n) => n.reason === 'buyback_refund').length, 2, 'exactly one alert per refunded payment');
});

test('BUYBACK-R2 drafts in the finalisation hour: auto-charge switched off and reported', async () => {
  const { fake, stripe, c, sent, notifier, sid, ch1 } = await twoPaid('draft-bb@example.com');
  const d = fake.failInvoice(sid); Object.assign(fake.db.invoices[d.id], { status: 'draft', auto_advance: true, next_payment_attempt: null });
  fake.refund(ch1);
  sent.length = 0;
  await ttc.onChargeRefunded(stripe, { id: ch1 }, c, null, { notifier });
  assert.equal(fake.db.invoices[d.id].auto_advance, false);
  assert.match(sent.find((n) => n.reason === 'buyback_refund').details, new RegExp(`INVOICE STILL OPEN OR DRAFT: £900 \\(${d.id}, draft\\)`));
});

test('BUYBACK-R2 a plan cancelled by hand before the refund still gets its open invoice voided and the tally; a completed plan with nothing open stays quiet', async () => {
  const { fake, stripe, c, sent, notifier, sid, ch1, ch2 } = await twoPaid('manual-bb@example.com');
  const open = fake.failInvoice(sid); fake.db.invoices[open.id].status = 'open';
  fake.endSubscription(sid); // ops cancelled in the Dashboard first (or during webhook downtime)
  fake.refund(ch1);
  sent.length = 0;
  assert.equal(await ttc.onChargeRefunded(stripe, { id: ch1 }, c, null, { notifier }), 'already_stopped');
  assert.equal(fake.db.invoices[open.id].status, 'void');
  assert.match(sent.find((n) => n.reason === 'buyback_refund').details, /^paid 2, refunded 1, voided 1\. STILL NOT REFUNDED: /);
  // A completed 3-payment plan, later given a goodwill refund: quiet.
  const w = await twoPaid('done-bb@example.com');
  const inv3 = w.fake.payInvoice(w.sid, 90000);
  w.fake.endSubscription(w.sid);
  w.fake.refund(inv3.charge);
  w.sent.length = 0;
  assert.equal(await ttc.onChargeRefunded(w.stripe, { id: inv3.charge }, w.c, null, { notifier: w.notifier }), 'already_stopped');
  assert.deepEqual(w.sent, []);
});

test('BUYBACK-R2 terms version has an upper bound (a typo like 2076 is ignored)', () => {
  assert.equal(ttc.config({ TTC_TERMS_VERSION: '2027-12-31' }).termsVersion, '2027-12-31');
  for (const bad of ['2028-01-01', '2076-12-19']) assert.equal(ttc.config({ TTC_TERMS_VERSION: bad }).termsVersion, '2026-12-17', bad);
});

// ---------- BUYBACK-R3: draft race, manual-cancel race, stop fallback ----------

test('BUYBACK-R3 a draft that finalises to open during the draft pass is voided in the same call; a 400 on a still-draft invoice fails for a retry', async () => {
  const { fake, stripe, sid } = await twoPaid('draftflip-bb@example.com');
  const d = fake.failInvoice(sid);
  Object.assign(fake.db.invoices[d.id], { status: 'draft', auto_advance: true, next_payment_attempt: null });
  // Stripe finalises it just as we switch automatic charging off (the update still succeeds on an open invoice).
  const flipping = { ...stripe, post: async (p, b, k) => { if (p === `/invoices/${d.id}` && b.auto_advance === false) fake.db.invoices[d.id].status = 'open'; return stripe.post(p, b, k); } };
  const r = await ttc.voidOpenInvoices(flipping, sid);
  assert.equal(fake.db.invoices[d.id].status, 'void', 'voided in the same call');
  assert.equal(r.voided, 1);
  // A 400 because it finalised first: re-read, carry on, and void it.
  const d2 = fake.failInvoice(sid);
  Object.assign(fake.db.invoices[d2.id], { status: 'draft', auto_advance: true, next_payment_attempt: null });
  const raced = { ...stripe, post: async (p, b, k) => { if (p === `/invoices/${d2.id}` && b.auto_advance === false) { fake.db.invoices[d2.id].status = 'open'; throw new ttc.StripeError(400, { error: { message: 'invoice is no longer a draft' } }); } return stripe.post(p, b, k); } };
  await ttc.voidOpenInvoices(raced, sid);
  assert.equal(fake.db.invoices[d2.id].status, 'void');
  // A 400 while it is still a draft: fail so the webhook is retried.
  const d3 = fake.failInvoice(sid);
  Object.assign(fake.db.invoices[d3.id], { status: 'draft', auto_advance: true, next_payment_attempt: null });
  const stuck = { ...stripe, post: async (p, b, k) => (p === `/invoices/${d3.id}` ? Promise.reject(new ttc.StripeError(400, { error: { message: 'try later' } })) : stripe.post(p, b, k)) };
  await assert.rejects(ttc.voidOpenInvoices(stuck, sid), /try later/);
});

test('BUYBACK-R3 manual cancel, 2 paid, 1 open, the payment wins the race before the retry: the retry still alerts and flags the new payment', async () => {
  const { fake, stripe, c, sent, notifier, sid, ch1 } = await twoPaid('manualrace-bb@example.com');
  const open = fake.failInvoice(sid); fake.db.invoices[open.id].status = 'open';
  fake.endSubscription(sid); // cancelled in the Dashboard first
  fake.refund(ch1);
  const busy = { ...stripe, post: async (p, b, k) => (p === `/invoices/${open.id}/void` ? Promise.reject(new ttc.StripeError(400, { error: { message: 'payment in progress' } })) : stripe.post(p, b, k)) };
  await assert.rejects(ttc.onChargeRefunded(busy, { id: ch1 }, c, null, { notifier }), /payment in progress/);
  assert.equal(fake.db.subscriptions[sid].metadata.ttc_stopped, 'refund', 'recorded as a buy-back before voiding');
  // The buyer's payment goes through before Stripe retries the webhook: 3 paid, nothing open.
  const ch3 = { id: 'ch_late_payment3', object: 'charge', amount: 90000, payment_intent: null, invoice: open.id, refunded: false, amount_refunded: 0, customer: fake.db.invoices[open.id].customer };
  fake.db.charges[ch3.id] = ch3;
  Object.assign(fake.db.invoices[open.id], { status: 'paid', amount_paid: 90000, charge: ch3.id, next_payment_attempt: null });
  sent.length = 0;
  assert.equal(await ttc.onChargeRefunded(stripe, { id: ch1 }, c, null, { notifier }), 'already_stopped');
  const a = sent.find((n) => n.reason === 'buyback_refund');
  assert.ok(a, 'the alert still fires');
  assert.match(a.details, /^paid 3, refunded 1, voided 0\. STILL NOT REFUNDED: /);
  assert.ok(a.details.includes(open.id), 'names the payment that won the race');
  // A dry run on a manually cancelled plan records nothing.
  const w = await twoPaid('manualdry-bb@example.com');
  w.fake.endSubscription(w.sid);
  w.fake.refund(w.ch1);
  const n = w.fake.calls.length;
  await ttc.onChargeRefunded(w.stripe, { id: w.ch1 }, w.c, null, { notifier: () => true, dryRun: true, log: () => {} });
  assert.deepEqual(w.fake.calls.slice(n).filter((x) => x.method !== 'GET'), []);
});

test('BUYBACK-R3 stopInstalments: if the schedule cancel is refused (released meanwhile) the subscription is deleted; still active afterwards fails', async () => {
  const { fake, stripe, sid } = await twoPaid('stopfallback-bb@example.com');
  const schedId = fake.db.subscriptions[sid].schedule;
  const refused = { ...stripe, post: async (p, b, k) => (p === `/subscription_schedules/${schedId}/cancel` ? Promise.reject(new ttc.StripeError(400, { error: { message: 'schedule released' } })) : stripe.post(p, b, k)) };
  assert.equal(await ttc.stopInstalments(refused, sid, schedId, 'refund'), 'stopped');
  assert.equal(fake.db.subscriptions[sid].status, 'canceled', 'deleted directly instead');
  const w = await twoPaid('stopfail-bb@example.com');
  const sched2 = w.fake.db.subscriptions[w.sid].schedule;
  const both = { ...w.stripe, post: async (p, b, k) => (p === `/subscription_schedules/${sched2}/cancel` ? Promise.reject(new ttc.StripeError(400, { error: { message: 'schedule released' } })) : w.stripe.post(p, b, k)), del: async () => { throw new ttc.StripeError(400, { error: { message: 'cannot delete' } }); } };
  await assert.rejects(ttc.stopInstalments(both, w.sid, sched2, 'refund'), /schedule released/, 'still active: the webhook fails so Stripe retries');
  assert.notEqual(w.fake.db.subscriptions[w.sid].status, 'canceled');
});

// ---------- BUYBACK-R4: stopInstalments fails closed ----------

test('BUYBACK-R4 stopInstalments: if the stop reason cannot be recorded (400) it fails before cancelling, so the webhook retries', async () => {
  const { fake, stripe, sid } = await twoPaid('stopmeta-bb@example.com');
  const schedId = fake.db.subscriptions[sid].schedule;
  const calls = [];
  const blocked = { ...stripe, post: async (p, b, k) => { calls.push(p); if (p === `/subscriptions/${sid}` && b.metadata && b.metadata.ttc_stopped) throw new ttc.StripeError(400, { error: { message: 'metadata refused' } }); return stripe.post(p, b, k); } };
  await assert.rejects(ttc.stopInstalments(blocked, sid, schedId, 'refund'), /metadata refused/);
  assert.ok(!calls.some((p) => p.includes('/cancel')), 'nothing cancelled without the reason recorded');
  assert.notEqual(fake.db.subscriptions[sid].status, 'canceled');
  const gone = { ...stripe, post: async (p, b, k) => { if (p === '/subscriptions/sub_missing') throw new ttc.StripeError(404, { error: { message: 'No such subscription' } }); return stripe.post(p, b, k); }, del: async () => { throw new ttc.StripeError(404, { error: { message: 'No such subscription' } }); } };
  assert.equal(await ttc.stopInstalments(gone, 'sub_missing', null, 'refund'), 'stopped', 'a subscription that no longer exists has nothing left to charge');
});

test('BUYBACK-R4 stopInstalments: a 404 on the schedule cancel re-reads the subscription; still active is deleted; still active after that fails', async () => {
  const notFound = () => Promise.reject(new ttc.StripeError(404, { error: { message: 'No such subscription_schedule' } }));
  const w = await twoPaid('sched404-bb@example.com');
  const s1 = w.fake.db.subscriptions[w.sid].schedule;
  const c1 = { ...w.stripe, post: async (p, b, k) => (p === `/subscription_schedules/${s1}/cancel` ? notFound() : w.stripe.post(p, b, k)) };
  assert.equal(await ttc.stopInstalments(c1, w.sid, s1, 'refund'), 'stopped');
  assert.equal(w.fake.db.subscriptions[w.sid].status, 'canceled', 'cancelled directly');
  const w2 = await twoPaid('sched404done-bb@example.com');
  const s2 = w2.fake.db.subscriptions[w2.sid].schedule;
  w2.fake.endSubscription(w2.sid);
  let deleted = false;
  const c2 = { ...w2.stripe, post: async (p, b, k) => (p === `/subscription_schedules/${s2}/cancel` ? notFound() : w2.stripe.post(p, b, k)), del: async (p) => { deleted = true; return w2.stripe.del(p); } };
  assert.equal(await ttc.stopInstalments(c2, w2.sid, s2, 'refund'), 'stopped');
  assert.equal(deleted, false, 'already cancelled: nothing more to do');
  const w3 = await twoPaid('sched404fail-bb@example.com');
  const s3 = w3.fake.db.subscriptions[w3.sid].schedule;
  const c3 = { ...w3.stripe, post: async (p, b, k) => (p === `/subscription_schedules/${s3}/cancel` ? notFound() : w3.stripe.post(p, b, k)), del: async () => { throw new ttc.StripeError(400, { error: { message: 'cannot delete' } }); } };
  await assert.rejects(ttc.stopInstalments(c3, w3.sid, s3, 'refund'), /No such subscription_schedule/, 'never "stopped" while it can still charge');
});
