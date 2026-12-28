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

const FORWARD_TIMEOUT_MS = 18000; // counter holds a lock across Sheets, Slack, FlowBuild; under Stripe's 20 s
const EVENTS = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded']);

/** True when the checkout is a paid workshop ticket the counter should see. */
function isTicketSale(session, paymentLinkId) {
  if (!session || session.object !== 'checkout.session') return false;
  if (session.payment_status !== 'paid') return false;
  if (paymentLinkId && session.payment_link === paymentLinkId) return true;
  const meta = session.metadata || {};
  return Boolean(meta.event_id || meta.event);
}

// The counter's doPost replies 'ok' (recorded, or a duplicate it already had) or
// 'ignored (not ...)' (its own date floor / event filter said no; retrying will not change that).
// Anything else ('error: ...', 'ignored (wrong event type)', an HTML error page) means the sale
// was NOT recorded, so Stripe must retry.
const ECHO_PREFIX = 'https://script.googleusercontent.com/';
function counterAccepted(text) {
  const t = String(text || '').trim();
  return t === 'ok' || t.startsWith('ignored (not ');
}

/**
 * POSTs the event to the Apps Script and reads its real answer. Apps Script runs doPost on the
 * POST, then 302s to a one-time script.googleusercontent.com URL holding doPost's output.
 * Returns { ok, why } (why is a short, PII-free label for logs).
 */
async function forwardToCounter(fetchImpl, counterUrl, body, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs); // one budget for both requests
  const res = await fetchImpl(counterUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body, redirect: 'manual', signal,
  });
  let text;
  if (res.status === 302) {
    const location = res.headers.get('location') || '';
    if (!location.startsWith(ECHO_PREFIX)) return { ok: false, why: 'redirect elsewhere' };
    const echo = await fetchImpl(location, { method: 'GET', redirect: 'error', signal });
    if (echo.status !== 200) return { ok: false, why: `echo ${echo.status}` };
    text = await echo.text();
  } else if (res.status === 200) {
    text = await res.text();
  } else {
    return { ok: false, why: `status ${res.status}` };
  }
  return counterAccepted(text) ? { ok: true, why: String(text).trim().slice(0, 20) } : { ok: false, why: 'counter did not record' };
}

/** Returns { status, body } for the HTTP wrapper to send. */
async function handleTicketRelay({ payload, signature, env = process.env, fetch: fetchImpl = fetch, timeoutMs = FORWARD_TIMEOUT_MS }) {
  const secret = String(env.STRIPE_TICKET_RELAY_WEBHOOK_SECRET || '').trim();
  const counterUrl = String(env.TICKET_COUNTER_URL || '').trim();
  const paymentLinkId = String(env.TICKET_PAYMENT_LINK_ID || '').trim();
  if (!secret || !/^https:\/\//.test(counterUrl)) {
    console.error('[ticket-relay] misconfigured, Stripe will retry:',
      [!secret && 'STRIPE_TICKET_RELAY_WEBHOOK_SECRET', !/^https:\/\//.test(counterUrl) && 'TICKET_COUNTER_URL'].filter(Boolean).join(', '));
    return { status: 500, body: { error: 'unavailable' } };
  }
  if (payload === null) return { status: 413, body: { error: 'too large' } };
  if (!verifySignature(payload, signature, secret)) return { status: 400, body: { error: 'bad signature' } };

  let event;
  try { event = JSON.parse(payload); } catch { return { status: 400, body: { error: 'bad json' } }; }
  if (!event || !EVENTS.has(event.type)) return { status: 200, body: { ignored: true } };
  const session = (event.data && event.data.object) || {};
  if (!isTicketSale(session, paymentLinkId)) return { status: 200, body: { ignored: true } };

  // The counter only accepts checkout.session.completed. A delayed payment (completed arrives unpaid,
  // then async_payment_succeeded) is sent as completed so the counter records it. The session object
  // is unchanged; the signature was checked above on the original bytes.
  const body = event.type === 'checkout.session.completed' ? payload : JSON.stringify({ ...event, type: 'checkout.session.completed' });

  let result;
  try {
    result = await forwardToCounter(fetchImpl, counterUrl, body, timeoutMs);
  } catch (e) {
    console.error('[ticket-relay] forward failed', event.id, session.id, e && e.name);
    return { status: 502, body: { error: 'retry' } };
  }
  if (result.ok) {
    // 'ignored (not ...' on a ticket sale usually means the counter's workshop settings were not
    // rolled over (EVENT_ID, PAYMENT_LINK_ID, CREATED_AFTER), so make it stand out in the logs.
    (result.why.startsWith('ignored') ? console.warn : console.log)('[ticket-relay] forwarded', event.id, session.id, result.why);
    return { status: 200, body: { forwarded: true } };
  }
  console.error('[ticket-relay] counter refused', event.id, session.id, result.why);
  return { status: 502, body: { error: 'retry' } };
}

module.exports = { FORWARD_TIMEOUT_MS, ECHO_PREFIX, counterAccepted, isTicketSale, handleTicketRelay };
