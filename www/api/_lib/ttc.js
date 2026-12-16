'use strict';
// Trade to Company (TTC) payments: shared logic for the website checkout
// function, the Stripe webhook, the cancel link and the setup / ops scripts.
// Dependency free (fetch + crypto) to match develop-coaching-website/www/api.
//
// The Stripe account is shared with every DC product, so TTC only ever reads or
// writes Stripe customers it created itself (metadata app=ttc + cohort).

const crypto = require('crypto');

const API = 'https://api.stripe.com/v1';
const STRIPE_VERSION = '2024-06-20'; // pinned so request shapes never drift
// Customer portal configuration calls only: trial_update_behavior (keep the free weeks when a buyer
// switches to annual) exists from 2025-09-30.clover. That version also removes schedule `iterations`
// and changes promotion-code and billing-mode shapes, so everything else stays on STRIPE_VERSION.
const PORTAL_API_VERSION = '2025-09-30.clover';

// ---------- configuration ----------

const DEFAULTS = {
  offer: '2027_01', // names the Stripe product, prices and coupon (one per cohort)
  cohort: '2027-01', // tags customers and checkouts; place counting uses it
  cap: 25,
  openAt: Math.floor(Date.UTC(2026, 11, 1) / 1000), // set TTC_OPEN_AT to the real launch time
  // Week 13 = Wednesday 7 April 2027, 09:00 UK time (BST). Included access runs to Tue 6 Apr.
  ctpTrialEnd: 1807084800,
  // Reminder: Wednesday 31 March 2027, 09:00 UK, exactly 7 days before the first £247 charge.
  reminderAt: 1806480000,
  manageGraceDays: 7, // emailed cancel / manage links stop working 7 days after the first charge date
  holdMinutes: 31, // Stripe's minimum is 30; expires_at is stamped just before the create call, so 1 minute of margin
  reuseHoldSeconds: 15 * 60, // a retry from the same browser (hold token) reuses its checkout if 15+ minutes are left
  maxHoldsPerIp: 2, // open checkouts one connection may hold for other email addresses
  sellerName: 'Develop Coaching Pty Ltd',
  termsVersion: 'draft-2026-12-17',
  fullPence: 249500,
  // Instalments ON (Greg, 17 Dec): 3 monthly payments of £900 (£2,700), on the join date then one and
  // two months later, then stop. TTC_INSTALMENTS=off switches the option off.
  instalmentsEnabled: true,
  instalmentCount: 3,
  instalmentTotalPence: 270000,
  ctpPriceLookupKey: 'ctp_uk_monthly_247_test', // test stand-in; live uses TTC_CTP_PRICE_ID
  ctpAnnualLookupKey: 'ctp_uk_annual_2470_test', // test stand-in; live uses TTC_CTP_ANNUAL_PRICE_ID
  workshopPriceLookupKey: 'ttc_live_workshop_45_test', // test stand-in; live uses TTC_WORKSHOP_PRICE_ID
  waitlistEmail: 'hello@develop-coaching.com',
  siteOrigin: 'https://develop-coaching.com',
  productionHosts: ['develop-coaching.com', 'www.develop-coaching.com'],
  // Strategy drafts (17 Dec, ttc-launch-readiness/outputs/terms/checkout-wording.html). NOT yet approved by Greg.
  week13Text: 'Your card will be saved in Stripe. CostTracker Pro and Architect Attractor Lite are included for 12 weeks, then continue automatically at £247 a month from Wednesday 7 April 2027 unless you cancel first via your reminder link or by emailing hello@develop-coaching.com.',
  consentText: 'I agree to the Trade to Company [terms]({TERMS_URL}). The seller is Develop Coaching Pty Ltd.',
  // The join-page tick: payment authorisation only, one wording per plan, exactly as buyers see it.
  // Source: Strategy's checkout-wording.html Version A and B, trimmed per Strategy option (b) on 17 Dec
  // (the terms are agreed in Stripe's own terms box). The text, its id and a hash are stored with the order.
  consentByPlan: {
    full: { id: 'A2-full-auth-2026-12-17', text: 'I authorise Develop Coaching Pty Ltd to save my card in Stripe and charge £247 a month for CostTracker Pro and Architect Attractor Lite from Wednesday 7 April 2027 unless I cancel first.' },
    monthly: { id: 'B2-monthly-auth-2026-12-17', text: 'I authorise Develop Coaching Pty Ltd to save my card in Stripe to take my 3 monthly course payments of £900 (£2,700 total, or £855 first payment with the £45 credit) and then £247 a month for CostTracker Pro and Architect Attractor Lite from Wednesday 7 April 2027 unless I cancel the software first.' },
  },
  termsUrl: 'https://develop-coaching.com/trade-to-company-terms/', // the terms page (PR #246); trailing slash matches the site
  consent: true, // needs a Terms of Service URL in Stripe Dashboard > Settings > Public details
};

function config(env = process.env) {
  const num = (v, d) => (v && /^\d+$/.test(v) ? Number(v) : d);
  const list = (v) => String(v || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const offer = env.TTC_OFFER || DEFAULTS.offer;
  if (!/^[a-z0-9_]{1,40}$/.test(offer)) throw new Error('TTC_OFFER must be lowercase letters, digits, underscore');
  const c = {
    ...DEFAULTS,
    offer,
    productId: `ttc_${offer}`,
    fullLookupKey: `ttc_${offer}_full`,
    couponId: `ttc_${offer}_workshop45`,
    cohort: env.TTC_COHORT || DEFAULTS.cohort,
    cap: num(env.TTC_CAP, DEFAULTS.cap),
    openAt: num(env.TTC_OPEN_AT, DEFAULTS.openAt),
    ctpTrialEnd: num(env.TTC_CTP_TRIAL_END, DEFAULTS.ctpTrialEnd),
    reminderAt: num(env.TTC_REMINDER_AT, DEFAULTS.reminderAt),
    ctpPriceId: env.TTC_CTP_PRICE_ID || null,
    ctpAnnualPriceId: env.TTC_CTP_ANNUAL_PRICE_ID || null,
    workshopPriceId: env.TTC_WORKSHOP_PRICE_ID || null,
    week13Text: env.TTC_WEEK13_TEXT || DEFAULTS.week13Text,
    termsUrl: env.TTC_TERMS_URL || DEFAULTS.termsUrl,
    consent: env.TTC_CONSENT ? env.TTC_CONSENT !== 'off' : DEFAULTS.consent,
    instalmentsEnabled: env.TTC_INSTALMENTS !== 'off',
    instalmentCount: num(env.TTC_INSTALMENT_COUNT, DEFAULTS.instalmentCount),
    instalmentTotalPence: num(env.TTC_INSTALMENT_TOTAL_PENCE, DEFAULTS.instalmentTotalPence),
    manageSecret: env.TTC_MANAGE_LINK_SECRET || null,
    notifyUrl: env.TTC_NOTIFY_WEBHOOK_URL || null,
    notifySecret: env.TTC_NOTIFY_SECRET || null,
    turnstileSecret: env.TTC_TURNSTILE_SECRET || null,
    turnstileSiteKey: env.TTC_TURNSTILE_SITE_KEY || null,
    siteOrigin: String(env.TTC_SITE_ORIGIN || DEFAULTS.siteOrigin).replace(/\/+$/, ''),
    allowedHosts: [...DEFAULTS.productionHosts, ...list(env.TTC_ALLOWED_HOSTS)],
    liveMode: env.TTC_LIVE_MODE === 'on',
  };
  if (c.instalmentCount < 1 || c.instalmentCount > 12) throw new Error('TTC_INSTALMENT_COUNT must be 1 to 12');
  return c;
}

/** Test keys always; live keys only with TTC_LIVE_MODE=on (an explicit go-live switch). */
function keyAllowed(key, c) {
  if (/^(sk|rk)_test_/.test(key || '')) return true;
  return Boolean(c.liveMode && /^(sk|rk)_live_/.test(key || ''));
}

const MESSAGES = {
  full: (c) => `All ${c.cap} places on Trade to Company are now taken. Email ${c.waitlistEmail} and we will add you to the waiting list.`,
  held: () => 'The last places are being held by people at checkout right now. Please try again in 30 minutes.',
  busy: () => 'Too many bookings are in progress from your connection. Please finish one, or try again in 30 minutes.',
  // Only ever shown to the browser holding the signed hold token for that checkout (never by email alone).
  paid: (c) => `Your payment has gone through. Check your inbox for your confirmation, or email ${c.waitlistEmail}.`,
  unavailable: (c) => `Booking is temporarily unavailable. Please try again shortly or email ${c.waitlistEmail}.`,
};

// ---------- small helpers ----------

/** Constant-time compare that never throws (any type, any length, any characters). */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const A = Buffer.from(a, 'utf8');
  const B = Buffer.from(b, 'utf8');
  if (A.length !== B.length) return false;
  return crypto.timingSafeEqual(A, B);
}

