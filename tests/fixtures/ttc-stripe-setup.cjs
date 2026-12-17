'use strict';
// Test fixture: creates the Trade to Company products and prices in the simulated Stripe
// (tests/fixtures/ttc-fake-stripe.cjs). Same logic as the private setup tool, no CLI, no keys.
const ttc = require('../../www/api/_lib/ttc');
class Refusal extends Error {} // the setup tool's refusal type (live-mode guard)

async function runSetup(stripe, c, { dryRun = false, live = false } = {}) {
const report = { mode: `${live ? 'live' : 'test'}${dryRun ? '-dry-run' : ''}`, offer: c.offer, cohort: c.cohort, objects: {} };
// Live: the real workshop price must be named and correct, so no test stand-in is ever made live.
if (live) {
  if (!c.workshopPriceId) throw new Refusal('Refusing live setup: set TTC_WORKSHOP_PRICE_ID to the live £45 workshop price. Nothing was created.');
  const wp = await stripe.getOrNull(`/prices/${c.workshopPriceId}`);
  if (!wp || !wp.active || wp.type !== 'one_time' || wp.unit_amount !== 4500 || wp.currency !== 'gbp') throw new Refusal(`Refusing live setup: ${c.workshopPriceId} is not an active one-time £45 GBP price. Nothing was created.`);
  report.objects.workshopPrice = { id: wp.id, existed: true };
}

async function ensureProduct(id, params) {
  const found = await stripe.getOrNull(`/products/${id}`);
  if (found && found.active === false) throw new Error(`product ${id} exists but is archived; unarchive it in the Dashboard, not overwriting`);
  if (found) return { id, existed: true };
  const made = await stripe.post('/products', { id, ...params }, `ttc-setup-product-${id}`);
  return { id: made.id, existed: false };
}

async function ensurePrice(lookupKey, params) {
  const found = await ttc.priceByLookup(stripe, lookupKey).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
  if (found) {
    const same = found.unit_amount === params.unit_amount && found.currency === params.currency
      && (params.recurring
        ? found.type === 'recurring' && Boolean(found.recurring) && found.recurring.interval === params.recurring.interval
          && (found.recurring.interval_count || 1) === (params.recurring.interval_count || 1)
        : found.type === 'one_time' && !found.recurring);
    if (!same) throw new Error(`price ${lookupKey} exists with different terms; fix by hand, not overwriting`);
    const onProduct = (found.product && found.product.id) || found.product;
    if (onProduct === params.product) return { id: found.id, existed: true };
    // Same terms on another product (a price cannot move): a new price takes over the lookup key.
    // The old price is left as it is, so nothing already sold on it changes.
    const moved = await stripe.post('/prices', { lookup_key: lookupKey, transfer_lookup_key: true, ...params }, `ttc-setup-price-${lookupKey}-${params.product}`);
    return { id: moved.id, existed: false, movedFrom: found.id };
  }
  const made = await stripe.post('/prices', { lookup_key: lookupKey, ...params }, `ttc-setup-price-${lookupKey}`);
  return { id: made.id, existed: false };
}

  const o = report.objects;
  const name = 'Trade to Company (January 2027)';
  const course = '12 live weekly sessions with Greg Wilkes from Wednesday 13 January 2027, 12 months of recordings, and 12 weeks of CostTracker Pro and Architect Attractor Lite included.';
  o.product = await ensureProduct(c.productId, { name, description: course, metadata: { app: 'ttc', ttc_offer: c.offer } });
  // Always made (cheap), so the coupon can cover it even if instalments are switched on later.
  o.instalmentProduct = await ensureProduct(c.instalmentProductId, {
    name, description: `${ttc.instalmentLimit(c.instalmentCount).product} ${course}`,
    metadata: { app: 'ttc', ttc_offer: c.offer, ttc_plan: 'monthly' },
  });
  o.fullPrice = await ensurePrice(c.fullLookupKey, {
    product: c.productId, currency: 'gbp', unit_amount: c.fullPence, nickname: 'TTC pay in full',
    metadata: { ttc_cohort: c.cohort, ttc_plan: 'full' },
  });
  if (c.instalmentsEnabled) {
    const plan = ttc.instalmentPlan(c);
    o.instalmentPrices = [];
    for (const amount of plan.distinct) {
      o.instalmentPrices.push(await ensurePrice(ttc.instalmentLookupKey(c, amount), {
        product: c.instalmentProductId, currency: 'gbp', unit_amount: amount, recurring: { interval: 'month' },
        nickname: `TTC instalment ${(amount / 100).toFixed(2)}`, metadata: { ttc_cohort: c.cohort, ttc_plan: 'monthly' },
      }));
    }
    o.instalmentAmounts = plan.amounts;
  } else {
    o.instalmentPrices = 'OFF (TTC_INSTALMENTS=off, not created)';
  }

  const coupon = await stripe.getOrNull(`/coupons/${c.couponId}`, { expand: ['applies_to'] });
  const wantProducts = [c.productId, c.instalmentProductId].sort().join(',');
  const hasProducts = coupon && coupon.applies_to && Array.isArray(coupon.applies_to.products) ? [...coupon.applies_to.products].sort().join(',') : '';
  if (coupon && coupon.valid === false) throw new Error(`coupon ${c.couponId} exists but is no longer valid; fix by hand`);
  if (coupon && (coupon.amount_off !== 4500 || coupon.currency !== 'gbp' || coupon.duration !== 'once' || hasProducts !== wantProducts)) {
    throw new Error(`coupon ${c.couponId} exists with different terms (amount, duration or products ${hasProducts || 'none'}); fix by hand`);
  }
  o.coupon = coupon ? { id: coupon.id, existed: true } : {
    id: (await stripe.post('/coupons', {
      id: c.couponId, name: 'Trade to Company Live credit', amount_off: 4500, currency: 'gbp', duration: 'once',
      applies_to: { products: [c.productId, c.instalmentProductId] }, metadata: { ttc_cohort: c.cohort },
    }, `ttc-setup-coupon-${c.couponId}`)).id,
    existed: false,
  };

  if (!c.workshopPriceId) {
    o.workshopStandIn = await ensureProduct('ttc_live_workshop_test', {
      name: 'Trade to Company Live (test stand-in)', metadata: { test_standin: 'true' },
    });
    o.workshopPrice = await ensurePrice(c.workshopPriceLookupKey, {
      product: 'ttc_live_workshop_test', currency: 'gbp', unit_amount: 4500, nickname: 'Workshop ticket (test)',
    });
  }

  return report;
}

module.exports = { runSetup };
