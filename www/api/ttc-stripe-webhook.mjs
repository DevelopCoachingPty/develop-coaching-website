// POST /api/ttc-stripe-webhook/  (trailing slash required: www/vercel.json has trailingSlash: true, which
// 308-redirects slashless paths, and Stripe does not follow redirects. Register this exact URL.)
// Web-standard handler, the pattern Vercel documents for webhook signatures ("Read the raw request
// body", Functions API reference): the Request body stays unparsed until we read it, so the exact
// bytes Stripe signed are verified. A plain (req, res) function would not do: its body helper is a
// getter that parses JSON the moment it is touched. `.mjs` because this repo has no package.json
// with "type": "module", which Vercel requires for web handlers in plain .js files.
import core from './_lib/webhook-core.js';

export async function POST(request) {
  const payload = await core.readCappedText(request);
  const host = request.headers.get('host') || new URL(request.url).host;
  const { status, body } = await core.handleStripeWebhook({ payload, signature: request.headers.get('stripe-signature'), host });
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}