const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('base64url');
const normEmail = (e) => String(e || '').trim().toLowerCase();
const validEmail = (e) => typeof e === 'string' && e.length <= 254 && /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i.test(e);

/** ISO time in UK local time with its offset, e.g. 2027-04-07T09:00:00+01:00. */
function ukIso(ts) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  }).formatToParts(new Date(ts * 1000)).map((p) => [p.type, p.value]));
  const offset = parts.timeZoneName.replace('GMT', '') || '+00:00';
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
}

/** Split a total into n whole-pence payments: earlier payments carry the odd pence. */
function splitPence(total, n) {
  if (!Number.isInteger(n) || n < 1) throw new Error('instalment count must be at least 1');
  const base = Math.floor(total / n);
  const extra = total - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < extra ? 1 : 0));
}
const instalmentLookupKey = (c, amount) => `ttc_${c.offer}_instalment_${amount}`;

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven'];
const pounds = (pence) => `£${(pence / 100).toLocaleString('en-GB', { minimumFractionDigits: pence % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;

/** The extra line above Pay on the instalment checkout (Strategy wording). */
function instalmentLine(amounts) {
  const n = amounts.length;
  const total = amounts.reduce((a, b) => a + b, 0);
  const rest = amounts.slice(1);
  const restText = rest.every((x) => x === amounts[0]) ? `${NUMBER_WORDS[rest.length] || rest.length} monthly payments of ${pounds(amounts[0])}` : `then ${rest.map(pounds).join(', ')}`;
  return `${n}-payment plan: ${n} monthly payments of ${pounds(amounts[0])} (${pounds(total)} total; or ${pounds(amounts[0] - 4500)} today with your £45 workshop credit, then ${restText.replace(/^then /, '')}), charged automatically to your saved card.`;
}

/** What the buyer ticked for this plan: full text, version id and a short SHA-256 (Stripe metadata values max 500 chars). */
function consentMetadata(c, plan) {
  const consent = c.consentByPlan[plan];
  if (!consent || consent.text.length > 500) throw new Error(`consent wording missing or too long for plan ${plan}`);
  return { ttc_consent_id: consent.id, ttc_consent_sha256: crypto.createHash('sha256').update(consent.text, 'utf8').digest('hex').slice(0, 32), ttc_consent_text: consent.text };
}

function cleanAttribution(a) {
  const out = {};
  const ok = (v) => (typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{0,49}$/.test(v) ? v : '');
  for (const f of ['source', 'medium', 'campaign', 'content', 'term']) {
    const v = ok(a && typeof a === 'object' ? a[f] : '');
    if (v) out[`utm_${f}`] = v;
  }
  return out;
}

// ---------- Stripe REST client ----------

function form(params, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((item, i) => (typeof item === 'object' ? form(item, `${key}[${i}]`, out) : out.append(`${key}[${i}]`, String(item))));
    else if (typeof v === 'object') form(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

class StripeError extends Error {
  constructor(status, body) {
    const e = (body && body.error) || {};
    super(`Stripe ${status}: ${e.message || 'error'}`);
    this.status = status;
    this.code = e.code;
    this.type = e.type;
  }
}

/**
 * opts.key       secret key (never logged)
 * opts.dryRun    writes are logged as WOULD and return synthetic objects
 * opts.readOnly  any non-GET throws (used for every live-key lookup)
 * opts.fetch     injectable for tests; opts.timeoutMs per request (default 15s)
 */
function makeStripe(opts = {}) {
  const fetchImpl = opts.fetch || globalThis.fetch;
  const log = opts.log || (() => {});
  const timeoutMs = opts.timeoutMs || 15000;
  let seq = 0;
  async function call(method, path, params, idempotencyKey, version) {
    if (method !== 'GET' && opts.readOnly) throw new Error(`read-only client refused ${method} ${path}`);
    if (method !== 'GET' && opts.dryRun) {
      log(`WOULD ${method} /v1${path} ${JSON.stringify(params || {})}`);
      seq += 1;
      return { id: (params && params.id) || `dry_${seq}`, dry_run: true, ...(params || {}) };
    }
    if (!opts.key) {
      if (opts.dryRun) throw new StripeError(404, { error: { message: 'dry run without key', code: 'resource_missing' } });
      throw new Error('missing Stripe key');
    }
    const body = params ? form(params) : null;
    const url = method === 'GET' && body && [...body].length ? `${API}${path}?${body}` : `${API}${path}`;
    const headers = { Authorization: `Bearer ${opts.key}`, 'Stripe-Version': version || STRIPE_VERSION };
    if (method !== 'GET') headers['Content-Type'] = 'application/x-www-form-urlencoded';
    if (idempotencyKey && method !== 'GET') headers['Idempotency-Key'] = idempotencyKey;
    const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
    const res = await fetchImpl(url, { method, headers, body: method === 'GET' ? undefined : body, signal });
    let json;
    try { json = await res.json(); } catch { json = { error: { message: `non-JSON response (${res.status})` } }; }
    if (!res.ok) throw new StripeError(res.status, json);
    if (method !== 'GET') log(`${method} /v1${path} -> ${json.id || 'ok'}`);
    return json;
  }
  return {
    // o.version overrides the pinned Stripe-Version for that one request.
    get: (path, params, o = {}) => call('GET', path, params, null, o.version),
    post: (path, params, idem, o = {}) => call('POST', path, params, idem, o.version),
    del: (path, o = {}) => call('DELETE', path, null, null, o.version),
    async getOrNull(path, params) {
      try { return await call('GET', path, params); } catch (e) { if (e.status === 404) return null; throw e; }
    },
    /** Every page, or an error: a list is never silently cut short. */
    async listAll(path, params, { maxPages = 50, version } = {}) {
      const out = [];
      let after;
      for (let page = 0; page < maxPages; page += 1) {
        const res = await call('GET', path, { limit: 100, ...params, ...(after ? { starting_after: after } : {}) }, null, version);
        out.push(...res.data);
        if (!res.has_more || !res.data.length) return out;
        after = res.data[res.data.length - 1].id;
      }
      throw new Error(`list ${path} longer than ${maxPages} pages; refusing to guess`);
    },
  };
}

// ---------- prices ----------

async function priceByLookup(stripe, lookupKey) {
  const res = await stripe.get('/prices', { lookup_keys: [lookupKey], active: 'true' });
  return res.data[0] || null;
}

const recurringGbp = (p, amount, interval) => p && p.active !== false && p.unit_amount === amount && p.currency === 'gbp' && p.recurring && p.recurring.interval === interval;

function instalmentPlan(c) {
  const amounts = splitPence(c.instalmentTotalPence, c.instalmentCount);
  return { amounts, distinct: [...new Set(amounts)] };
}

/**
 * opts.instalmentAmounts: resolve these instalment prices whatever the current switch says
 * (fulfilment reads them from the paid checkout, so a later config change cannot strand a buyer).
 */
async function resolvePrices(stripe, c, { instalmentAmounts = null } = {}) {
  const full = await priceByLookup(stripe, c.fullLookupKey);
  const ctp = c.ctpPriceId ? await stripe.get(`/prices/${c.ctpPriceId}`) : await priceByLookup(stripe, c.ctpPriceLookupKey);
  const ok = full && full.unit_amount === c.fullPence && full.currency === 'gbp' && full.type === 'one_time' && recurringGbp(ctp, 24700, 'month');
  if (!ok) throw new Error('TTC prices missing or not as expected');
  const out = { full, ctp, instalments: null };
  const amounts = instalmentAmounts || (c.instalmentsEnabled ? instalmentPlan(c).amounts : null);
  if (amounts) {
    const byAmount = {};
    for (const amount of new Set(amounts)) {
      const p = await priceByLookup(stripe, instalmentLookupKey(c, amount));
      if (!recurringGbp(p, amount, 'month')) throw new Error('TTC instalment price missing');
      byAmount[amount] = p;
    }
    out.instalments = { amounts, byAmount };
  }
  return out;
}

// ---------- places ----------

const isTtc = (s, c) => Boolean(s.metadata && s.metadata.ttc_cohort === c.cohort);
const isPaid = (s) => s.status === 'complete' && (s.payment_status === 'paid' || s.payment_status === 'no_payment_required');
const isHolding = (s, now) => s.status === 'open' && s.expires_at > now;
const byCreated = (a, b) => a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Paid and open TTC checkouts only. Expired sessions are never listed, so junk attempts cannot
 * push paid places out of view; the paid list only grows with real payments, and an over-long
 * list throws (fail closed) instead of undercounting.
 */
async function ttcSessions(stripe, c) {
  const [complete, open] = await Promise.all([
    stripe.listAll('/checkout/sessions', { status: 'complete', created: { gte: c.openAt } }, { maxPages: 100 }),
    stripe.listAll('/checkout/sessions', { status: 'open', created: { gte: c.openAt } }, { maxPages: 20 }),
  ]);
  const seen = new Set();
  return [...complete, ...open].filter((s) => isTtc(s, c) && !seen.has(s.id) && seen.add(s.id));
}

function placeState(sessions, c, now) {
  const paid = sessions.filter(isPaid);
  const holding = sessions.filter((s) => isHolding(s, now));
  return { paid: paid.length, holding: holding.length, free: c.cap - paid.length - holding.length };
}

/** Rank among place-holders (paid or open). Everyone sorts the same way, so at most cap sessions survive. */
function rankOf(sessions, sessionId, now) {
  const holders = sessions.filter((s) => isPaid(s) || isHolding(s, now)).sort(byCreated);
  return holders.findIndex((s) => s.id === sessionId);
}

/** Expire an open checkout; never throws if it already expired or completed. Returns the final status. */
async function expireQuietly(stripe, sessionId) {
  try {
    await stripe.post(`/checkout/sessions/${sessionId}/expire`);
    return 'expired';
  } catch (e) {
    if (e.status !== 400) throw e;
    const s = await stripe.get(`/checkout/sessions/${sessionId}`);
    return isPaid(s) ? 'complete' : s.status;
  }
}

// ---------- TTC-only customers and workshop credit ----------

const isTtcCustomer = (x, c) => Boolean(x && !x.deleted && x.metadata && x.metadata.app === 'ttc' && x.metadata.ttc_cohort === c.cohort);

async function findTtcCustomers(stripe, email, c) {
  const res = await stripe.get('/customers', { email, limit: 100 });
  return res.data.filter((x) => isTtcCustomer(x, c)).sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1));
}

/** The buyer's TTC customer (never another product's customer on the shared account). */
async function ensureCustomer(stripe, email, c) {
  const found = await findTtcCustomers(stripe, email, c);
  const pick = found.find((x) => x.metadata.ttc_workshop_credit) || found[0];
  if (pick) return pick;
  const day = new Date().toISOString().slice(0, 10);
  const key = crypto.createHash('sha256').update(`${c.cohort}|${email}|${day}`).digest('hex').slice(0, 32);
  // Same parameters every time, so a concurrent call reuses the key instead of erroring.
  return stripe.post('/customers', {
    email,
    metadata: { app: 'ttc', ttc_cohort: c.cohort },
    invoice_settings: { custom_fields: [{ name: 'Seller', value: c.sellerName }], footer: `Seller: ${c.sellerName}. Questions: ${c.waitlistEmail}` },
  }, `ttc-customer-${key}`);
}

function creditCode(customerId, c) {
  return `TTC45-${crypto.createHash('sha256').update(`${c.cohort}:${customerId}`).digest('hex').slice(0, 8).toUpperCase()}`;
}

async function workshopCredit(stripe, customerId, c) {
  const res = await stripe.get('/promotion_codes', { customer: customerId, coupon: c.couponId, active: 'true', limit: 10 });
  return res.data.find((p) => p.times_redeemed < (p.max_redemptions || 1)) || null;
}

/** Idempotent: one single-use £45 code restricted to the buyer's TTC customer. */
async function grantWorkshopCredit(stripe, email, c, source = 'manual') {
  email = normEmail(email);
  if (!validEmail(email)) throw new Error('invalid email');
  const customer = await ensureCustomer(stripe, email, c);
  if (!customer.metadata.ttc_workshop_credit) {
    await stripe.post(`/customers/${customer.id}`, { metadata: { ttc_workshop_credit: c.cohort } });
  }
  const code = creditCode(customer.id, c);
  const existing = await stripe.get('/promotion_codes', { code, limit: 1 });
  if (existing.data[0]) return { email, customerId: customer.id, code, created: false };
  await stripe.post('/promotion_codes', {
    coupon: c.couponId, code, customer: customer.id, max_redemptions: 1,
    metadata: { ttc_cohort: c.cohort, source },
  }, `ttc-credit-${code}`);
  return { email, customerId: customer.id, code, created: true };
}

/** Workshop refunded: switch off any unused £45 code for that email. */
async function revokeWorkshopCredit(stripe, email, c) {
  email = normEmail(email);
  if (!validEmail(email)) throw new Error('invalid email');
  let revoked = 0;
  for (const cus of await findTtcCustomers(stripe, email, c)) {
    const res = await stripe.get('/promotion_codes', { customer: cus.id, coupon: c.couponId, active: 'true', limit: 10 });
    for (const p of res.data) {
      if (p.times_redeemed >= (p.max_redemptions || 1)) continue;
      await stripe.post(`/promotion_codes/${p.id}`, { active: false, metadata: { revoked: 'workshop_refund' } });
      revoked += 1;
    }
  }
  return { email, revoked };
}

const sessionEmail = (s) => (s.customer_details && s.customer_details.email) || s.customer_email || '';
const hasPrice = (s, priceId) => ((s.line_items && s.line_items.data) || []).some((li) => li.price && li.price.id === priceId);

/** Every paid checkout for the workshop price gets a credit (backfill; the webhook does it live). */
async function grantCreditsFromWorkshopSales(stripe, c, workshopPriceId, since) {
  const sessions = await stripe.listAll('/checkout/sessions', { status: 'complete', created: { gte: since }, expand: ['data.line_items'] }, { maxPages: 100 });
  const results = [];
  for (const s of sessions) {
    if (!isPaid(s) || !hasPrice(s, workshopPriceId) || !sessionEmail(s)) continue;
    results.push(await grantWorkshopCredit(stripe, sessionEmail(s), c, `workshop_session:${s.id}`));
  }
  return results;
}

// ---------- bot check ----------

// Cloudflare's documented test secrets: always-pass and always-fail. With these, no network call is made,
// so local and CI tests run offline. Refused alongside a live Stripe key.
const TURNSTILE_TEST_PASS = '1x0000000000000000000000000000000AA';
const TURNSTILE_TEST_FAIL = '2x0000000000000000000000000000000AA';

async function verifyTurnstile(token, ip, secret, fetchImpl = globalThis.fetch, allowedHosts = null) {
  if (typeof token !== 'string' || !token || token.length > 2048) return false;
  if (secret === TURNSTILE_TEST_PASS) return true;
  if (secret === TURNSTILE_TEST_FAIL) return false;
  const body = new URLSearchParams({ secret, response: token, ...(ip ? { remoteip: ip } : {}) });
  try {
    const res = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body, signal: AbortSignal.timeout(8000) });
    const json = await res.json();
    if (json.success !== true) return false;
    // The token must have been issued on our own site (Cloudflare reports the hostname).
    return !allowedHosts || !json.hostname || allowedHosts.includes(String(json.hostname).toLowerCase());
  } catch { return false; }
}

const ipTag = (ip, c) => (ip && c.manageSecret ? hmac(c.manageSecret, `ip:${ip}`).slice(0, 16) : '');
const attemptTag = (attemptId, c) => hmac(c.manageSecret || 'ttc', `attempt:${attemptId}`).slice(0, 24);

/**
 * Hold token: proof that a browser started a given checkout. Returned to that browser only, sent back
 * on its next submit. Without it, a request can never reuse, replace or learn about an existing checkout.
 */
function holdToken(sessionId, customerId, c) {
  return `${sessionId}.${hmac(c.manageSecret, `hold:${sessionId}:${customerId}`).slice(0, 32)}`;
}
function checkHoldToken(token, customerId, c) {
  if (typeof token !== 'string' || token.length > 200 || !c.manageSecret) return null;
  const dot = token.lastIndexOf('.');
  const sessionId = token.slice(0, dot);
  if (dot < 1 || !/^cs_[A-Za-z0-9_]{6,120}$/.test(sessionId)) return null;
  return safeEqual(token, holdToken(sessionId, customerId, c)) ? sessionId : null;
}

// ---------- checkout ----------

/**
 * Returns { status: 'ok', url, holdToken } or { status: 'full' | 'held' | 'busy' | 'paid' | 'invalid' | 'unavailable', message }.
 * 'paid' only for the browser holding that checkout's hold token.
 * input.clock() gives the current Unix time (injectable for tests).
 */
async function startCheckout(stripe, input, c = config()) {
  const clock = input.clock || (() => (input.now != null ? input.now : Math.floor(Date.now() / 1000)));
  const email = normEmail(input.email);
  const plan = input.plan;
  if (input.softwareConsent !== true) return { status: 'invalid', message: 'Please tick to authorise the card payments and the CostTracker Pro plan from 7 April 2027 (you can cancel before then).' };
  const plans = c.instalmentsEnabled ? ['full', 'monthly'] : ['full'];
  if (!validEmail(email) || !plans.includes(plan) || !/^[a-zA-Z0-9-]{16,80}$/.test(input.attemptId || '')) {
    return { status: 'invalid', message: 'Please check your email address and try again.' };
  }
  const prices = await resolvePrices(stripe, c);
  const t0 = clock();
  let sessions = await ttcSessions(stripe, c);
  const before = placeState(sessions, c, t0);
  if (before.paid >= c.cap) return { status: 'full', message: MESSAGES.full(c) };

  // The email is not verified, so the answer never depends on whether it already has a booking or an
  // open checkout (no enumeration), and other people's checkouts are never touched. Only the browser
  // that started a checkout (valid hold token) can get it back or replace it.
  const customer = await ensureCustomer(stripe, email, c);
  const provenId = checkHoldToken(input.holdToken, customer.id, c);
  const own = provenId ? sessions.find((s) => s.id === provenId && s.customer === customer.id) : null;
  if (own && isPaid(own)) return { status: 'paid', message: MESSAGES.paid(c) };
  const myHolds = own && isHolding(own, t0) ? [own] : [];
  // Back button, double click or second tab of the same browser: hand back the same checkout.
  const reusable = myHolds.find((s) => s.metadata.ttc_plan === plan && s.url && s.expires_at - t0 >= c.reuseHoldSeconds);
  if (reusable) return { status: 'ok', url: reusable.url, sessionId: reusable.id, holdToken: input.holdToken, reused: true };
  // Refusals come before anything is changed, so a buyer turned away keeps their existing hold.
  const tag = ipTag(input.ip, c);
  if (tag && ipHolders(sessions, tag, t0).filter((cus) => cus !== customer.id).length >= c.maxHoldsPerIp) {
    return { status: 'busy', message: MESSAGES.busy(c) };
  }
  if (before.free + myHolds.length <= 0) return { status: 'held', message: MESSAGES.held(c) };
  for (const s of myHolds) {
    if ((await expireQuietly(stripe, s.id)) === 'complete') return { status: 'paid', message: MESSAGES.paid(c) };
  }

  const credit = await workshopCredit(stripe, customer.id, c);
  const meta = {
    ttc_cohort: c.cohort, ttc_plan: plan, ttc_terms_version: c.termsVersion, ...consentMetadata(c, plan),
    ttc_attempt: attemptTag(input.attemptId, c), ...(tag ? { ttc_ip: tag } : {}), ...cleanAttribution(input.attribution),
  };
  const firstPrice = plan === 'full' ? prices.full : prices.instalments.byAmount[prices.instalments.amounts[0]];
  const params = {
    customer: customer.id,
    client_reference_id: `ttc-${c.cohort}`,
    line_items: [{ price: firstPrice.id, quantity: 1 }],
    payment_method_types: ['card'],
    success_url: `${c.siteOrigin}/trade-to-company-welcome/?plan=${plan}&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${c.siteOrigin}/trade-to-company/`,
    metadata: meta,
    custom_text: {
      submit: { message: plan === 'monthly' ? `${instalmentLine(prices.instalments.amounts)} ${c.week13Text}` : c.week13Text },
      ...(c.consent ? { terms_of_service_acceptance: { message: c.consentText.replace('{TERMS_URL}', c.termsUrl) } } : {}),
    },
    ...(c.consent ? { consent_collection: { terms_of_service: 'required' } } : {}),
    custom_fields: [{ key: 'business_name', label: { type: 'custom', custom: 'Business name' }, type: 'text', optional: false, text: { minimum_length: 2, maximum_length: 100 } }],
    ...(credit ? { discounts: [{ promotion_code: credit.id }] } : {}),
  };
  if (plan === 'full') {
    params.mode = 'payment';
    params.payment_intent_data = { setup_future_usage: 'off_session', metadata: meta };
    params.invoice_creation = { enabled: true, invoice_data: { metadata: meta, custom_fields: [{ name: 'Seller', value: c.sellerName }], footer: `Seller: ${c.sellerName}. Questions: ${c.waitlistEmail}` } };
  } else {
    params.mode = 'subscription';
    params.metadata = { ...meta, ttc_instalments: prices.instalments.amounts.join(',') };
    params.subscription_data = { metadata: { ...meta, ttc_role: 'course_instalments' } };
  }
  params.expires_at = clock() + c.holdMinutes * 60; // fresh, just before the create call

  let session;
  try {
    session = await stripe.post('/checkout/sessions', params, `ttc-${c.cohort}-${plan}-${input.attemptId}`);
  } catch (e) {
    if (e.type !== 'idempotency_error') throw e;
    // The same attempt was already sent with slightly different timing: return that checkout if it is still open.
    // Only the checkout made by this exact attempt, never another open checkout for the same email.
    const again = (await ttcSessions(stripe, c)).find((s) => s.customer === customer.id && s.metadata.ttc_attempt === meta.ttc_attempt && isHolding(s, clock()) && s.url);
    return again ? { status: 'ok', url: again.url, sessionId: again.id, holdToken: holdToken(again.id, customer.id, c), reused: true } : { status: 'unavailable', message: MESSAGES.unavailable(c) };
  }

  // Create-then-rank: if a concurrent buyer got in first, give the place back.
  sessions = await ttcSessions(stripe, c);
  if (!sessions.some((s) => s.id === session.id)) sessions.push(session);
  const rank = rankOf(sessions, session.id, clock());
  if (rank < 0 || rank >= c.cap) {
    if ((await expireQuietly(stripe, session.id)) === 'complete') return { status: 'paid', message: MESSAGES.paid(c) };
    const after = placeState(sessions.filter((s) => s.id !== session.id), c, clock());
    return after.paid >= c.cap ? { status: 'full', message: MESSAGES.full(c) } : { status: 'held', message: MESSAGES.held(c) };
  }
  // Same create-then-rank for the per-connection limit, so parallel requests cannot get round it.
  if (tag && ipHolders(sessions, tag, clock()).indexOf(customer.id) >= c.maxHoldsPerIp) {
    if ((await expireQuietly(stripe, session.id)) === 'complete') return { status: 'paid', message: MESSAGES.paid(c) };
    return { status: 'busy', message: MESSAGES.busy(c) };
  }
  return { status: 'ok', url: session.url, sessionId: session.id, holdToken: holdToken(session.id, customer.id, c), credit: Boolean(credit) };
}

/** Customers holding an open checkout from one connection, in creation order (one entry per customer). */
function ipHolders(sessions, tag, now) {
  const out = [];
  for (const s of sessions.filter((x) => isHolding(x, now) && x.metadata.ttc_ip === tag).sort(byCreated)) {
    if (!out.includes(s.customer)) out.push(s.customer);
  }
  return out;
}

// ---------- fulfilment (webhook + reconcile; idempotent on current Stripe state) ----------

/** Group consecutive equal amounts into schedule phases, then cancel: e.g. [83167 x2, 83166 x1]. */
function schedulePhases(instalments, startDate, c) {
  const phases = [];
  for (const amount of instalments.amounts) {
    const last = phases[phases.length - 1];
    if (last && last.amount === amount) last.iterations += 1;
    else phases.push({ amount, iterations: 1 });
  }
  return phases.map((p, i) => ({
    ...(i === 0 ? { start_date: startDate } : {}),
    items: [{ price: instalments.byAmount[p.amount].id, quantity: 1 }],
    iterations: p.iterations,
    proration_behavior: 'none',
    metadata: { ttc_cohort: c.cohort },
  }));
}


/** Paid TTC checkouts in creation order, always including `s` (lists can lag behind a direct read). */
async function paidWith(stripe, c, s) {
  const paid = (await ttcSessions(stripe, c)).filter(isPaid);
  if (!paid.some((x) => x.id === s.id)) paid.push(s);
  return paid.sort(byCreated);
}

/** Software plans that hold a place: created for one of these paid checkouts and not given back. */
async function placedPlans(stripe, c, paid, concurrency = 6) {
  const customers = [...new Set(paid.map((p) => (typeof p.customer === 'string' ? p.customer : p.customer.id)))];
  const lists = await mapLimit(customers, concurrency, async (cus) => (await stripe.get('/subscriptions', { customer: cus, status: 'all', limit: 100 })).data);
  return lists.flat().filter((x) => x.metadata && x.metadata.ttc_role === 'ctp_week13' && x.metadata.ttc_cohort === c.cohort
    && x.metadata.ttc_overflow !== 'true' && paid.some((q) => q.id === x.metadata.ttc_session));
}

/** Like Promise.all over items, but at most `limit` calls in flight; results keep input order. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function requireManageSecret(c) {
  if (!c.manageSecret || c.manageSecret.length < 32) throw new Error('TTC_MANAGE_LINK_SECRET missing or shorter than 32 characters');
}

async function fulfil(stripe, sessionId, c = config(), opts = {}) {
  const s = await stripe.get(`/checkout/sessions/${sessionId}`, { expand: ['payment_intent', 'subscription'] });
  if (!isTtc(s, c)) return { sessionId, outcome: 'ignored_not_ttc' };
  if (!isPaid(s)) return { sessionId, outcome: 'ignored_unpaid' };
  requireManageSecret(c); // fail loudly before anything a buyer would see
  const customer = typeof s.customer === 'string' ? s.customer : s.customer.id;
  const amounts = s.mode === 'subscription' ? String(s.metadata.ttc_instalments || '').split(',').filter(Boolean).map(Number) : null;
  if (s.mode === 'subscription' && !(amounts && amounts.length)) throw new Error('instalment checkout without its payment plan');
  const prices = await resolvePrices(stripe, c, { instalmentAmounts: amounts });
  const email = sessionEmail(s);
  const result = { sessionId, customer, plan: s.metadata.ttc_plan, outcome: 'fulfilled' };

  // 1. Instalments stop after the agreed number of payments (before anything else can fail).
  if (s.mode === 'subscription') {
    const sub = s.subscription;
    let scheduleId = typeof sub.schedule === 'string' ? sub.schedule : sub.schedule && sub.schedule.id;
    if (!scheduleId) scheduleId = (await stripe.post('/subscription_schedules', { from_subscription: sub.id }, `ttc-sched-${sub.id}`)).id;
    const sched = await stripe.get(`/subscription_schedules/${scheduleId}`);
    if (!(sched.metadata && sched.metadata.ttc_role === 'course_instalments')) {
      await stripe.post(`/subscription_schedules/${scheduleId}`, {
        end_behavior: 'cancel', proration_behavior: 'none',
        metadata: { ttc_cohort: c.cohort, ttc_role: 'course_instalments' },
        phases: schedulePhases(prices.instalments, sched.phases[0].start_date, c),
      }, `ttc-sched-update-${scheduleId}`);
    }
    result.scheduleId = scheduleId;
  }

  // 2. Is this place really free? Only a question when more checkouts are paid than places exist
  //    (a sub-second race). A place is taken by a paid checkout whose software plan exists, so the
  //    answer holds whichever buyer pays first. The checkout-order rank settles two at once.
  const subsNow = (await stripe.get('/subscriptions', { customer, status: 'all', limit: 100 })).data;
  const ttcPlans = subsNow.filter((x) => x.metadata && x.metadata.ttc_role === 'ctp_week13' && x.metadata.ttc_cohort === c.cohort);
  let ctp = ttcPlans.find((x) => x.metadata.ttc_session === s.id) || null;
  const otherPlan = ttcPlans.find((x) => x.metadata.ttc_session !== s.id && x.metadata.ttc_overflow !== 'true');
  const overflow = async () => {
    // A held instalment buyer must not be charged payments 2 and 3 (ops refunds payment 1).
    if (result.scheduleId && !opts.dryRun) {
      try { await stripe.post(`/subscription_schedules/${result.scheduleId}/cancel`, { invoice_now: false, prorate: false }); } catch (e) { if (e.status !== 400) throw e; }
    }
    await notify(notificationPayload('place_overflow', c, { email, sessionId: s.id, amountPaidPence: s.amount_total }), c, opts);
    return { ...result, outcome: 'overflow_held' };
  };
  if (!ctp && otherPlan) {
    // A second paid booking for the same email (the join page cannot refuse it without revealing that
    // the email is booked). Hold it: no second plan, instalments stopped, ops refunds.
    if (result.scheduleId && !opts.dryRun) {
      try { await stripe.post(`/subscription_schedules/${result.scheduleId}/cancel`, { invoice_now: false, prorate: false }); } catch (e) { if (e.status !== 400) throw e; }
    }
    await notify(notificationPayload('needs_attention', c, { email, sessionId: s.id, reason: 'duplicate_booking', amountPaidPence: s.amount_total }), c, opts);
    return { ...result, outcome: 'duplicate_held' };
  }
  if (ctp && ctp.metadata.ttc_overflow === 'true') {
    // A give-back that was flagged but not finished (the cancel call failed): finish it now,
    // otherwise the held buyer would be charged £247 on the first charge date.
    if (ctp.status !== 'canceled' && !opts.dryRun) await stripe.del(`/subscriptions/${ctp.id}`);
    return overflow();
  }
  if (!ctp) {
    const paid = await paidWith(stripe, c, s);
    if (paid.length > c.cap) {
      const placed = await placedPlans(stripe, c, paid.filter((x) => x.id !== s.id));
      if (placed.length >= c.cap || paid.findIndex((x) => x.id === s.id) >= c.cap) return overflow();
    }
  }

  // 3. Saved card (on the TTC-only customer, so no other product's default card changes).
  let paymentMethod = s.mode === 'payment' ? s.payment_intent && s.payment_intent.payment_method : s.subscription && s.subscription.default_payment_method;
  if (paymentMethod && typeof paymentMethod === 'object') paymentMethod = paymentMethod.id;
  if (!paymentMethod) {
    await notify(notificationPayload('needs_attention', c, { email, sessionId: s.id, reason: 'no_saved_card' }), c, opts);
    return { ...result, outcome: 'needs_attention' };
  }
  const businessName = ((s.custom_fields || []).find((f) => f.key === 'business_name') || { text: {} }).text.value || '';
  await stripe.post(`/customers/${customer}`, { invoice_settings: { default_payment_method: paymentMethod }, ...(businessName ? { metadata: { business_name: businessName } } : {}) });

  // 4. Week-13 CostTracker Pro plan on the saved card, free until 7 Apr 2027.
  if (!ctp) {
    ctp = await stripe.post('/subscriptions', {
      customer,
      items: [{ price: prices.ctp.id, quantity: 1 }],
      trial_end: c.ctpTrialEnd,
      default_payment_method: paymentMethod,
      off_session: true,
      payment_settings: { payment_method_types: ['card'], save_default_payment_method: 'on_subscription' },
      trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
      metadata: { ttc_cohort: c.cohort, ttc_role: 'ctp_week13', ttc_session: s.id, ttc_email: email, ttc_business_name: businessName,
        ttc_consent_id: s.metadata.ttc_consent_id || '', ttc_consent_sha256: s.metadata.ttc_consent_sha256 || '' },
    }, `ttc-ctp-${s.id}`);
  }
  // Re-check before anyone is told: if two plans were created in the same instant and that
  // overfilled the course, the newest plan gives its place back (everyone sorts the same way).
  if (!(ctp.metadata && ctp.metadata.ttc_confirmation_sent) && !opts.dryRun) {
    const paid2 = await paidWith(stripe, c, s);
    if (paid2.length > c.cap) {
      const placed2 = await placedPlans(stripe, c, paid2);
      if (!placed2.some((x) => x.id === ctp.id)) placed2.push(ctp);
      if (placed2.length > c.cap && placed2.sort(byCreated).findIndex((x) => x.id === ctp.id) >= c.cap) {
        await stripe.post(`/subscriptions/${ctp.id}`, { metadata: { ttc_overflow: 'true' } });
        await stripe.del(`/subscriptions/${ctp.id}`); // still in the free weeks, so nothing is charged
        return overflow();
      }
    }
  }
  result.ctpSubscription = ctp.id;
  result.ctpTrialEnd = ctp.trial_end;

  // 5. Confirmation email (once): terms, card last 4, working cancel link. The payload carries an
  //    idempotency key so the email tool drops a repeat if two deliveries race.
  if (!(ctp.metadata && ctp.metadata.ttc_confirmation_sent)) {
    const pm = await stripe.get(`/payment_methods/${paymentMethod}`);
    await notify(notificationPayload('purchase_confirmed', c, {
      email, businessName, sessionId: s.id, plan: s.metadata.ttc_plan, amountPaidPence: s.amount_total,
      cardLast4: (pm.card && pm.card.last4) || '', subscriptionId: ctp.id,
    }), c, opts);
    if (!opts.dryRun) await stripe.post(`/subscriptions/${ctp.id}`, { metadata: { ttc_confirmation_sent: String(Math.floor(Date.now() / 1000)) } });
    result.confirmation = opts.dryRun ? 'dry_run' : 'sent';
  } else {
    result.confirmation = 'already_sent';
  }
  return result;
}

// ---------- notifications (email tool hand-off) ----------
// One JSON shape posted to TTC_NOTIFY_WEBHOOK_URL (planned: a FlowBuild inbound webhook sending
// from hello@). Buyer events: purchase_confirmed, software_cancelled. Ops events: place_overflow,
// needs_attention. The 31 Mar reminder is a wait-until step started by purchase_confirmed and
// stopped by software_cancelled. idempotency_key lets the tool ignore repeats.

function notificationPayload(event, c, x) {
  const buyerLinks = event === 'purchase_confirmed';
  if (buyerLinks) requireManageSecret(c);
  const exp = manageExpiry(c);
  return {
    event,
    idempotency_key: `${event}:${x.sessionId || x.subscriptionId}${x.keySuffix ? `:${x.keySuffix}` : ''}`,
    cohort: c.cohort, email: x.email || '', business_name: x.businessName || '',
    seller: c.sellerName, terms_url: c.termsUrl, terms_version: c.termsVersion,
    card_last4: x.cardLast4 || '',
    amount_paid_gbp: x.amountPaidPence != null ? (x.amountPaidPence / 100).toFixed(2) : '',
    plan: x.plan || '', reason: x.reason || '',
    software_price_gbp_month: '247.00',
    software_first_charge: ukIso(c.ctpTrialEnd),
    included_access_until: ukIso(c.ctpTrialEnd - 86400).slice(0, 10),
    reminder_send_at: new Date(c.reminderAt * 1000).toISOString(),
    cancel_link: buyerLinks ? manageLink(c.siteOrigin, x.subscriptionId, 'cancel', exp, c.manageSecret) : '',
    manage_link: buyerLinks ? manageLink(c.siteOrigin, x.subscriptionId, 'manage', exp, c.manageSecret) : '',
    links_valid_until: buyerLinks ? new Date(exp * 1000).toISOString() : '',
    cancel_email: c.waitlistEmail, stripe_session: x.sessionId || '', stripe_subscription: x.subscriptionId || '',
  };
}

/** opts.notifier (tests), opts.dryRun (log only), else HTTPS POST with an optional HMAC header. */
async function notify(payload, c, opts = {}) {
  if (opts.notifier) return opts.notifier(payload);
  if (opts.dryRun) { (opts.log || console.log)(`WOULD NOTIFY ${payload.event} ${payload.idempotency_key}`); return true; }
  if (!c.notifyUrl) throw new Error('TTC_NOTIFY_WEBHOOK_URL not set; email not sent');
  if (!/^https:\/\//.test(c.notifyUrl)) throw new Error('TTC_NOTIFY_WEBHOOK_URL must be https');
  const body = JSON.stringify(payload);
  const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': payload.idempotency_key };
  if (c.notifySecret) {
    const t = Math.floor(Date.now() / 1000);
    headers['X-TTC-Signature'] = `t=${t},v1=${crypto.createHmac('sha256', c.notifySecret).update(`${t}.${body}`).digest('hex')}`;
  }
  const res = await (opts.fetch || globalThis.fetch)(c.notifyUrl, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`notify failed ${res.status}`);
  return true;
}

/** Email route: hello@ receives "Cancel software"; ops runs this. Same end state as the portal. */
async function cancelSoftwareByEmail(stripe, email, c = config(), opts = {}) {
  email = normEmail(email);
  if (!validEmail(email)) throw new Error('invalid email');
  for (const cus of await findTtcCustomers(stripe, email, c)) {
    const subs = await stripe.get('/subscriptions', { customer: cus.id, status: 'all', limit: 100 });
    const ctp = subs.data.find((x) => x.metadata && x.metadata.ttc_role === 'ctp_week13' && x.metadata.ttc_cohort === c.cohort);
    if (!ctp) continue;
    if (ctp.status === 'canceled' || ctp.cancel_at_period_end) return { subscriptionId: ctp.id, outcome: 'already_cancelled' };
    await stripe.post(`/subscriptions/${ctp.id}`, { cancel_at_period_end: true, metadata: { ttc_cancel_route: 'email' } });
    return { subscriptionId: ctp.id, outcome: opts.dryRun ? 'dry_run' : 'cancelled' };
  }
  return { outcome: 'not_found' };
}

/**
 * Webhook: decides on the LIVE subscription and a flag on the customer (the event payload is
 * a snapshot and a deleted subscription cannot be updated), so retries never send twice.
 */
async function onSoftwareSubscriptionEvent(stripe, event, c = config(), opts = {}) {
  const snap = event.data && event.data.object;
  if (!(snap && snap.metadata && snap.metadata.ttc_role === 'ctp_week13' && snap.metadata.ttc_cohort === c.cohort)) return 'ignored';
  const sub = await stripe.get(`/subscriptions/${snap.id}`);
  if (sub.metadata.ttc_overflow === 'true') return 'ignored'; // our own overflow give-back, not a buyer cancelling
  const cus = await stripe.get(`/customers/${typeof sub.customer === 'string' ? sub.customer : sub.customer.id}`);
  if (!isTtcCustomer(cus, c)) return 'ignored';
  const cancelled = sub.status === 'canceled' || sub.cancel_at_period_end;
  const flagged = cus.metadata.ttc_cancel_notified === sub.id;
  if (!cancelled) {
    if (flagged) await stripe.post(`/customers/${cus.id}`, { metadata: { ttc_cancel_notified: '' } }); // they renewed
    return 'ignored';
  }
  if (flagged) return 'already_confirmed';
  // Numbered per cancellation: a retry repeats the same key, a cancel after renewing gets a new one.
  const seq = (Number(cus.metadata.ttc_cancel_seq) || 0) + 1;
  await notify(notificationPayload('software_cancelled', c, { email: sub.metadata.ttc_email, businessName: sub.metadata.ttc_business_name, subscriptionId: sub.id, keySuffix: String(seq) }), c, opts);
  await stripe.post(`/customers/${cus.id}`, { metadata: { ttc_cancel_notified: sub.id, ttc_cancel_seq: String(seq) } });
  return 'cancellation_confirmed';
}

/** Webhook: a fully refunded workshop ticket loses its unused £45 code. */
async function onChargeRefunded(stripe, charge, c, workshopPriceId) {
  if (!charge || !charge.refunded || !charge.payment_intent || !workshopPriceId) return 'ignored';
  const pi = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent.id;
  const res = await stripe.get('/checkout/sessions', { payment_intent: pi, expand: ['data.line_items'], limit: 1 });
  const s = res.data[0];
  if (!s || !hasPrice(s, workshopPriceId) || !sessionEmail(s)) return 'ignored';
  const r = await revokeWorkshopCredit(stripe, sessionEmail(s), c);
  return r.revoked ? 'credit_revoked' : 'no_unused_credit';
}

// ---------- self-serve cancel / manage links ----------
// Portal sessions expire within minutes, so emails carry a signed link to /api/ttc-manage/ that
// opens a fresh portal session when clicked. The signature covers subscription, action and
// expiry, so a cancel link cannot be turned into a manage link or used after it expires.

const ACTIONS = ['cancel', 'manage'];
const manageExpiry = (c) => c.ctpTrialEnd + c.manageGraceDays * 86400;

function manageToken(subscriptionId, action, exp, secret) {
  return hmac(secret, `ttc-manage:v2:${subscriptionId}:${action}:${exp}`);
}

function manageLink(origin, subscriptionId, action, exp, secret) {
  if (!ACTIONS.includes(action)) throw new Error('bad action');
  const q = new URLSearchParams({ s: subscriptionId, a: action, e: String(exp), t: manageToken(subscriptionId, action, exp, secret) });
  return `${origin}/api/ttc-manage/?${q}`; // trailing slash: the site 308-redirects slashless paths
}

/** Returns { ok, subscriptionId, action } and never throws on odd input. */
function checkManageLink(q, secret, now = Math.floor(Date.now() / 1000)) {
  const s = q.s; const a = q.a; const e = q.e; const t = q.t;
  if (!secret || secret.length < 32) return { ok: false, reason: 'misconfigured' };
  if (typeof s !== 'string' || !/^sub_[A-Za-z0-9]{8,64}$/.test(s)) return { ok: false, reason: 'bad' };
  if (!ACTIONS.includes(a) || typeof e !== 'string' || !/^\d{9,11}$/.test(e)) return { ok: false, reason: 'bad' };
  if (!safeEqual(t, manageToken(s, a, Number(e), secret))) return { ok: false, reason: 'bad' };
  if (now > Number(e)) return { ok: false, reason: 'expired' };
  return { ok: true, subscriptionId: s, action: a };
}

async function portalConfiguration(stripe, c) {
  const list = await stripe.listAll('/billing_portal/configurations', { active: 'true', is_default: 'false' }, { maxPages: 20, version: PORTAL_API_VERSION });
  return list.find((x) => x.metadata && x.metadata.ttc_offer === c.offer) || null;
}

/**
 * Returns a portal URL, or null when there is nothing left to do (already cancelled).
 * Only TTC plans on TTC-only customers. If an instalment plan is running, "manage" goes straight
 * to switching the software plan, never the portal home where instalments could be cancelled.
 */
/** e.g. "Wednesday 7 April 2027" in UK time. */
function ukLongDate(ts) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(ts * 1000)).replace(',', '');
}

function cancelConfirmation(c, now) {
  return now < c.ctpTrialEnd
    ? `Your CostTracker Pro plan is cancelled. You will not be charged on ${ukLongDate(c.ctpTrialEnd)}.`
    : 'Your CostTracker Pro plan is cancelled. It stays open until the end of the period you have paid for, then stops with no further charges.';
}

async function openPortal(stripe, subscriptionId, action, c = config(), now = Math.floor(Date.now() / 1000)) {
  const sub = await stripe.get(`/subscriptions/${subscriptionId}`);
  if (!(sub.metadata && sub.metadata.ttc_role === 'ctp_week13' && sub.metadata.ttc_cohort === c.cohort)) throw new Error('not a TTC software plan');
  const cus = await stripe.get(`/customers/${sub.customer}`);
  if (!isTtcCustomer(cus, c)) throw new Error('not a TTC customer');
  const ended = sub.status === 'canceled' || sub.cancel_at_period_end;
  if (ended && action === 'cancel') return null; // nothing left to cancel
  const conf = await portalConfiguration(stripe, c);
  if (!conf) throw new Error('portal configuration missing');
  const base = { customer: cus.id, configuration: conf.id, return_url: `${c.siteOrigin}/trade-to-company/` };
  if (action === 'cancel') {
    return (await stripe.post('/billing_portal/sessions', { ...base, flow_data: {
      type: 'subscription_cancel', subscription_cancel: { subscription: sub.id },
      after_completion: { type: 'hosted_confirmation', hosted_confirmation: { custom_message: cancelConfirmation(c, now) } },
    } })).url;
  }
  const all = await stripe.get('/subscriptions', { customer: cus.id, status: 'all', limit: 100 });
  const instalmentsRunning = all.data.some((x) => x.metadata && x.metadata.ttc_role === 'course_instalments' && !['canceled', 'incomplete_expired'].includes(x.status));
  if (instalmentsRunning) {
    if (ended) return null; // a plan switch needs a live plan, and portal home would expose the instalments
    return (await stripe.post('/billing_portal/sessions', { ...base, flow_data: {
      type: 'subscription_update', subscription_update: { subscription: sub.id },
      after_completion: { type: 'redirect', redirect: { return_url: `${c.siteOrigin}/trade-to-company/` } },
    } })).url;
  }
  return (await stripe.post('/billing_portal/sessions', base)).url;
}

// ---------- webhook signature ----------

function verifySignature(payload, header, secret, toleranceSec = 300, now = Math.floor(Date.now() / 1000)) {
  if (typeof header !== 'string' || !header || !secret || typeof payload !== 'string') return false;
  const parts = header.split(',').map((p) => p.trim());
  const tPart = parts.find((p) => p.startsWith('t='));
  const t = tPart ? Number(tPart.slice(2)) : NaN;
  if (!Number.isInteger(t) || Math.abs(now - t) > toleranceSec) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
  return parts.filter((p) => p.startsWith('v1=')).some((p) => safeEqual(p.slice(3), expected));
}

module.exports = {
  DEFAULTS, MESSAGES, STRIPE_VERSION, config, keyAllowed, form, makeStripe, StripeError, safeEqual, ukIso,
  splitPence, instalmentPlan, instalmentLookupKey, schedulePhases, priceByLookup, cleanAttribution,
  manageToken, manageLink, manageExpiry, checkManageLink, portalConfiguration, openPortal,
  resolvePrices, placeState, rankOf, ttcSessions, isPaid, isTtcCustomer, expireQuietly,
  ensureCustomer, findTtcCustomers, creditCode, workshopCredit, grantWorkshopCredit, revokeWorkshopCredit, grantCreditsFromWorkshopSales,
  PORTAL_API_VERSION, ukLongDate, mapLimit, instalmentLine, consentMetadata, cancelConfirmation, paidWith, placedPlans,
  verifyTurnstile, TURNSTILE_TEST_PASS, TURNSTILE_TEST_FAIL, holdToken, checkHoldToken, startCheckout, fulfil, verifySignature, normEmail, validEmail, requireManageSecret,
  notificationPayload, notify, cancelSoftwareByEmail, onSoftwareSubscriptionEvent, onChargeRefunded,
};
