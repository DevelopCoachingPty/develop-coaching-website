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

  // CostTracker Pro prices: the configured ones (TTC_CTP_PRICE_ID / TTC_CTP_ANNUAL_PRICE_ID, checked,
  let ctpProduct;
  if (Boolean(c.ctpPriceId) !== Boolean(c.ctpAnnualPriceId)) throw new Error('set both TTC_CTP_PRICE_ID and TTC_CTP_ANNUAL_PRICE_ID, or neither');
  if (c.ctpPriceId && c.ctpAnnualPriceId) {
    const m = await stripe.get(`/prices/${c.ctpPriceId}`);
    const a = await stripe.get(`/prices/${c.ctpAnnualPriceId}`);
    const ok = m.unit_amount === 24700 && m.recurring && m.recurring.interval === 'month' && a.unit_amount === 247000
      && a.recurring && a.recurring.interval === 'year' && m.product === a.product && m.currency === 'gbp' && a.currency === 'gbp'
      && m.active !== false && a.active !== false;
    if (!ok) throw new Error('configured CostTracker Pro prices are not active £247/month and £2,470/year on one product');
    ctpProduct = m.product;
    o.ctpPrice = { id: m.id, existed: true };
    o.ctpAnnualPrice = { id: a.id, existed: true };
  } else {
    ctpProduct = 'ctp_test_standin';
    o.ctpStandIn = await ensureProduct(ctpProduct, {
      name: 'CostTracker Pro (test stand-in)', metadata: { app: 'ctp', test_standin: 'true' },
    });
    o.ctpPrice = await ensurePrice(c.ctpPriceLookupKey, {
      product: ctpProduct, currency: 'gbp', unit_amount: 24700, recurring: { interval: 'month' }, nickname: 'CTP UK monthly (test)',
    });
    o.ctpAnnualPrice = await ensurePrice(c.ctpAnnualLookupKey, {
      product: ctpProduct, currency: 'gbp', unit_amount: 247000, recurring: { interval: 'year' }, nickname: 'CTP UK annual (test)',
    });
  }
  if (!c.workshopPriceId) {
    o.workshopStandIn = await ensureProduct('ttc_live_workshop_test', {
      name: 'Trade to Company Live (test stand-in)', metadata: { test_standin: 'true' },
    });
    o.workshopPrice = await ensurePrice(c.workshopPriceLookupKey, {
      product: 'ttc_live_workshop_test', currency: 'gbp', unit_amount: 4500, nickname: 'Workshop ticket (test)',
    });
  }

  // Customer portal for the self-serve cancel link. Its own (non-default) configuration,
  // so the shared account's default portal used by other products is untouched.
  let portal = null;
  try { portal = await ttc.portalConfiguration(stripe, c); } catch (e) { if (e.status !== 404) throw e; }
  const features = {
    subscription_cancel: { enabled: true, mode: 'at_period_end', proration_behavior: 'none', cancellation_reason: { enabled: true, options: ['too_expensive', 'unused', 'switched_service', 'other'] } },
    payment_method_update: { enabled: true },
    // Switch to annual (2 months free) from the manage link. continue_trial keeps the free weeks:
    // without it Stripe ends the trial and bills £2,470 on the day they switch.
    subscription_update: { enabled: true, default_allowed_updates: ['price'], proration_behavior: 'none', trial_update_behavior: 'continue_trial', products: [{ product: ctpProduct, prices: [o.ctpPrice.id, o.ctpAnnualPrice.id] }] },
    invoice_history: { enabled: true },
  };
  if (portal) {
    // Re-apply the features every run so an older configuration picks up fixes.
    await stripe.post(`/billing_portal/configurations/${portal.id}`, { features }, undefined, { version: ttc.PORTAL_API_VERSION });
    o.portal = { id: portal.id, existed: true, featuresReapplied: true };
  } else {
    o.portal = {
      id: (await stripe.post('/billing_portal/configurations', {
        business_profile: { headline: 'Develop Coaching: manage your CostTracker Pro plan' },
        features, metadata: { ttc_offer: c.offer },
      }, `ttc-setup-portal-${c.offer}`, { version: ttc.PORTAL_API_VERSION })).id,
      existed: false,
    };
  }

  return report;
}

module.exports = { runSetup };
