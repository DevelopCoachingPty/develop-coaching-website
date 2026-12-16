'use strict';
// Test fixture: creates the Trade to Company products and prices in the simulated Stripe
// (tests/fixtures/ttc-fake-stripe.cjs). Same logic as the private setup tool, no CLI, no keys.
const ttc = require('../../www/api/_lib/ttc');

async function runSetup(stripe, c, { dryRun = false } = {}) {
const report = { mode: dryRun ? 'dry-run' : 'test', offer: c.offer, cohort: c.cohort, objects: {} };

async function ensureProduct(id, params) {
  const found = await stripe.getOrNull(`/products/${id}`);
  if (found) return { id, existed: true };
  const made = await stripe.post('/products', { id, ...params }, `ttc-setup-product-${id}`);
  return { id: made.id, existed: false };
}

async function ensurePrice(lookupKey, params) {
  const found = await ttc.priceByLookup(stripe, lookupKey).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
  if (found) {
    const same = found.unit_amount === params.unit_amount && found.currency === params.currency
      && Boolean(found.recurring) === Boolean(params.recurring);
    if (!same) throw new Error(`price ${lookupKey} exists with different terms; fix by hand, not overwriting`);
    return { id: found.id, existed: true };
  }
  const made = await stripe.post('/prices', { lookup_key: lookupKey, ...params }, `ttc-setup-price-${lookupKey}`);
  return { id: made.id, existed: false };
}

  const o = report.objects;
  o.product = await ensureProduct(c.productId, {
    name: 'Trade to Company (founding cohort, January 2027)',
    description: '12 live weekly sessions with Greg Wilkes from Wednesday 13 January 2027, 12 months of recordings, and 12 weeks of CostTracker Pro and Architect Attractor Lite included.',
    metadata: { app: 'ttc', ttc_offer: c.offer },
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
        product: c.productId, currency: 'gbp', unit_amount: amount, recurring: { interval: 'month' },
        nickname: `TTC instalment ${(amount / 100).toFixed(2)}`, metadata: { ttc_cohort: c.cohort, ttc_plan: 'monthly' },
      }));
    }
    o.instalmentAmounts = plan.amounts;
  } else {
    o.instalmentPrices = 'OFF (TTC_INSTALMENTS=off, not created)';
  }

  const coupon = await stripe.getOrNull(`/coupons/${c.couponId}`);
  if (coupon && (coupon.amount_off !== 4500 || coupon.currency !== 'gbp' || coupon.duration !== 'once')) {
    throw new Error('coupon exists with different terms; fix by hand');
  }
  o.coupon = coupon ? { id: coupon.id, existed: true } : {
    id: (await stripe.post('/coupons', {
      id: c.couponId, name: 'Trade to Company Live credit', amount_off: 4500, currency: 'gbp', duration: 'once',
      applies_to: { products: [c.productId] }, metadata: { ttc_cohort: c.cohort },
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
