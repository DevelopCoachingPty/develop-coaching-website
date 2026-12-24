'use strict';
// Trade to Company (TTC) payments: shared logic for the website checkout function, the Stripe
// webhook and the setup / ops scripts. Dependency free (fetch + crypto) to match
// develop-coaching-website/www/api.
//
// The Stripe account is shared with every DC product, so TTC only ever reads or writes Stripe
// customers it created itself (metadata app=ttc + cohort).
//
// Greg, 17 Dec (Option A): the software after the 12 weeks is opt-in only, confirmed later with one tap.
// Every buyer's card is saved, with a plain notice that nothing is charged for software unless they
// choose it. Nothing here creates a software subscription.

const crypto = require('crypto');

const API = 'https://api.stripe.com/v1';
const STRIPE_VERSION = '2024-06-20'; // pinned so request shapes never drift (schedules use `iterations`)

// ---------- configuration ----------

const DEFAULTS = {
  offer: '2027_01', // names the Stripe product, prices and coupon (one per cohort)
  cohort: '2027-01', // tags customers and checkouts
  // No place limit (Greg, 17 Dec: "Let's just get rid of the cap"). TTC_SOLD_OUT=on is an off-by-default emergency stop.
  openAt: Math.floor(Date.UTC(2026, 11, 1) / 1000), // set TTC_OPEN_AT to the real launch time
  // Public checkout closes at 00:00 UK on Wed 13 Jan 2027 (the end of Tue 12 Jan; UK is on GMT then).
  // TTC_CLOSE_AT (Unix seconds) can move it, but never past the internal cut-off (end of Tue 19 Jan).
  closeAt: 1799798400,
  // Fast-action bonus pack: joins until 23:59:59 UK on Fri 8 Jan 2027 (GMT, so UTC) get 3 bonuses.
  bonusUntil: 1799452799,
  latestCloseAt: 1800403200,
  holdMinutes: 31, // checkout link lifetime; Stripe's minimum is 30 and expires_at is stamped just before the create call
  reuseHoldSeconds: 15 * 60, // a retry from the same browser (hold token) reuses its checkout if 15+ minutes are left
  sellerName: 'Develop Coaching Pty Ltd',
  termsVersion: '2026-12-17',
  fullPence: 249500,
  creditPence: 4500,
  // Instalments (Greg, 17 Dec): 3 monthly payments of £900 (£2,700), on the join date then one and two
  // months later, then stop. TTC_INSTALMENTS=off switches the option off.
  instalmentsEnabled: true,
  instalmentCount: 3,
  instalmentTotalPence: 270000,
  workshopPriceLookupKey: 'ttc_live_workshop_45_test', // test stand-in; live uses TTC_WORKSHOP_PRICE_ID
  waitlistEmail: 'hello@develop-coaching.com',
  siteOrigin: 'https://develop-coaching.com',
  productionHosts: ['develop-coaching.com', 'www.develop-coaching.com'],
  // Stripe's own terms box (the only tick for pay in full).
  consentText: 'I agree to the Trade to Company [terms]({TERMS_URL}). The seller is Develop Coaching Pty Ltd.',
  termsUrl: 'https://develop-coaching.com/trade-to-company-terms/', // the terms page (PR #246); trailing slash matches the site
  consent: true, // needs this Terms of Service URL in Stripe Dashboard > Settings > Public details
  consentVersion: '2026-12-17',
  // Shown near Pay on the Stripe page (and the same line on the join form); stored with every order.
  cardNotice: { id: 'N1-card-2026-12-17', text: 'We save your card so you can add the software later with one tap if you want it. You will not be charged for software unless you choose it.' },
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
    // The 3-payment price has its own product so Stripe Checkout can show the limit first in the line
    // item description (Checkout shows the product description, not a subscription description).
    instalmentProductId: `ttc_${offer}_instalments`,
    fullLookupKey: `ttc_${offer}_full`,
    // Applies to both products (a coupon's products cannot be changed later, hence a new id).
    couponId: `ttc_${offer}_credit45`,
    cohort: env.TTC_COHORT || DEFAULTS.cohort,
    soldOut: env.TTC_SOLD_OUT === 'on',
    // A value past the internal cut-off (e.g. milliseconds typed by mistake) is ignored, not capped.
    closeAt: num(env.TTC_CLOSE_AT, DEFAULTS.closeAt) <= DEFAULTS.latestCloseAt ? num(env.TTC_CLOSE_AT, DEFAULTS.closeAt) : DEFAULTS.closeAt,
    // The bonus deadline can only move EARLIER (never a better deal later); anything else is ignored.
    bonusUntil: bonusUntilFrom(env.TTC_BONUS_UNTIL),
    // The terms page's publish date (YYYY-MM-DD), recorded on every checkout. Set at sync when new
    // terms go live (e.g. the buy-back until 27 Jan 2027); anything invalid or older keeps the default.
    termsVersion: termsVersionFrom(env.TTC_TERMS_VERSION),
    openAt: num(env.TTC_OPEN_AT, DEFAULTS.openAt),
    workshopPriceId: env.TTC_WORKSHOP_PRICE_ID || null,
    termsUrl: env.TTC_TERMS_URL || DEFAULTS.termsUrl,
    consent: env.TTC_CONSENT ? env.TTC_CONSENT !== 'off' : DEFAULTS.consent,
    instalmentsEnabled: env.TTC_INSTALMENTS !== 'off',
    instalmentCount: num(env.TTC_INSTALMENT_COUNT, DEFAULTS.instalmentCount),
    instalmentTotalPence: num(env.TTC_INSTALMENT_TOTAL_PENCE, DEFAULTS.instalmentTotalPence),
    signingSecret: env.TTC_SIGNING_SECRET || null, // signs hold tokens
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

/**
 * Sales are closed by the emergency stop, or from the moment a new checkout (31-minute link) would
 * still be open at the close, so no checkout runs past it.
 */
function salesClosed(c, now = Math.floor(Date.now() / 1000)) {
  return Boolean(c.soldOut || now + c.holdMinutes * 60 > c.closeAt);
}

/**
 * Which key this host may use: the production site needs live mode and a live key; previews and
 * localhost need a test key. Returns a reason string, or '' when fine.
 */
function hostKeyProblem(host, key, c) {
  const live = /^(sk|rk)_live_/.test(key || '');
  if (c.productionHosts.includes(String(host || '').toLowerCase())) {
    return c.liveMode && live ? '' : 'production host needs TTC_LIVE_MODE=on and a live key';
  }
  return /^(sk|rk)_test_/.test(key || '') ? '' : 'preview or local host needs a test key';
}

/** Test keys always; live keys only with TTC_LIVE_MODE=on (an explicit go-live switch). */
function keyAllowed(key, c) {
  if (/^(sk|rk)_test_/.test(key || '')) return true;
  return Boolean(c.liveMode && /^(sk|rk)_live_/.test(key || ''));
}

const MESSAGES = {
  closed: (c) => `Bookings for Trade to Company are now closed. If you have any questions, email ${c.waitlistEmail}.`,
  // Only ever shown to the browser holding the signed hold token for that checkout (never by email alone).
  paid: (c) => `Your payment has gone through. Check your inbox for your confirmation, or email ${c.waitlistEmail}.`,
  unavailable: (c) => `Booking is temporarily unavailable. Please try again shortly or email ${c.waitlistEmail}.`,
  consent: () => 'Please tick to authorise the 3 monthly course payments from your card.',
  businessName: () => 'Please enter your business name (2 to 100 letters, numbers and simple punctuation).',
  confirmConsent: () => 'The payment wording has changed. Please tick it to continue.',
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
const normEmail = (e) => (typeof e === 'string' ? e.trim().toLowerCase() : ''); // JSON input can be any type

/**
 * Business name from the join form: trimmed, inner spaces collapsed, 2 to 100 characters of plain text
 * (letters and digits in any language plus & ' . , - ( ) / + and spaces). Returns '' if not acceptable.
 */
function cleanBusinessName(v) {
  if (typeof v !== 'string') return '';
  const t = v.normalize('NFC').replace(/\s+/g, ' ').trim().replace(/\u2019/g, "'");
  return /^[\p{L}\p{N}][\p{L}\p{N}\p{M} &'.,\-()\/+]{1,99}$/u.test(t) ? t : '';
}
const validEmail = (e) => typeof e === 'string' && e.length <= 254 && /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i.test(e);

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

/**
 * The 3-payment limit, said first: bold lead above the Pay button, and the start of the 3-payment
 * product's description on Stripe Checkout (Strategy wording, 17 Dec).
 */
function instalmentLimit(n) {
  return {
    lead: `**${n} payments in total, then it stops by itself.** Nothing is taken after payment ${n}.`,
    product: `${n} payments only. Ends automatically after payment ${n}.`,
  };
}

/** The extra line above Pay on the instalment checkout (Strategy wording). */
function instalmentLine(amounts, creditPence = DEFAULTS.creditPence) {
  const n = amounts.length;
  const total = amounts.reduce((a, b) => a + b, 0);
  const rest = amounts.slice(1);
  const restText = rest.every((x) => x === amounts[0]) ? `${NUMBER_WORDS[rest.length] || rest.length} monthly payments of ${pounds(amounts[0])}` : `then ${rest.map(pounds).join(', ')}`;
  return `${n}-payment plan: ${n} monthly payments of ${pounds(amounts[0])} (${pounds(total)} total; or ${pounds(amounts[0] - creditPence)} today with your ${pounds(creditPence)} workshop credit, then ${restText.replace(/^then /, '')}), charged automatically to your saved card.`;
}

/**
 * The 3-payment tick: ONE wording for everyone, so the page never reveals whether an email has a
 * workshop credit (the credit applies silently on Stripe's checkout page). The card is saved for these
 * course payments.
 */
function instalmentConsent(c) {
  const amounts = instalmentPlan(c).amounts;
  const what = amounts.every((x) => x === amounts[0]) ? `of ${pounds(amounts[0])}` : `(${amounts.map(pounds).join(', ')})`;
  return {
    id: `C2-monthly-${c.consentVersion}`,
    text: `I authorise Develop Coaching Pty Ltd to take my ${amounts.length} monthly course payments ${what} from this card. If you have a ${pounds(c.creditPence)} workshop credit, it comes off the first payment.`,
  };
}

/** Text, version id and a short SHA-256 under a key prefix (Stripe metadata values max 500 chars). */
function textMetadata(prefix, item) {
  if (!item || item.text.length > 500) throw new Error(`${prefix} wording missing or too long`);
  return { [`${prefix}_id`]: item.id, [`${prefix}_sha256`]: crypto.createHash('sha256').update(item.text, 'utf8').digest('hex').slice(0, 32), [`${prefix}_text`]: item.text };
}
// Words that mean the billing name is a business, not a person (then no first name is used).
const COMPANY_WORDS = /(^|[\s.,&(])(ltd|limited|llp|lp|plc|inc|incorporated|llc|pty|gmbh|co|corp|company|group|holdings|services|solutions|builders|building|construction|contractors|developments|trading|enterprises|partners|associates)\.?($|[\s.,)])/i;

/**
 * A first name for "Hi Sam" in emails, from the Stripe Checkout billing name. Plain letters only
 * (with ' or - inside), at most 30 characters, so it can never carry HTML or a link. Blank when the
 * name is missing, looks like a company, or is not a plain name. ALL CAPS or all lower case is
 * title-cased; anything else is kept as typed (McDonald, DeShawn).
 */
function firstNameFrom(billingName) {
  const full = String(billingName || '').normalize('NFC').replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim();
  if (!full || COMPANY_WORDS.test(full) || /[&\d@]/.test(full)) return '';
  const words = full.split(' ');
  const first = words.length > 1 && /^(mr|mrs|ms|miss|mx|dr)\.?$/i.test(words[0]) ? words[1] : words[0]; // "Dr Sam Lee" -> Sam
  if (first.length > 30 || !/^\p{L}[\p{L}\p{M}]*(?:['-]\p{L}[\p{L}\p{M}]*)*$/u.test(first)) return '';
  if (first !== first.toUpperCase() && first !== first.toLowerCase()) return first;
  return first.toLowerCase().replace(/(^|['-])(\p{L})/gu, (m, sep, ch) => sep + ch.toUpperCase());
}

/** What the buyer ticked (3-payment plan). */
const consentMetadata = (consent) => textMetadata('ttc_consent', consent);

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

/** Never let a key or signing secret reach a log or error (Stripe echoes part of a bad key). */
const redactSecrets = (text) => String(text).replace(/\b(sk|rk|pk)_(live|test)_[A-Za-z0-9_*]+/g, '$1_$2_[redacted]').replace(/\bwhsec_[A-Za-z0-9_*]+/g, 'whsec_[redacted]');

class StripeError extends Error {
  constructor(status, body) {
    const e = (body && body.error) || {};
    super(redactSecrets(`Stripe ${status}: ${e.message || 'error'}`));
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
    // A dry run cannot read back what it only pretended to create: such reads come back empty.
    if (opts.dryRun && /(^|[/=":,])dry_\d+/.test(`${path} ${JSON.stringify(params || {})}`)) {
      if (/\/dry_\d+/.test(path)) throw new StripeError(404, { error: { message: 'dry-run object', code: 'resource_missing' } });
      return { object: 'list', data: [], has_more: false };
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

/** Everything a new checkout needs, or an error (never a checkout on a missing or changed price). */
async function resolvePrices(stripe, c) {
  const full = await priceByLookup(stripe, c.fullLookupKey);
  const ok = full && full.unit_amount === c.fullPence && full.currency === 'gbp' && full.type === 'one_time';
  if (!ok) throw new Error('TTC prices missing or not as expected');
  return { full, instalments: c.instalmentsEnabled ? await resolveInstalments(stripe, c, instalmentPlan(c).amounts) : null };
}

/**
 * The monthly prices for these amounts. Fulfilment passes the amounts from the paid checkout, so a later
 * config change cannot strand a buyer, and needs no other price: an archived pay-in-full price must never
 * stop the 3-payment limit being attached.
 */
async function resolveInstalments(stripe, c, amounts) {
  const byAmount = {};
  for (const amount of new Set(amounts)) {
    const p = await priceByLookup(stripe, instalmentLookupKey(c, amount));
    if (!recurringGbp(p, amount, 'month')) throw new Error('TTC instalment price missing');
    // On the 3-payment product, or Checkout would not show "3 payments only" (re-run setup.js).
    if ((p.product && p.product.id) !== c.instalmentProductId && p.product !== c.instalmentProductId) throw new Error('TTC instalment price is not on the 3-payment product');
    byAmount[amount] = p;
  }
  return { amounts, byAmount };
}

/** TTC_TERMS_VERSION: a real calendar date YYYY-MM-DD, from the default to 2027-12-31; otherwise the default. */
function termsVersionFrom(value) {
  const v = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return DEFAULTS.termsVersion;
  const d = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) return DEFAULTS.termsVersion; // e.g. 2027-02-30
  return v >= DEFAULTS.termsVersion && v <= '2027-12-31' ? v : DEFAULTS.termsVersion; // typo guard: no year 2076
}

/**
 * TTC_BONUS_UNTIL: exactly 10 digits of Unix seconds, no later than the default; otherwise the default.
 * A date typo like 20270108 is ignored (not read as 1970); a valid past time ends the bonus at once.
 */
function bonusUntilFrom(value) {
  const t = /^[1-9]\d{9}$/.test(String(value || '').trim()) ? Number(String(value).trim()) : NaN; // 10 digits, no leading 0
  return Number.isInteger(t) && t > 0 && t <= DEFAULTS.bonusUntil ? t : DEFAULTS.bonusUntil;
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

/** Counts for ops (no limit applies). */
function placeState(sessions, now) {
  return { paid: sessions.filter(isPaid).length, holding: sessions.filter((s) => isHolding(s, now)).length };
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

/**
 * Idempotent: one single-use £45 code restricted to the buyer's TTC customer. If the code was used or
 * revoked, nothing new is minted unless opts.reissue (ops.js grant --reissue), which adds a suffixed code.
 */
async function grantWorkshopCredit(stripe, email, c, source = 'manual', opts = {}) {
  email = normEmail(email);
  if (!validEmail(email)) throw new Error('invalid email');
  const customer = await ensureCustomer(stripe, email, c);
  if (!customer.metadata.ttc_workshop_credit) {
    await stripe.post(`/customers/${customer.id}`, { metadata: { ttc_workshop_credit: c.cohort } });
  }
  const usable = await workshopCredit(stripe, customer.id, c);
  if (usable) return { email, customerId: customer.id, code: usable.code, created: false };
  const base = creditCode(customer.id, c);
  let code = base;
  for (let n = 2; (await stripe.get('/promotion_codes', { code, limit: 1 })).data[0]; n += 1) {
    if (!opts.reissue) return { email, customerId: customer.id, code: base, created: false, note: 'used or revoked; use --reissue to give a new one' };
    if (n > 20) throw new Error('too many re-issued codes');
    code = `${base}-${n}`;
  }
  await stripe.post('/promotion_codes', {
    coupon: c.couponId, code, customer: customer.id, max_redemptions: 1,
    metadata: { ttc_cohort: c.cohort, source },
  }, `ttc-credit-${code}`);
  return { email, customerId: customer.id, code, created: true };
}

/**
 * Workshop refunded: switch off any unused £45 code for that email. `used` lists codes already spent on a
 * course payment (nothing to switch off: ops decides).
 */
async function revokeWorkshopCredit(stripe, email, c) {
  email = normEmail(email);
  if (!validEmail(email)) throw new Error('invalid email');
  let revoked = 0;
  const used = [];
  for (const cus of await findTtcCustomers(stripe, email, c)) {
    // Not only active codes: Stripe switches a code off once it is fully redeemed.
    const res = await stripe.get('/promotion_codes', { customer: cus.id, coupon: c.couponId, limit: 100 });
    for (const p of res.data) {
      if (p.times_redeemed >= (p.max_redemptions || 1)) { used.push(p); continue; }
      if (!p.active) continue;
      await stripe.post(`/promotion_codes/${p.id}`, { active: false, metadata: { revoked: 'workshop_refund' } });
      revoked += 1;
    }
  }
  return { email, revoked, used };
}

const sessionEmail = (s) => (s.customer_details && s.customer_details.email) || s.customer_email || '';
const hasPrice = (s, priceId) => ((s.line_items && s.line_items.data) || []).some((li) => li.price && li.price.id === priceId);

/** Every paid checkout for the workshop price gets a credit (backfill; the webhook does it live). */
/** True when every successful charge behind a paid checkout has been refunded in full. */
async function fullyRefunded(stripe, s) {
  const pi = typeof s.payment_intent === 'string' ? s.payment_intent : s.payment_intent && s.payment_intent.id;
  if (!pi) return false;
  const charges = (await stripe.get('/charges', { payment_intent: pi, limit: 10 })).data.filter((ch) => ch.status !== 'failed' && ch.paid !== false);
  return charges.length > 0 && charges.every((ch) => ch.refunded === true || ch.amount_refunded >= ch.amount);
}

/**
 * Workshop buyers since a time, one entry per email (oldest ticket first). Skips free (£0) checkouts
 * and tickets already refunded in full, so a backfill never credits someone who has had their money back.
 */
async function workshopBuyers(stripe, workshopPriceId, since) {
  const sessions = await stripe.listAll('/checkout/sessions', { status: 'complete', created: { gte: since }, expand: ['data.line_items'] }, { maxPages: 100 });
  const seen = new Set();
  const buyers = [];
  const skipped = { free: 0, refunded: 0, repeat: 0 };
  for (const s of sessions.sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1))) {
    if (!isPaid(s) || !hasPrice(s, workshopPriceId) || !sessionEmail(s)) continue;
    if (!(s.amount_total > 0)) { skipped.free += 1; continue; }
    if (await fullyRefunded(stripe, s)) { skipped.refunded += 1; continue; }
    const email = normEmail(sessionEmail(s));
    if (seen.has(email)) { skipped.repeat += 1; continue; }
    seen.add(email);
    buyers.push({ email, sessionId: s.id });
  }
  return { buyers, skipped };
}

async function grantCreditsFromWorkshopSales(stripe, c, workshopPriceId, since) {
  const { buyers } = await workshopBuyers(stripe, workshopPriceId, since);
  const results = [];
  for (const b of buyers) results.push(await grantWorkshopCredit(stripe, b.email, c, `workshop_session:${b.sessionId}`));
  return results;
}

// ---------- bot check ----------

// Cloudflare's documented test secrets: always-pass and always-fail. With these, no network call is made,
// so local and CI tests run offline. Refused alongside a live Stripe key.
const TURNSTILE_TEST_PASS = '1x0000000000000000000000000000000AA';
const TURNSTILE_TEST_FAIL = '2x0000000000000000000000000000000AA';

async function verifyTurnstile(token, ip, secret, fetchImpl = globalThis.fetch, allowedHosts = null, expectedAction = null) {
  if (typeof token !== 'string' || !token || token.length > 2048) return false;
  if (secret === TURNSTILE_TEST_PASS) return true;
  if (secret === TURNSTILE_TEST_FAIL) return false;
  const body = new URLSearchParams({ secret, response: token, ...(ip ? { remoteip: ip } : {}) });
  try {
    const res = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body, signal: AbortSignal.timeout(8000) });
    const json = await res.json();
    if (json.success !== true) return false;
    // The token must have been issued on our own site for this form (fail closed if Cloudflare omits either).
    if (allowedHosts && !(json.hostname && allowedHosts.includes(String(json.hostname).toLowerCase()))) return false;
    if (expectedAction && json.action !== expectedAction) return false;
    return true;
  } catch { return false; }
}

const attemptTag = (attemptId, c) => hmac(c.signingSecret || 'ttc', `attempt:${attemptId}`).slice(0, 24);

/**
 * Hold token: proof that a browser started a given checkout. Returned to that browser only, sent back
 * on its next submit. Without it, a request can never reuse, replace or learn about an existing checkout.
 */
function holdToken(sessionId, customerId, c) {
  return `${sessionId}.${hmac(c.signingSecret, `hold:${sessionId}:${customerId}`).slice(0, 32)}`;
}
function checkHoldToken(token, customerId, c) {
  if (typeof token !== 'string' || token.length > 200 || !c.signingSecret) return null;
  const dot = token.lastIndexOf('.');
  const sessionId = token.slice(0, dot);
  if (dot < 1 || !/^cs_[A-Za-z0-9_]{6,120}$/.test(sessionId)) return null;
  return safeEqual(token, holdToken(sessionId, customerId, c)) ? sessionId : null;
}

// ---------- checkout ----------

/**
 * Returns { status: 'ok', url, holdToken }, { status: 'confirm_consent', consentId, consentText, message }
 * or { status: 'closed' | 'paid' | 'invalid' | 'unavailable', message }.
 * 'paid' only for the browser holding that checkout's hold token.
 * input.clock() gives the current Unix time (injectable for tests).
 */
async function startCheckout(stripe, input, c = config()) {
  const clock = input.clock || (() => (input.now != null ? input.now : Math.floor(Date.now() / 1000)));
  const email = normEmail(input.email);
  const plan = input.plan;
  const plans = c.instalmentsEnabled ? ['full', 'monthly'] : ['full'];
  if (!validEmail(email) || !plans.includes(plan) || !/^[a-zA-Z0-9-]{16,80}$/.test(input.attemptId || '')) {
    return { status: 'invalid', message: 'Please check your email address and try again.' };
  }
  // Collected once, on the join form (Stripe's page does not ask again).
  const businessName = cleanBusinessName(input.businessName);
  if (!businessName) return { status: 'invalid', message: MESSAGES.businessName(c) };
  // Pay in full: no tick (Stripe's terms box only). 3 payments: the card-authorisation tick is required,
  // and must be the current wording. Checked before the email is even looked up, so the answer is the
  // same for everyone.
  const consent = plan === 'monthly' ? instalmentConsent(c) : null;
  if (consent && input.paymentConsent !== true) return { status: 'invalid', message: MESSAGES.consent(c) };
  if (consent && input.consentId !== consent.id) {
    return { status: 'confirm_consent', consentId: consent.id, consentText: consent.text, message: MESSAGES.confirmConsent(c) };
  }
  if (salesClosed(c, clock())) return { status: 'closed', message: MESSAGES.closed(c) };
  const prices = await resolvePrices(stripe, c);
  const t0 = clock();

  // The email is not verified, so the answer never depends on whether it already has a booking or an
  // open checkout (no enumeration), and other people's checkouts are never touched. Only the browser
  // that started a checkout (valid hold token) can get it back or replace it.
  const customer = await ensureCustomer(stripe, email, c);
  const provenId = checkHoldToken(input.holdToken, customer.id, c);
  const found = provenId ? await stripe.getOrNull(`/checkout/sessions/${provenId}`) : null;
  const own = found && found.customer === customer.id && isTtc(found, c) ? found : null;
  if (own && isPaid(own)) return { status: 'paid', message: MESSAGES.paid(c) };
  const myHold = own && isHolding(own, t0) ? own : null;
  const credit = await workshopCredit(stripe, customer.id, c);
  // Back button, double click or second tab of the same browser: hand back the same checkout, unless the
  // £45 credit has changed since it was made (granted or revoked by ops), when a fresh one is needed.
  if (myHold && myHold.metadata.ttc_plan === plan && myHold.url && myHold.expires_at - t0 >= c.reuseHoldSeconds
    && (myHold.metadata.ttc_credit || '') === (credit ? credit.id : '')) {
    return { status: 'ok', url: myHold.url, sessionId: myHold.id, holdToken: input.holdToken, reused: true };
  }
  if (myHold && (await expireQuietly(stripe, myHold.id)) === 'complete') return { status: 'paid', message: MESSAGES.paid(c) };

  const meta = {
    ttc_cohort: c.cohort, ttc_plan: plan, ttc_terms_version: c.termsVersion,
    ...textMetadata('ttc_card_notice', c.cardNotice), ...(consent ? consentMetadata(consent) : {}),
    ttc_business_name: businessName,
    ttc_attempt: attemptTag(input.attemptId, c), ttc_credit: credit ? credit.id : '', ...cleanAttribution(input.attribution),
  };
  const firstPrice = plan === 'full' ? prices.full : prices.instalments.byAmount[prices.instalments.amounts[0]];
  const params = {
    customer: customer.id,
    client_reference_id: `ttc-${c.cohort}`,
    line_items: [{ price: firstPrice.id, quantity: 1 }],
    payment_method_types: ['card'],
    // value = what this buyer pays today in pounds (after any £45 credit), for purchase tracking only.
    success_url: `${c.siteOrigin}/trade-to-company-welcome/?plan=${plan}&value=${((firstPrice.unit_amount - (credit ? c.creditPence : 0)) / 100).toFixed(2)}&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${c.siteOrigin}/trade-to-company/`,
    metadata: meta,
    custom_text: {
      submit: { message: plan === 'monthly' ? `${instalmentLimit(prices.instalments.amounts.length).lead} ${instalmentLine(prices.instalments.amounts, c.creditPence)} ${c.cardNotice.text}` : c.cardNotice.text },
      ...(c.consent ? { terms_of_service_acceptance: { message: c.consentText.replace('{TERMS_URL}', c.termsUrl) } } : {}),
    },
    ...(c.consent ? { consent_collection: { terms_of_service: 'required' } } : {}),
    ...(credit ? { discounts: [{ promotion_code: credit.id }] } : {}),
  };
  if (plan === 'full') {
    params.mode = 'payment';
    params.payment_intent_data = { setup_future_usage: 'off_session', metadata: meta }; // card saved for a later one-tap opt-in
    params.invoice_creation = { enabled: true, invoice_data: { metadata: meta, custom_fields: [{ name: 'Seller', value: c.sellerName }, { name: 'Business', value: businessName }], footer: `Seller: ${c.sellerName}. Questions: ${c.waitlistEmail}` } };
  } else {
    params.mode = 'subscription';
    params.metadata = { ...meta, ttc_instalments: prices.instalments.amounts.join(',') };
    params.subscription_data = { metadata: { ...meta, ttc_role: 'course_instalments', ttc_instalments: prices.instalments.amounts.join(',') } };
  }
  params.expires_at = clock() + c.holdMinutes * 60; // fresh, just before the create call

  let session;
  try {
    session = await stripe.post('/checkout/sessions', params, `ttc-${c.cohort}-${plan}-${input.attemptId}`);
  } catch (e) {
    if (e.type !== 'idempotency_error') throw e;
    // The same attempt was already sent with slightly different timing: return that checkout if it is still open.
    // Only the checkout made by this exact attempt, never another open checkout for the same email.
    const open = await stripe.listAll('/checkout/sessions', { customer: customer.id, status: 'open' }, { maxPages: 5 });
    const again = open.find((s) => isTtc(s, c) && s.metadata.ttc_attempt === meta.ttc_attempt && isHolding(s, clock()) && s.url);
    return again ? { status: 'ok', url: again.url, sessionId: again.id, holdToken: holdToken(again.id, customer.id, c), reused: true } : { status: 'unavailable', message: MESSAGES.unavailable(c) };
  }

  return { status: 'ok', url: session.url, sessionId: session.id, holdToken: holdToken(session.id, customer.id, c), credit: Boolean(credit) };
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

async function fulfil(stripe, sessionId, c = config(), opts = {}) {
  const s = await stripe.get(`/checkout/sessions/${sessionId}`, { expand: ['payment_intent', 'subscription'] });
  if (!isTtc(s, c)) return { sessionId, outcome: 'ignored_not_ttc' };
  if (!isPaid(s)) return { sessionId, outcome: 'ignored_unpaid' };
  const customerId = typeof s.customer === 'string' ? s.customer : s.customer.id;
  const amounts = s.mode === 'subscription' ? String(s.metadata.ttc_instalments || '').split(',').filter(Boolean).map(Number) : null;
  if (amounts && !(amounts.length && amounts.every((a) => Number.isInteger(a) && a > 0))) throw new Error('instalment checkout without its payment plan');
  const email = sessionEmail(s);
  const result = { sessionId, customer: customerId, plan: s.metadata.ttc_plan, outcome: 'fulfilled' };

  // 1. Instalments stop after the agreed number of payments (before anything else can fail). A
  //    subscription that has already ended (all 3 paid, refunded or held) is left alone: Stripe has
  //    detached its schedule and refuses to make a new one.
  const sub = s.mode === 'subscription' ? s.subscription : null;
  const subLive = Boolean(sub && !['canceled', 'incomplete_expired'].includes(sub.status));
  if (sub) {
    let scheduleId = typeof sub.schedule === 'string' ? sub.schedule : sub.schedule && sub.schedule.id;
    if (subLive && !scheduleId) {
      if (opts.dryRun) (opts.log || console.log)(`WOULD POST /v1/subscription_schedules from_subscription=${sub.id}`);
      else scheduleId = (await stripe.post('/subscription_schedules', { from_subscription: sub.id }, `ttc-sched-${sub.id}`)).id;
    }
    if (subLive && scheduleId) {
      const sched = await stripe.get(`/subscription_schedules/${scheduleId}`);
      if (!(sched.metadata && sched.metadata.ttc_role === 'course_instalments') && !['canceled', 'completed', 'released'].includes(sched.status)) {
        // Prices are looked up only when the limit still has to be written, so archiving them after sales
        // close never breaks the daily check for plans that already have it.
        const instalments = await resolveInstalments(stripe, c, amounts);
        const limit = {
          end_behavior: 'cancel', proration_behavior: 'none',
          metadata: { ttc_cohort: c.cohort, ttc_role: 'course_instalments' },
          phases: schedulePhases(instalments, sched.phases[0].start_date, c),
        };
        if (opts.dryRun) (opts.log || console.log)(`WOULD POST /v1/subscription_schedules/${scheduleId} (3-payment limit)`);
        else await stripe.post(`/subscription_schedules/${scheduleId}`, limit, `ttc-sched-update-${scheduleId}`);
      }
    }
    result.scheduleId = scheduleId || null;
  }

  // A held (duplicate) payment: later instalments stopped (repeated on every retry until it works), ops refunds.
  // Ops alerts from fulfilment are sent once: stamped on the payment (pay in full) or the instalment
  // subscription, so the daily check re-running fulfilment does not re-alert every morning.
  const pi = s.mode === 'payment' && s.payment_intent && typeof s.payment_intent === 'object' ? s.payment_intent : null;
  const stampTarget = pi ? { path: `/payment_intents/${pi.id}`, meta: { ...(pi.metadata || {}) } } : (sub ? { path: `/subscriptions/${sub.id}`, meta: { ...(sub.metadata || {}) } } : null);
  const alertOnce = async (reason, payload) => {
    const done = String((stampTarget && stampTarget.meta.ttc_alerted) || '').split(',').filter(Boolean);
    if (done.includes(reason)) return false;
    await notify(payload, c, opts);
    if (stampTarget && !opts.dryRun) {
      stampTarget.meta.ttc_alerted = [...done, reason].join(',');
      await stripe.post(stampTarget.path, { metadata: { ttc_alerted: stampTarget.meta.ttc_alerted } }).catch((e) => { if (e.status !== 400 && e.status !== 404) throw e; });
    }
    return true;
  };
  const hold = async (outcome, event, reason) => {
    if (subLive) await stopInstalments(stripe, sub.id, result.scheduleId, reason, opts);
    await alertOnce(reason, notificationPayload(event, c, { email, sessionId: s.id, reason, amountPaidPence: s.amount_total, plan: s.metadata.ttc_plan }));
    return { ...result, outcome };
  };

  // 2. One booking per email: the buyer's TTC customer records which checkout booked.
  const cus = await stripe.get(`/customers/${customerId}`);
  const m = cus.metadata || {};
  if (m.ttc_placed_session && m.ttc_placed_session !== s.id) {
    // A second paid booking for the same email (the join page cannot refuse it without revealing that
    // the email is booked). Hold it for a refund.
    return hold('duplicate_held', 'needs_attention', 'duplicate_booking');
  }
  if (m.ttc_placed_session !== s.id) {
    // Same-instant payments for one email: the earliest-created paid checkout wins, decided the same
    // way by every delivery, before anything is written.
    const paid = (await stripe.listAll('/checkout/sessions', { customer: customerId, status: 'complete' }, { maxPages: 5 })).filter((x) => isTtc(x, c) && isPaid(x));
    if (!paid.some((x) => x.id === s.id)) paid.push(s);
    if (paid.sort(byCreated)[0].id !== s.id) return hold('duplicate_held', 'needs_attention', 'duplicate_booking');
  }
  if (m.ttc_placed_session !== s.id && !opts.dryRun) {
    await stripe.post(`/customers/${customerId}`, { metadata: { ttc_placed_session: s.id, ttc_placed_at: String(Date.now()) } });
    // Two payments for one email landing together: the last write wins, and the other is held.
    const after = await stripe.get(`/customers/${customerId}`);
    if (after.metadata && after.metadata.ttc_placed_session !== s.id) return hold('duplicate_held', 'needs_attention', 'duplicate_booking');
  }

  // 3. Saved card as the TTC customer's default (for a later one-tap opt-in; nothing is charged now),
  //    and the business name for the course team.
  let pmId = s.mode === 'payment' ? s.payment_intent && s.payment_intent.payment_method : s.subscription && s.subscription.default_payment_method;
  if (pmId && typeof pmId === 'object') pmId = pmId.id;
  // Written only from a paid checkout (never at checkout start, where the email is unverified), so nobody
  // can change a booked buyer's details by typing their email.
  const businessName = cleanBusinessName(s.metadata.ttc_business_name);
  const firstName = firstNameFrom(s.customer_details && s.customer_details.name);
  const invoiceFields = [{ name: 'Seller', value: c.sellerName }, ...(businessName ? [{ name: 'Business', value: businessName }] : [])];
  const inv = cus.invoice_settings || {};
  const fieldsChanged = JSON.stringify(inv.custom_fields || []) !== JSON.stringify(invoiceFields);
  const update = {
    ...((pmId && inv.default_payment_method !== pmId) || fieldsChanged ? { invoice_settings: {
      ...(pmId ? { default_payment_method: pmId } : {}),
      custom_fields: invoiceFields, // later instalment invoices show the business too
    } } : {}),
  };
  const meta = {
    ...(businessName && m.business_name !== businessName ? { business_name: businessName } : {}),
    // Kept for later emails (failed payments); a blank result never wipes a name stored earlier.
    ...(firstName && m.ttc_first_name !== firstName ? { ttc_first_name: firstName } : {}),
  };
  if (Object.keys(meta).length) update.metadata = meta;
  if (Object.keys(update).length && !opts.dryRun) await stripe.post(`/customers/${customerId}`, update);
  if (!pmId) {
    // Booking stands, but there is no saved card for the later opt-in (or for payments 2 and 3).
    await alertOnce('no_saved_card', notificationPayload('needs_attention', c, { email, sessionId: s.id, reason: 'no_saved_card', plan: s.metadata.ttc_plan }));
    result.warning = 'no_saved_card';
  }

  // 4. Confirmation email (once). The payload carries an idempotency key so the email tool drops a
  //    repeat if two deliveries race.
  if (m.ttc_confirmation_sent !== s.id) {
    const pm = pmId ? await stripe.getOrNull(`/payment_methods/${pmId}`) : null;
    await notify(notificationPayload('purchase_confirmed', c, {
      email, businessName, firstName: firstName || firstNameFrom(m.ttc_first_name), sessionId: s.id, plan: s.metadata.ttc_plan, amountPaidPence: s.amount_total,
      // Stripe's own creation time of the checkout, never the webhook's arrival, so a late retry keeps the bonus.
      bonusEligible: Number.isInteger(s.created) && s.created > 0 && s.created <= c.bonusUntil, // malformed: no
      cardLast4: (pm && pm.card && pm.card.last4) || '', instalments: amounts,
    }), c, opts);
    if (!opts.dryRun) await stripe.post(`/customers/${customerId}`, { metadata: { ttc_confirmation_sent: s.id } });
    result.confirmation = opts.dryRun ? 'dry_run' : 'sent';
  } else {
    result.confirmation = 'already_sent';
  }
  return result;
}

// ---------- notifications (email tool hand-off) ----------
// One JSON shape posted to TTC_NOTIFY_WEBHOOK_URL (planned: a FlowBuild inbound webhook sending from
// hello@). Buyer event: purchase_confirmed. Ops event: needs_attention (duplicate booking).
// idempotency_key lets the tool ignore repeats.

function notificationPayload(event, c, x) {
  return {
    event,
    idempotency_key: `${event}:${x.keyId || x.sessionId}${x.reason ? `:${x.reason}` : ''}`,
    cohort: c.cohort, email: x.email || '', first_name: x.firstName || '', business_name: x.businessName || '',
    // Welcome email only: "yes" when Stripe created the checkout at or before the bonus deadline.
    ...(event === 'purchase_confirmed' ? { bonus_eligible: x.bonusEligible === true ? 'yes' : 'no' } : {}),
    seller: c.sellerName, terms_url: c.termsUrl, terms_version: c.termsVersion,
    plan: x.plan || '', reason: x.reason || '',
    amount_paid_gbp: x.amountPaidPence != null ? (x.amountPaidPence / 100).toFixed(2) : '',
    instalments_gbp: x.instalments ? x.instalments.map((a) => (a / 100).toFixed(2)).join(',') : '',
    card_last4: x.cardLast4 || '',
    amount_due_gbp: x.amountDuePence != null ? (x.amountDuePence / 100).toFixed(2) : '',
    pay_link: x.payLink || '', next_retry: x.nextRetry ? new Date(x.nextRetry * 1000).toISOString() : '',
    paid_instalments: x.paidCount != null ? String(x.paidCount) : '', details: x.details || '',
    contact_email: c.waitlistEmail, stripe_session: x.sessionId || '', stripe_ref: x.keyId || '',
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

const isTtcInstalments = (sub, c) => Boolean(sub && sub.metadata && sub.metadata.ttc_role === 'course_instalments' && sub.metadata.ttc_cohort === c.cohort);
const subId = (x) => (x && typeof x === 'object' ? x.id : x) || null;

/** The buyer behind a 3-payment plan: email and business name from their TTC customer record. */
async function buyerOf(stripe, sub) {
  const cus = await stripe.getOrNull(`/customers/${subId(sub.customer)}`);
  return {
    email: (cus && cus.email) || '',
    businessName: (cus && cus.metadata && cus.metadata.business_name) || sub.metadata.ttc_business_name || '',
    firstName: firstNameFrom(cus && cus.metadata && cus.metadata.ttc_first_name), // re-checked, never trusted as stored
  };
}

/**
 * Stops a 3-payment plan for good (held duplicate, buy-back refund): marks why, then cancels its
 * schedule (or the subscription if no schedule is attached yet). Safe to repeat.
 */
async function stopInstalments(stripe, id, scheduleId, reason, opts = {}) {
  if (opts.dryRun) { (opts.log || console.log)(`WOULD STOP instalments ${id} (${reason})`); return 'dry_run'; }
  const quiet = (e) => { if (e.status !== 400 && e.status !== 404) throw e; };
  // Fail closed: if the reason cannot be recorded, stop here so the webhook retries (only a missing
  // subscription is fine: there is nothing left to charge).
  await stripe.post(`/subscriptions/${id}`, { metadata: { ttc_stopped: reason } }).catch((e) => { if (e.status !== 404) throw e; });
  try {
    if (scheduleId) await stripe.post(`/subscription_schedules/${scheduleId}/cancel`, { invoice_now: false, prorate: false });
    else await stripe.del(`/subscriptions/${id}`);
  } catch (e) {
    if (e.status !== 400 && e.status !== 404) throw e;
    if (e.status === 404 && !scheduleId) return 'stopped'; // the subscription itself is gone
    // The schedule was refused or not found (released or ended meanwhile): check the subscription itself.
    const now = await stripe.getOrNull(`/subscriptions/${id}`);
    if (now && now.status !== 'canceled') {
      await stripe.del(`/subscriptions/${id}`).catch(quiet);
      const after = await stripe.getOrNull(`/subscriptions/${id}`);
      if (after && after.status !== 'canceled') throw e;
    }
  }
  return 'stopped';
}

const SUB_ID = /^sub_[A-Za-z0-9]+$/;
/** A buy-back only ever touches one named subscription: never an account-wide list (CostTracker shares it). */
function requireSubId(id) {
  if (typeof id !== 'string' || !SUB_ID.test(id)) throw new Error('buy-back: refused, not a subscription id');
  return id;
}
const ownInvoice = (inv, subscriptionId) => Boolean(inv && subId(inv.subscription) === subscriptionId);
/** Short per-item metadata key (max 40 chars), so concurrent webhooks never overwrite each other. */
const stampKey = (prefix, value) => `${prefix}_${crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16)}`;

/**
 * Buy-back: void this plan's open or uncollectible invoices (an old pay link can then never take money)
 * and switch off automatic charging on its draft invoices (a subscription's draft cannot be deleted).
 * No idempotency key on /void: Stripe would replay a 400 for 24 hours. A 400 is re-checked: void or
 * paid since (a payment won the race) is fine and not counted; still open means retry (webhook 500).
 */
async function voidOpenInvoices(stripe, subscriptionId, opts = {}) {
  requireSubId(subscriptionId);
  const log = opts.log || console.log;
  let voided = 0;
  let paused = 0;
  // Drafts FIRST: one that finalises (draft to open) during this pass is then voided by the open pass below.
  for (const inv of await stripe.listAll('/invoices', { subscription: subscriptionId, status: 'draft' }, { maxPages: 2 })) {
    if (!ownInvoice(inv, subscriptionId) || inv.status !== 'draft' || inv.auto_advance === false) continue;
    if (opts.dryRun) { log(`WOULD POST /v1/invoices/${inv.id} auto_advance=false`); paused += 1; continue; }
    try {
      await stripe.post(`/invoices/${inv.id}`, { auto_advance: false });
      paused += 1;
    } catch (e) {
      if (e.status !== 400) throw e;
      const now = await stripe.get(`/invoices/${inv.id}`);
      if (now.status === 'draft') throw e; // still a draft that could charge: fail so Stripe retries
    }
  }
  for (const status of ['open', 'uncollectible']) {
    for (const inv of await stripe.listAll('/invoices', { subscription: subscriptionId, status }, { maxPages: 2 })) {
      if (!ownInvoice(inv, subscriptionId) || !['open', 'uncollectible'].includes(inv.status)) continue;
      if (opts.dryRun) { log(`WOULD POST /v1/invoices/${inv.id}/void`); voided += 1; continue; }
      try {
        await stripe.post(`/invoices/${inv.id}/void`, {});
        voided += 1;
      } catch (e) {
        if (e.status !== 400) throw e;
        const now = await stripe.get(`/invoices/${inv.id}`);
        if (!['void', 'paid'].includes(now.status)) throw e; // still payable: fail so Stripe retries the webhook
      }
    }
  }
  return { voided, paused };
}

/**
 * For ops: "paid N, refunded M, voided K" for one plan, plus every paid instalment still NOT refunded
 * and every invoice still open, uncollectible or draft.
 */
async function buybackTally(stripe, subscriptionId) {
  requireSubId(subscriptionId);
  const invoices = (await stripe.listAll('/invoices', { subscription: subscriptionId }, { maxPages: 2 })).filter((i) => ownInvoice(i, subscriptionId));
  const paid = invoices.filter((i) => i.status === 'paid' && i.amount_paid > 0);
  const notRefunded = [];
  for (const inv of paid) {
    const ch = inv.charge ? await stripe.getOrNull(`/charges/${subId(inv.charge)}`) : null;
    if (!(ch && (ch.refunded === true || ch.amount_refunded >= ch.amount))) notRefunded.push(inv);
  }
  const voided = invoices.filter((i) => i.status === 'void').length;
  const left = invoices.filter((i) => ['open', 'uncollectible', 'draft'].includes(i.status));
  const day = (t) => new Date(t * 1000).toISOString().slice(0, 10);
  const paidOn = (i) => (i.status_transitions && i.status_transitions.paid_at) || i.created;
  let text = `paid ${paid.length}, refunded ${paid.length - notRefunded.length}, voided ${voided}.`;
  text += notRefunded.length
    ? ` STILL NOT REFUNDED: ${notRefunded.map((i) => `${pounds(i.amount_paid)} paid ${day(paidOn(i))} (${i.id})`).join('; ')}. Refund ${notRefunded.length > 1 ? 'these' : 'it'} in full too.`
    : ' Every paid instalment is refunded.';
  if (left.length) text += ` INVOICE STILL OPEN OR DRAFT: ${left.map((i) => `${pounds(i.amount_due)} (${i.id}, ${i.status})`).join('; ')}. Check it in the Dashboard: it must not be paid; void it if it is open.`;
  return { paid: paid.length, refunded: paid.length - notRefunded.length, voided, notRefunded: notRefunded.length, left: left.length, text };
}

/**
 * Webhook charge.refunded. A TTC instalment charge refunded IN FULL is a buy-back (until the end of
 * Wed 27 Jan 2027): the first one stops the remaining payments; every pass voids open invoices and
 * pauses drafts; each full refund then tells ops once ("paid N, refunded M, voided K", anything still
 * not refunded or still open). A plan cancelled by hand first is handled the same way. Only a held
 * duplicate (stopped for another reason) and a completed plan with nothing open stay quiet.
 * A partial refund changes nothing but says so plainly, once. A workshop ticket: its unused £45 code
 * is revoked; if that code was already spent on the course, ops is told once (the buyer has the £45 twice).
 * The charge is re-read at our pinned API version (event payloads follow the endpoint's).
 */
async function onChargeRefunded(stripe, chargeSnap, c, workshopPriceId, opts = {}) {
  if (!chargeSnap || !chargeSnap.id) return 'ignored';
  const charge = await stripe.get(`/charges/${chargeSnap.id}`);
  if (!charge.refunded) {
    // A partial refund never stops a plan; on a live TTC plan, ops is told once so nobody assumes it did.
    if (charge.amount_refunded > 0 && charge.invoice) {
      const pinv = await stripe.get(`/invoices/${subId(charge.invoice)}`);
      const psub = pinv.subscription ? await stripe.getOrNull(`/subscriptions/${subId(pinv.subscription)}`) : null;
      if (isTtcInstalments(psub, c)) {
        if (psub.status === 'canceled') return 'partial_refund_ended_plan'; // nothing left to run: no warning
        const k = stampKey('ttc_pr', `${charge.id}:${charge.amount_refunded}`);
        if (psub.metadata[k]) return 'partial_refund_alerted';
        await notify(notificationPayload('needs_attention', c, { ...(await buyerOf(stripe, psub)), keyId: `${charge.id}-${charge.amount_refunded}`, reason: 'partial_refund_no_change', amountPaidPence: charge.amount_refunded, plan: 'monthly', details: 'partial refund: plan NOT stopped, remaining payments may still run. For a buy-back, refund every paid payment in full.' }), c, opts);
        if (!opts.dryRun) await stripe.post(`/subscriptions/${psub.id}`, { metadata: { [k]: String(Math.floor(Date.now() / 1000)) } });
        return 'partial_refund_alerted';
      }
    }
    return 'ignored';
  }
  if (charge.invoice) {
    const inv = await stripe.get(`/invoices/${subId(charge.invoice)}`);
    const sub = inv.subscription ? await stripe.getOrNull(`/subscriptions/${subId(inv.subscription)}`) : null;
    if (isTtcInstalments(sub, c)) {
      requireSubId(sub.id);
      // A held duplicate (stopped for another reason) is refunded by design: nothing to tell.
      if (sub.metadata.ttc_stopped && sub.metadata.ttc_stopped !== 'refund') return 'already_stopped';
      const firstStop = sub.status !== 'canceled';
      if (!firstStop && !sub.metadata.ttc_stopped) {
        // Cancelled another way: a completed plan with nothing open stays quiet (a goodwill refund later).
        const expected = String(sub.metadata.ttc_instalments || '').split(',').filter(Boolean).length || c.instalmentCount;
        const all = (await stripe.listAll('/invoices', { subscription: sub.id }, { maxPages: 2 })).filter((i) => ownInvoice(i, sub.id));
        const paidCount = all.filter((i) => i.status === 'paid' && i.amount_paid > 0).length;
        if (paidCount >= expected && !all.some((i) => ['open', 'uncollectible', 'draft'].includes(i.status))) return 'already_stopped';
        // From here it is a buy-back: record that first, so a retry after a racing payment still alerts ops.
        if (!opts.dryRun) await stripe.post(`/subscriptions/${sub.id}`, { metadata: { ttc_stopped: 'refund' } });
      }
      if (firstStop) await stopInstalments(stripe, sub.id, subId(sub.schedule), 'refund', opts);
      await voidOpenInvoices(stripe, sub.id, opts); // every pass, so a failed or racing earlier pass is finished
      const k = stampKey('ttc_bb', charge.id); // one key per refunded charge: no lost update between webhooks
      if (!sub.metadata[k]) {
        const tally = await buybackTally(stripe, sub.id);
        await notify(notificationPayload('needs_attention', c, { ...(await buyerOf(stripe, sub)), keyId: charge.id, reason: 'buyback_refund', amountPaidPence: charge.amount, plan: 'monthly', paidCount: tally.paid, details: tally.text }), c, opts);
        // Stamped after the alert (a failed send is retried); a cancelled subscription still takes metadata.
        if (!opts.dryRun) await stripe.post(`/subscriptions/${sub.id}`, { metadata: { [k]: String(Math.floor(Date.now() / 1000)) } });
      }
      return firstStop ? 'instalments_stopped' : 'already_stopped';
    }
  }
  const pi = subId(charge.payment_intent);
  if (!pi || !workshopPriceId) return 'ignored';
  const res = await stripe.get('/checkout/sessions', { payment_intent: pi, expand: ['data.line_items'], limit: 1 });
  const s = res.data[0];
  if (!s || !hasPrice(s, workshopPriceId) || !sessionEmail(s)) return 'ignored';
  const r = await revokeWorkshopCredit(stripe, sessionEmail(s), c);
  if (r.revoked) return 'credit_revoked';
  if (!r.used.length) return 'no_unused_credit';
  const spent = r.used[0];
  const k = stampKey('ttc_wr', charge.id); // once per refunded ticket, stamped after the alert so a failed send is retried
  if (!(spent.metadata && spent.metadata[k])) {
    await notify(notificationPayload('needs_attention', c, { email: r.email, keyId: charge.id, reason: 'workshop_refund_credit_used', amountPaidPence: charge.amount, details: `workshop ticket refunded, but its ${pounds(c.creditPence)} credit was already used on a course payment. Check whether the course payment was refunded too; nothing has been changed automatically.` }), c, opts);
    if (!opts.dryRun) await stripe.post(`/promotion_codes/${spent.id}`, { metadata: { [k]: String(Math.floor(Date.now() / 1000)) } });
  }
  return 'credit_already_used';
}

/**
 * Webhook invoice.payment_failed on a TTC 3-payment plan (and the daily check, as a backstop). The
 * shared account's settings retry a failed card up to 4 times in about 3 weeks and then leave the
 * plan PAST DUE: it is not cancelled, the unpaid invoice stays open and the remaining payments still
 * fall due. So there are two moments, each told once per invoice however often Stripe retries or
 * redelivers the event (the invoice is stamped after each send; a failed send is not stamped):
 * 1. the first failure: ops alert plus one buyer email with Stripe's page to pay with another card;
 * 2. no automatic retry left (next_payment_attempt is empty): a second ops alert, so a person
 *    contacts the buyer and decides whether to pause access or stop the plan. Nothing is stopped
 *    automatically: a buyer who pays late through the link keeps the plan.
 */
async function onInvoicePaymentFailed(stripe, invoiceSnap, c, opts = {}) {
  if (!invoiceSnap || !invoiceSnap.id) return 'ignored';
  const inv = await stripe.get(`/invoices/${invoiceSnap.id}`);
  const sub = inv.subscription ? await stripe.getOrNull(`/subscriptions/${subId(inv.subscription)}`) : null;
  if (!isTtcInstalments(sub, c)) return 'ignored';
  if (inv.status !== 'open') return 'not_owed'; // paid (late, through the link) or voided since
  const meta = inv.metadata || {};
  const noMoreRetries = !inv.next_payment_attempt;
  const firstDone = Boolean(meta.ttc_fail_notified);
  const finalDone = Boolean(meta.ttc_final_notified);
  if (firstDone && (!noMoreRetries || finalDone)) return 'already_notified';
  const buyer = await buyerOf(stripe, sub);
  const x = {
    keyId: inv.id, email: buyer.email || inv.customer_email || '', firstName: buyer.firstName, businessName: buyer.businessName,
    amountDuePence: inv.amount_due, payLink: inv.hosted_invoice_url || '', nextRetry: inv.next_payment_attempt || null, plan: 'monthly',
  };
  const stamp = async (field) => { if (!opts.dryRun) await stripe.post(`/invoices/${inv.id}`, { metadata: { [field]: String(Math.floor(Date.now() / 1000)) } }); };
  if (!firstDone) {
    await notify(notificationPayload('needs_attention', c, { ...x, reason: 'instalment_payment_failed' }), c, opts);
    await notify(notificationPayload('instalment_payment_failed', c, x), c, opts);
    await stamp('ttc_fail_notified');
  }
  if (noMoreRetries && !finalDone) {
    const paid = (await stripe.listAll('/invoices', { subscription: sub.id, status: 'paid' }, { maxPages: 2 })).length;
    await notify(notificationPayload('needs_attention', c, { ...x, reason: 'instalment_no_more_retries', paidCount: paid }), c, opts);
    await stamp('ttc_final_notified');
    return 'no_more_retries_notified';
  }
  return 'payment_failed_notified';
}

/**
 * Webhook customer.subscription.deleted on a TTC 3-payment plan. Ending after all payments, or because
 * we stopped it (duplicate, refund), is normal. Ending earlier (Stripe gave up after failed retries,
 * or someone cancelled it in the Dashboard) tells ops, with how many payments were made.
 */
async function onInstalmentsEnded(stripe, subSnap, c, opts = {}) {
  if (!subSnap || !subSnap.id) return 'ignored';
  const sub = await stripe.getOrNull(`/subscriptions/${subSnap.id}`);
  if (!isTtcInstalments(sub, c)) return 'ignored';
  if (sub.metadata.ttc_stopped) return 'stopped_by_us';
  const expected = String(sub.metadata.ttc_instalments || '').split(',').filter(Boolean).length || c.instalmentCount;
  const paid = (await stripe.listAll('/invoices', { subscription: sub.id, status: 'paid' }, { maxPages: 2 })).length;
  if (paid >= expected) return 'completed';
  await notify(notificationPayload('needs_attention', c, { ...(await buyerOf(stripe, sub)), keyId: sub.id, reason: 'instalments_stopped_early', paidCount: paid, plan: 'monthly' }), c, opts);
  return 'stopped_early_notified';
}

/**
 * Daily check (Vercel cron and ops.js daily). Runs fulfilment for every paid TTC checkout (it is
 * idempotent: attaches any missing 3-payment schedule, sends any missing confirmation), and alerts ops
 * if any live 3-payment plan had no schedule or anything failed. This is the backstop for a webhook
 * that was down or misconfigured: payment 2 is a month away, so a missing limit is fixed long before.
 */
async function dailyCheck(stripe, c, opts = {}) {
  const paid = (await ttcSessions(stripe, c)).filter(isPaid);
  const unscheduled = [];
  const pastDue = [];
  const errors = [];
  for (const s of paid) {
    try {
      if (s.mode === 'subscription' && s.subscription) {
        const sub = await stripe.get(`/subscriptions/${subId(s.subscription)}`);
        const live = !['canceled', 'incomplete_expired'].includes(sub.status);
        const sched = live && sub.schedule ? await stripe.get(`/subscription_schedules/${subId(sub.schedule)}`) : null;
        if (live && !(sched && sched.metadata && sched.metadata.ttc_role === 'course_instalments')) unscheduled.push(s.id);
        // Past due (a failed payment): make sure the buyer email and the "no more retries" alert went
        // out even if the webhook missed them. Each is sent once per invoice, so this is quiet daily.
        if (sub.status === 'past_due' && isTtcInstalments(sub, c)) {
          pastDue.push(s.id);
          for (const inv of await stripe.listAll('/invoices', { subscription: sub.id, status: 'open' }, { maxPages: 2 })) {
            if (inv.attempt_count > 0) await onInvoicePaymentFailed(stripe, inv, c, opts);
          }
        }
      }
      await fulfil(stripe, s.id, c, opts);
    } catch (e) {
      errors.push({ sessionId: s.id, error: String(e.message).slice(0, 120) });
    }
  }
  if (unscheduled.length || errors.length) {
    const day = new Date().toISOString().slice(0, 10);
    try {
      await notify(notificationPayload('needs_attention', c, { keyId: day, reason: 'daily_check', email: '', paidCount: unscheduled.length, details: JSON.stringify({ unscheduled, errors }).slice(0, 1500) }), c, opts);
    } catch (e) { errors.push({ sessionId: '', error: `alert not sent: ${String(e.message).slice(0, 80)}` }); }
  }
  return { checked: paid.length, unscheduledFixed: unscheduled, pastDue, errors };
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
  DEFAULTS, MESSAGES, STRIPE_VERSION, config, keyAllowed, form, makeStripe, StripeError, safeEqual,
  splitPence, instalmentPlan, instalmentLookupKey, schedulePhases, priceByLookup, cleanAttribution,
  instalmentLine, instalmentLimit, instalmentConsent, consentMetadata, textMetadata, firstNameFrom,
  resolvePrices, placeState, ttcSessions, isPaid, isTtcCustomer, expireQuietly,
  ensureCustomer, findTtcCustomers, creditCode, workshopCredit, grantWorkshopCredit, revokeWorkshopCredit, grantCreditsFromWorkshopSales, workshopBuyers, fullyRefunded, redactSecrets,
  verifyTurnstile, TURNSTILE_TEST_PASS, TURNSTILE_TEST_FAIL, holdToken, checkHoldToken, startCheckout,
  fulfil, verifySignature, normEmail, validEmail, cleanBusinessName,
  salesClosed, hostKeyProblem, stopInstalments, voidOpenInvoices, buybackTally, onInvoicePaymentFailed, onInstalmentsEnded, dailyCheck, notificationPayload, notify, onChargeRefunded,
};
