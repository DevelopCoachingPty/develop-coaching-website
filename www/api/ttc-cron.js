'use strict';
// GET /api/ttc-cron/  The daily check, run by a Vercel cron (trailing slash: the site 308-redirects
// slashless paths). Add to www/vercel.json:  "crons": [{ "path": "/api/ttc-cron/", "schedule": "0 7 * * *" }]
// Vercel sends "Authorization: Bearer <CRON_SECRET>" when CRON_SECRET is set; anything else is refused.
// It re-runs fulfilment for every paid TTC checkout (attaching any missing 3-payment limit) and alerts
// ops if anything was missing or failed. Returns counts only, never buyer details.
const ttc = require('./_lib/ttc');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return res.status(405).end(); }
  const c = ttc.config();
  const secret = process.env.CRON_SECRET;
  const key = process.env.STRIPE_TTC_SECRET_KEY;
  if (!secret || secret.length < 32 || !ttc.safeEqual(String(req.headers.authorization || ''), `Bearer ${secret}`)) return res.status(401).end();
  // No host check: Vercel calls crons on the project's *.vercel.app production URL, not the custom domain.
  // The CRON_SECRET gate plus the live-key rule (live key only with TTC_LIVE_MODE=on) is the guard.
  const problem = !key ? 'STRIPE_TTC_SECRET_KEY missing' : (!ttc.keyAllowed(key, c) ? 'live key without TTC_LIVE_MODE=on' : '');
  if (problem) { console.error('[ttc] cron misconfigured:', problem); return res.status(503).end(); }
  try {
    const r = await ttc.dailyCheck(ttc.makeStripe({ key }), c);
    if (r.unscheduledFixed.length || r.errors.length) console.error('[ttc] daily check found problems', r.unscheduledFixed.length, r.errors.length);
    return res.status(200).json({ checked: r.checked, unscheduledFixed: r.unscheduledFixed.length, pastDue: r.pastDue.length, errors: r.errors.length });
  } catch (e) {
    console.error('[ttc] daily check failed', e.status || '', e.code || '');
    return res.status(500).end();
  }
};
