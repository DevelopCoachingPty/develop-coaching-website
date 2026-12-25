const { createLimiter, clientNetwork } = require('./_lib/rate-limit');
const EVENT = 'ai-for-builders-september-2026';
// Public and unauthenticated, and every call is a read on the Stripe account all DC products share: keep
// one address from using up its rate limit (a buyer needs one call, plus the odd "check again").
const limiter = createLimiter([[60, 20], [3600, 100]]);
// All visitors together, per server instance. Only lookups the visitor limit let through are counted.
const total = createLimiter([[60, 240]]);
module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return res.status(405).json({ error: 'Method not allowed' }); }
  const id = req.query && req.query.session_id;
  if (typeof id !== 'string' || !/^cs_(test_|live_)[a-zA-Z0-9]{1,200}$/.test(id)) return res.status(400).json({ error: 'Invalid confirmation reference' });
  if (!process.env.STRIPE_SECRET_KEY || !process.env.STRIPE_AI_BUILDERS_PRICE_ID) return res.status(503).json({ error: 'Confirmation temporarily unavailable' });
  if (limiter.limited(clientNetwork(req)) || total.limited('all')) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
  try {
    const response = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(id)}?expand[]=line_items`, { headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` }, signal: AbortSignal.timeout(10000) });
    const session = await response.json();
    const items = session.line_items && session.line_items.data;
    if (!response.ok || session.mode !== 'payment' || session.metadata?.event !== EVENT || session.amount_total !== 4500 || session.currency !== 'gbp' || !items || items.length !== 1 || items[0].quantity !== 1 || items[0].price?.id !== process.env.STRIPE_AI_BUILDERS_PRICE_ID) return res.status(400).json({ error: 'We could not verify this workshop payment.' });
    return res.status(200).json({ status: session.status === 'complete' && session.payment_status === 'paid' ? 'paid' : 'pending', event: EVENT, amount: 4500, currency: 'gbp', transactionId: id, live: session.livemode === true, attribution: Object.fromEntries(['source', 'medium', 'campaign', 'content', 'term'].map(field => { const value = session.metadata?.['utm_' + field]; return [field, typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,49}$/.test(value) ? value : (field === 'source' ? 'direct' : '')]; })) });
  } catch { return res.status(502).json({ error: 'Confirmation temporarily unavailable' }); }
};
module.exports._reset = () => { limiter.reset(); total.reset(); }; // tests
