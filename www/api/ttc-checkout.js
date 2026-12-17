'use strict';
// POST /api/ttc-checkout/  { email, businessName, plan: 'full' | 'monthly', attemptId,
//                            paymentConsent + consentId (3-payment plan only), holdToken?, turnstileToken?, attribution? }
// -> { status: 'ok', url, holdToken } to redirect to Stripe Checkout,
//    { status: 'confirm_consent', consentId, consentText, message } (show this tick wording, ask again), or { status, message }.
// GET  /api/ttc-checkout/  -> public settings for the join form: Turnstile site key, instalments on/off,
//                             the card notice and the 3-payment tick wording (exact text and id).
// Drops into develop-coaching-website/www/api/ next to the old workshop checkout.
const ttc = require('./_lib/ttc');

// Rate limits without a database: in memory, per serverless instance, so best effort only (the site
// has no Vercel KV). Turnstile is the main bot check, and a Vercel firewall rate-limit rule on
// /api/ttc-checkout/ is the outer wall.
const LIMITS = {
  ip: [[60, 6], [3600, 30]], // 6 a minute, 30 an hour per IP
  email: [[600, 5], [3600, 10]], // 5 in 10 minutes, 10 an hour per email address
};
const hits = { ip: new Map(), email: new Map() };
function limited(kind, id, now = Date.now()) {
  if (!id) return false;
  const map = hits[kind];
  const list = (map.get(id) || []).filter((t) => now - t < 3600 * 1000);
  list.push(now);
  map.set(id, list);
  if (map.size > 5000) map.delete(map.keys().next().value);
  return LIMITS[kind].some(([sec, max]) => list.filter((t) => now - t < sec * 1000).length > max);
}

const clientIp = (req) => String(req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0] || '').trim();
const TOO_MANY = { status: 'busy', message: 'Too many attempts. Please wait a few minutes and try again.' };

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const c = ttc.config();
  if (req.method === 'GET') {
    return res.status(200).json({
      closed: ttc.salesClosed(c), closeAt: c.closeAt, bonusUntil: c.bonusUntil,
      turnstileSiteKey: c.turnstileSiteKey, instalments: c.instalmentsEnabled, cardNotice: c.cardNotice,
      monthlyConsent: c.instalmentsEnabled ? ttc.instalmentConsent(c) : null,
    });
  }
  if (req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); return res.status(405).json({ error: 'Method not allowed' }); }
  const key = process.env.STRIPE_TTC_SECRET_KEY;
  const live = /^(sk|rk)_live_/.test(key || '');
  const testTurnstileWithLive = live && [ttc.TURNSTILE_TEST_PASS, ttc.TURNSTILE_TEST_FAIL].includes(c.turnstileSecret);
  const liveWithoutTurnstile = (live || c.liveMode) && !c.turnstileSecret; // no bot check in live: refuse
  if (!key || !ttc.keyAllowed(key, c) || !c.signingSecret || c.signingSecret.length < 32 || testTurnstileWithLive || liveWithoutTurnstile) {
    // Without the signing secret, hold tokens cannot be signed or checked.
    console.error('[ttc] checkout misconfigured: Stripe key missing, live key without TTC_LIVE_MODE=on, TTC_SIGNING_SECRET missing/short, live mode without a Turnstile secret, or a Turnstile test secret with a live key');
    return res.status(503).json({ status: 'unavailable', message: ttc.MESSAGES.unavailable(c) });
  }
  const host = String(req.headers.host || '').toLowerCase();
  if (!c.allowedHosts.includes(host)) return res.status(400).json({ error: 'Invalid origin' });
  const keyProblem = ttc.hostKeyProblem(host, key, c);
  if (keyProblem) {
    console.error('[ttc] checkout misconfigured:', keyProblem);
    return res.status(503).json({ status: 'unavailable', message: ttc.MESSAGES.unavailable(c) });
  }
  const allowedOrigins = c.allowedHosts.map((h) => `${/^(localhost|127\.)/.test(h) ? 'http' : 'https'}://${h}`);
  if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) return res.status(403).json({ error: 'Invalid origin' });
  const ip = clientIp(req);
  if (limited('ip', ip)) return res.status(429).json(TOO_MANY);
  let body;
  try {
    const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
    if (raw.length > 4096) return res.status(413).json({ error: 'Request too large' });
    body = JSON.parse(raw);
  } catch { return res.status(400).json({ error: 'Invalid request' }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: 'Invalid request' });
  // Counted on every attempt, whatever the email's state, so the limit itself reveals nothing.
  if (limited('email', ttc.normEmail(body.email))) return res.status(429).json(TOO_MANY);
  // Turnstile is required whenever a secret is set (Cloudflare's test secrets work offline for local tests).
  if (c.turnstileSecret && !(await ttc.verifyTurnstile(body.turnstileToken, ip, c.turnstileSecret, globalThis.fetch, c.allowedHosts, 'ttc-checkout'))) {
    return res.status(400).json({ status: 'invalid', message: 'Please complete the quick check and try again.' });
  }
  try {
    const result = await ttc.startCheckout(ttc.makeStripe({ key }), {
      email: body.email, businessName: body.businessName, plan: body.plan, attemptId: body.attemptId, paymentConsent: body.paymentConsent === true, consentId: body.consentId,
      holdToken: body.holdToken, ip, attribution: body.attribution,
    }, c);
    if (result.status === 'ok') return res.status(200).json({ status: 'ok', url: result.url, holdToken: result.holdToken });
    if (result.status === 'confirm_consent') return res.status(200).json({ status: result.status, consentId: result.consentId, consentText: result.consentText, message: result.message });
    return res.status(result.status === 'invalid' ? 400 : 200).json({ status: result.status, message: result.message });
  } catch (e) {
    console.error('[ttc] checkout failed', e.status || '', e.code || e.type || '', e.status ? '' : String(e.message || '').slice(0, 120));
    return res.status(502).json({ status: 'unavailable', message: ttc.MESSAGES.unavailable(c) });
  }
}

module.exports = handler;
module.exports._limited = limited; // tests
module.exports._reset = () => { hits.ip.clear(); hits.email.clear(); }; // tests
