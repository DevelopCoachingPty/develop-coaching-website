// POST /api/ticket-counter-relay/  (trailing slash required: www/vercel.json has trailingSlash: true,
// which 308-redirects slashless paths, and Stripe does not follow redirects. Register this exact URL.)
// Web-standard handler so the raw body Stripe signed is read unparsed (same pattern as
// ttc-stripe-webhook.mjs). Logic lives in _lib/ticket-relay.js.
import core from './_lib/webhook-core.js';
import relay from './_lib/ticket-relay.js';

export async function POST(request) {
  const payload = await core.readCappedText(request);
  const { status, body } = await relay.handleTicketRelay({ payload, signature: request.headers.get('stripe-signature') });
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}
