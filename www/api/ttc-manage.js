'use strict';
// GET /api/ttc-manage/?s=<subscription>&a=cancel|manage&e=<expiry>&t=<signature>
// The links in the confirmation and 31 March reminder emails. "cancel" opens Stripe's portal
// straight on cancelling that buyer's CostTracker Pro plan; "manage" opens card update and the
// switch to annual. The whole query is signed and expires 7 days after the first charge date.
const ttc = require('./_lib/ttc');

function send(res, code, text) {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  return res.status(code).send(text);
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex');
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return res.status(405).end(); }
  const c = ttc.config();
  const sorry = `This link has expired. Email ${c.waitlistEmail} with "Cancel software" and your name and we will sort it for you.`;
  const key = process.env.STRIPE_TTC_SECRET_KEY;
  if (!key || !ttc.keyAllowed(key, c)) { console.error('[ttc] manage link misconfigured'); return send(res, 503, sorry); }
  const url = new URL(req.url, c.siteOrigin);
  const q = Object.fromEntries(['s', 'a', 'e', 't'].map((k) => [k, url.searchParams.get(k)]));
  const check = ttc.checkManageLink(q, c.manageSecret);
  if (check.reason === 'misconfigured') console.error('[ttc] TTC_MANAGE_LINK_SECRET missing or too short');
  if (!check.ok) return send(res, 404, sorry);
  try {
    const portal = await ttc.openPortal(ttc.makeStripe({ key }), check.subscriptionId, check.action, c);
    if (!portal) return send(res, 200, `Your CostTracker Pro plan is already cancelled. You will not be charged. Questions? Email ${c.waitlistEmail}.`);
    res.setHeader('Location', portal);
    return res.status(303).end();
  } catch (e) {
    console.error('[ttc] manage link failed', e.status || '', e.code || '');
    return send(res, 502, sorry);
  }
};
