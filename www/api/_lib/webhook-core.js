'use strict';
// Stripe webhook logic, independent of the HTTP wrapper (ttc-stripe-webhook.mjs).
// Events to subscribe: checkout.session.completed, checkout.session.async_payment_succeeded, charge.refunded,
// invoice.payment_failed, customer.subscription.deleted.
// Everything not TTC or the workshop is ignored. Every step decides on current Stripe state,
// so Stripe's retries are safe.
const ttc = require('./ttc');

const MAX_BODY = 1024 * 1024; // 1 MB; Stripe events are a few KB

/**
 * The raw body from a web-standard Request, read as a stream with a size cap.
 * Returns null when it is too large. Never parses anything (Stripe signs the exact bytes).
 */
async function readCappedText(request, max = MAX_BODY) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > max) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function workshopPriceId(stripe, c) {
  return c.workshopPriceId || ((await ttc.priceByLookup(stripe, c.workshopPriceLookupKey)) || {}).id || null;
}

/** Returns { status, body } for the wrapper to send. */
async function handleStripeWebhook({ payload, signature, host, env = process.env, fetch: fetchImpl }) {
  const c = ttc.config(env);
  const key = env.STRIPE_TTC_SECRET_KEY;
  const secret = env.STRIPE_TTC_WEBHOOK_SECRET;
  const missing = [!key && 'STRIPE_TTC_SECRET_KEY', !secret && 'STRIPE_TTC_WEBHOOK_SECRET'].filter(Boolean);
  const keyProblem = missing.length ? '' : (!ttc.keyAllowed(key, c) ? 'live key without TTC_LIVE_MODE=on' : ttc.hostKeyProblem(host, key, c));
  if (missing.length || keyProblem) {
    console.error('[ttc] webhook misconfigured, Stripe will retry:', missing.join(', ') || keyProblem);
    return { status: 503, body: { error: 'unavailable' } };
  }
  // A missing email URL must not stop the 3-payment limit being attached: fulfilment runs, and only the
  // email step fails (500, so Stripe retries until the URL is set).
  if (!c.notifyUrl) console.error('[ttc] TTC_NOTIFY_WEBHOOK_URL not set: emails and ops alerts will fail until it is');
  if (payload === null) return { status: 413, body: { error: 'too large' } };
  if (!ttc.verifySignature(payload, signature, secret)) return { status: 400, body: { error: 'bad signature' } };
  let event;
  try { event = JSON.parse(payload); } catch { return { status: 400, body: { error: 'bad json' } }; }

  const stripe = ttc.makeStripe({ key, fetch: fetchImpl });
  const obj = (event.data && event.data.object) || {};
  const ok = (body) => ({ status: 200, body });
  try {
    if (event.type === 'charge.refunded') {
      return ok({ outcome: await ttc.onChargeRefunded(stripe, obj, c, await workshopPriceId(stripe, c), { fetch: fetchImpl }) });
    }
    if (event.type === 'invoice.payment_failed') return ok({ outcome: await ttc.onInvoicePaymentFailed(stripe, obj, c, { fetch: fetchImpl }) });
    if (event.type === 'customer.subscription.deleted') return ok({ outcome: await ttc.onInstalmentsEnded(stripe, obj, c, { fetch: fetchImpl }) });
    if (event.type !== 'checkout.session.completed' && event.type !== 'checkout.session.async_payment_succeeded') return ok({ ignored: true });
    if (obj.metadata && obj.metadata.ttc_cohort === c.cohort) {
      const result = await ttc.fulfil(stripe, obj.id, c, { fetch: fetchImpl });
      if (result.outcome !== 'fulfilled') console.error('[ttc] checkout needs ops attention', result.outcome, obj.id);
      return ok({ outcome: result.outcome });
    }
    // Workshop sale: cheap pre-filter before expanding line items, so the other DC products'
    // checkouts on the shared account cost nothing. (ops.js credits backfills discounted tickets.)
    if (ttc.isPaid(obj) && obj.amount_total === 4500 && obj.currency === 'gbp') {
      const price = await workshopPriceId(stripe, c);
      const full = await stripe.get(`/checkout/sessions/${obj.id}`, { expand: ['line_items'] });
      const email = (full.customer_details && full.customer_details.email) || full.customer_email;
      if (price && email && ((full.line_items && full.line_items.data) || []).some((li) => li.price && li.price.id === price)) {
        // Stripe does not promise event order: a sale delivered (or retried) after its refund gets no credit.
        if (await ttc.fullyRefunded(stripe, full)) return ok({ outcome: 'ignored_refunded' });
        await ttc.grantWorkshopCredit(stripe, email, c, `workshop_session:${obj.id}`);
        return ok({ outcome: 'credit_granted' });
      }
    }
    return ok({ ignored: true });
  } catch (e) {
    console.error('[ttc] webhook failed', event.type, e.status || '', e.code || e.type || '', e.status ? '' : String(e.message || '').slice(0, 120));
    return { status: 500, body: { error: 'retry' } }; // Stripe retries; every step is idempotent
  }
}

module.exports = { MAX_BODY, readCappedText, handleStripeWebhook };
