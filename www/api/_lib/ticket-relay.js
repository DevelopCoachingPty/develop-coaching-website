'use strict';
// Workshop ticket relay: Stripe -> this function -> the Google Apps Script ticket counter.
//
// Why it exists: the ticket counter (Apps Script) records each £45 workshop sale in a sheet, posts
// "New ticket sold!" to Slack #tickets-purchased and pushes the buyer to FlowBuild. Stripe cannot
// talk to it directly: Apps Script answers every POST with a 302 redirect (Stripe counts that as a
// failure and eventually disables the endpoint) and it cannot read headers, so it cannot check
// Stripe's signature. Two Pipedream relays used to sit in between; they stopped working in Dec 2026.
//
// This relay checks Stripe's signature, keeps only paid workshop ticket checkouts and forwards the
// original event JSON unchanged. The counter dedupes by checkout session id, so Stripe retries are safe.
//
// Env: STRIPE_TICKET_RELAY_WEBHOOK_SECRET (signing secret of this endpoint), TICKET_COUNTER_URL
// (the Apps Script /exec URL), TICKET_PAYMENT_LINK_ID (optional, the shared workshop payment link).
// Stripe events to subscribe: checkout.session.completed, checkout.session.async_payment_succeeded.
const { verifySignature } = require('./ttc');

const FORWARD_TIMEOUT_MS = 10000;
const EVENTS = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded']);

/** True when the checkout is a paid workshop ticket the counter should see. */
function isTicketSale(session, paymentLinkId) {
  if (!session || session.object !== 'checkout.session') return false;
  if (session.payment_status !== 'paid') return false;
  if (paymentLinkId && session.payment_link === paymentLinkId) return true;
  const meta = session.metadata || {};
  return Boolean(meta.event_id || meta.event);
}

/** Returns { status, body } for the HTTP wrapper to send. */
async function handleTicketRelay({ payload, signature, env = process.env, fetch: fetchImpl = fetch, timeoutMs = FORWARD_TIMEOUT_MS }) {
  const secret = env.STRIPE_TICKET_RELAY_WEBHOOK_SECRET;
  const counterUrl = env.TICKET_COUNTER_URL;
  if (!secret || !counterUrl) {
    console.error('[ticket-relay] misconfigured, Stripe will retry:',
      [!secret && 'STRIPE_TICKET_RELAY_WEBHOOK_SECRET', !counterUrl && 'TICKET_COUNTER_URL'].filter(Boolean).join(', '));
    return { status: 500, body: { error: 'unavailable' } };
  }
  if (payload === null) return { status: 413, body: { error: 'too large' } };
  if (!verifySignature(payload, signature, secret)) return { status: 400, body: { error: 'bad signature' } };

  let event;
  try { event = JSON.parse(payload); } catch { return { status: 400, body: { error: 'bad json' } }; }
  if (!event || !EVENTS.has(event.type)) return { status: 200, body: { ignored: true } };
  const session = (event.data && event.data.object) || {};
  if (!isTicketSale(session, env.TICKET_PAYMENT_LINK_ID)) return { status: 200, body: { ignored: true } };

  let res;
  try {
    // Send the exact bytes Stripe signed. redirect: 'manual' because the Apps Script runs on the
    // POST and then 302s to a result page we do not need.
    res = await fetchImpl(counterUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    console.error('[ticket-relay] forward failed', event.id, session.id, e && e.name);
    return { status: 502, body: { error: 'retry' } };
  }
  if (res.status >= 200 && res.status < 400) {
    console.log('[ticket-relay] forwarded', event.id, session.id, res.status);
    return { status: 200, body: { forwarded: true } };
  }
  console.error('[ticket-relay] counter refused', event.id, session.id, res.status);
  return { status: 502, body: { error: 'retry' } };
}

module.exports = { FORWARD_TIMEOUT_MS, isTicketSale, handleTicketRelay };
