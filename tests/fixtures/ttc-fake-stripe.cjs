// Simulated Stripe API for tests/ttc-stripe.test.cjs. No network, no keys.
'use strict';
// In-memory stand-in for the slice of the Stripe API this flow uses. It mirrors the
// behaviours the design relies on (customer-restricted promotion codes, idempotency
// keys, list paging newest-first, session expiry). It is a test double, not proof
// of Stripe's behaviour: the real check is scripts/test-purchases.js with a test key.

function parseForm(str) {
  const root = {};
  for (const [rawKey, value] of new URLSearchParams(str || '')) {
    const keys = rawKey.replace(/\]/g, '').split('[');
    let node = root;
    keys.forEach((k, i) => {
      if (i === keys.length - 1) node[k] = value;
      else node = node[k] = node[k] || {};
    });
  }
  const arrays = (v) => {
    if (v && typeof v === 'object') {
      const ks = Object.keys(v);
      const out = ks.length && ks.every((k) => /^\d+$/.test(k)) ? ks.sort((a, b) => a - b).map((k) => arrays(v[k])) : Object.fromEntries(ks.map((k) => [k, arrays(v[k])]));
      return out;
    }
    if (/^\d+$/.test(v)) return Number(v);
    if (v === 'true') return true;
    if (v === 'false') return false;
    return v;
  };
  return arrays(root);
}

function createFake({ start = 1_799_000_000 } = {}) { // 3 Jan 2027, before the 13 Jan close
  let clock = start;
  let seq = 0;
  const db = { products: {}, prices: {}, coupons: {}, customers: {}, promotion_codes: {}, sessions: {}, payment_intents: {}, payment_methods: {}, subscriptions: {}, schedules: {}, portal_configs: {}, portal_sessions: {}, charges: {}, invoices: {} };
  const idem = {};
  const calls = [];
  const hooks = {};
  const id = (p) => `${p}_${String(++seq).padStart(10, '0')}x`;
  const tick = () => ++clock;
  const err = (status, message, code = 'resource_missing', type = 'invalid_request_error') => ({ status, body: { error: { message, code, type } } });
  const list = (items, q) => {
    const sorted = items.sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
    let from = 0;
    if (q.starting_after) from = sorted.findIndex((x) => x.id === q.starting_after) + 1;
    const limit = q.limit || 10;
    const data = sorted.slice(from, from + limit);
    return { object: 'list', data, has_more: from + limit < sorted.length };
  };
  // Stripe metadata values are always strings (and '' deletes a key).
  const meta = (m) => Object.fromEntries(Object.entries(m || {}).filter(([, v]) => v !== '').map(([k, v]) => [k, String(v)]));
  const priceOf = (pid) => db.prices[pid];
  const mergeMeta = (cur, upd) => {
    const out = { ...(cur || {}) };
    for (const [k, v] of Object.entries(upd || {})) { if (v === '') delete out[k]; else out[k] = String(v); }
    return out;
  };

  function expandSession(s, expand = []) {
    const out = { ...s };
    if (expand.includes('line_items') || expand.includes('data.line_items')) {
      out.line_items = { data: s._line_items.map((li) => ({ price: priceOf(li.price), quantity: li.quantity })) };
    }
    if (expand.includes('payment_intent') && s.payment_intent) out.payment_intent = db.payment_intents[s.payment_intent];
    if (expand.includes('subscription') && s.subscription) out.subscription = db.subscriptions[s.subscription];
    delete out._line_items;
    return out;
  }

  function refreshSessions() {
    for (const s of Object.values(db.sessions)) if (s.status === 'open' && s.expires_at <= clock) s.status = 'expired';
  }

  const routes = [
    ['GET', /^\/products\/([^/]+)$/, (m) => db.products[m[1]] || err(404, 'No such product')],
    ['POST', /^\/products$/, (m, b) => {
      if (b.id && db.products[b.id]) return err(400, 'exists', 'resource_already_exists');
      const p = { id: b.id || id('prod'), object: 'product', active: true, created: tick(), name: b.name, description: b.description, metadata: meta(b.metadata) };
      return (db.products[p.id] = p);
    }],
    ['GET', /^\/prices$/, (m, q) => list(Object.values(db.prices).filter((p) => (!q.lookup_keys || q.lookup_keys.includes(p.lookup_key)) && (q.active === undefined || p.active === q.active)), q)],
    ['GET', /^\/prices\/([^/]+)$/, (m) => db.prices[m[1]] || err(404, 'No such price')],
    ['POST', /^\/prices$/, (m, b) => {
      if (!db.products[b.product]) return err(400, 'No such product');
      if (b.lookup_key && Object.values(db.prices).some((x) => x.lookup_key === b.lookup_key)) {
        if (b.transfer_lookup_key !== true && b.transfer_lookup_key !== 'true') return err(400, 'A price with this lookup_key already exists');
        for (const x of Object.values(db.prices)) if (x.lookup_key === b.lookup_key) x.lookup_key = null;
      }
      const p = { id: id('price'), object: 'price', active: true, created: tick(), product: b.product, currency: b.currency, unit_amount: b.unit_amount, lookup_key: b.lookup_key, type: b.recurring ? 'recurring' : 'one_time', recurring: b.recurring || null, nickname: b.nickname, metadata: meta(b.metadata) };
      return (db.prices[p.id] = p);
    }],
    ['GET', /^\/coupons\/([^/]+)$/, (m) => db.coupons[m[1]] || err(404, 'No such coupon')],
    ['POST', /^\/coupons$/, (m, b) => (db.coupons[b.id] = { id: b.id, object: 'coupon', created: tick(), amount_off: b.amount_off, currency: b.currency, duration: b.duration, applies_to: b.applies_to, metadata: meta(b.metadata) })],
    ['GET', /^\/customers$/, (m, q) => list(Object.values(db.customers).filter((x) => x.email === q.email), q)],
    ['POST', /^\/customers$/, (m, b) => { const x = { id: id('cus'), object: 'customer', created: tick(), email: b.email, name: b.name || null, metadata: meta(b.metadata), invoice_settings: { ...(b.invoice_settings || {}) } }; return (db.customers[x.id] = x); }],
    ['GET', /^\/customers\/([^/]+)$/, (m) => db.customers[m[1]] || err(404, 'No such customer')],
    ['POST', /^\/customers\/([^/]+)$/, (m, b) => {
      const x = db.customers[m[1]];
      if (!x) return err(404, 'No such customer');
      if (b.metadata) x.metadata = mergeMeta(x.metadata, b.metadata);
      if (b.invoice_settings) x.invoice_settings = { ...x.invoice_settings, ...b.invoice_settings };
      return x;
    }],
    ['GET', /^\/promotion_codes$/, (m, q) => list(Object.values(db.promotion_codes).filter((p) => (!q.code || p.code === q.code) && (!q.customer || p.customer === q.customer) && (!q.coupon || p.coupon.id === q.coupon) && (q.active === undefined || p.active === q.active)), q)],
    ['POST', /^\/promotion_codes\/([^/]+)$/, (m, b) => {
      const p = db.promotion_codes[m[1]];
      if (!p) return err(404, 'No such promotion code');
      if (b.active !== undefined) p.active = b.active;
      if (b.metadata) p.metadata = mergeMeta(p.metadata, b.metadata);
      return p;
    }],
    ['POST', /^\/promotion_codes$/, (m, b) => {
      if (!db.coupons[b.coupon]) return err(400, 'No such coupon');
      if (Object.values(db.promotion_codes).some((p) => p.code === b.code)) return err(400, 'code exists', 'resource_already_exists');
      const p = { id: id('promo'), object: 'promotion_code', created: tick(), active: true, code: b.code, coupon: db.coupons[b.coupon], customer: b.customer || null, max_redemptions: b.max_redemptions || null, times_redeemed: 0, metadata: meta(b.metadata) };
      return (db.promotion_codes[p.id] = p);
    }],
    ['GET', /^\/checkout\/sessions$/, (m, q) => {
      refreshSessions();
      const items = Object.values(db.sessions).filter((s) => (!q.created || s.created >= q.created.gte) && (!q.status || s.status === q.status) && (!q.payment_intent || s.payment_intent === q.payment_intent) && (!q.customer || s.customer === q.customer));
      const page = list(items, q);
      return { ...page, data: page.data.map((s) => expandSession(s, q.expand || [])) };
    }],
    ['GET', /^\/checkout\/sessions\/([^/]+)$/, (m, q) => { refreshSessions(); const s = db.sessions[m[1]]; return s ? expandSession(s, q.expand || []) : err(404, 'No such session'); }],
    ['POST', /^\/checkout\/sessions\/([^/]+)\/expire$/, (m) => {
      const s = db.sessions[m[1]];
      if (!s || s.status !== 'open') return err(400, 'Only open sessions can be expired', 'checkout_session_not_open');
      s.status = 'expired';
      return expandSession(s);
    }],
    ['POST', /^\/checkout\/sessions$/, (m, b) => {
      if (b.expires_at && (b.expires_at - clock < 1800 || b.expires_at - clock > 86400)) return err(400, 'expires_at out of range', 'parameter_invalid');
      if (b.allow_promotion_codes && b.discounts) return err(400, 'cannot combine', 'parameter_invalid');
      if (b.consent_collection && b.consent_collection.terms_of_service === 'required' && hooks.noTermsUrl) return err(400, 'You cannot collect consent to your terms of service unless a URL is set in the Stripe Dashboard.', 'parameter_invalid');
      let amount = 0;
      for (const li of b.line_items) { const p = priceOf(li.price); if (!p) return err(400, 'No such price'); amount += p.unit_amount * li.quantity; }
      let promo = null;
      if (b.discounts) {
        promo = db.promotion_codes[b.discounts[0].promotion_code];
        if (!promo || !promo.active) return err(400, 'invalid promotion code');
        if (promo.customer && promo.customer !== b.customer) return err(400, 'This promotion code cannot be redeemed by this customer.', 'promotion_code_customer_not_eligible');
        if (promo.max_redemptions && promo.times_redeemed >= promo.max_redemptions) return err(400, 'used up');
        amount -= promo.coupon.amount_off;
      }
      const s = { id: id('cs_test'), object: 'checkout.session', created: tick(), status: 'open', payment_status: 'unpaid', mode: b.mode, customer: b.customer, client_reference_id: b.client_reference_id, metadata: meta(b.metadata), expires_at: b.expires_at || clock + 86400, amount_total: amount, currency: 'gbp', url: null, custom_text: b.custom_text, custom_fields: b.custom_fields || [], invoice_creation: b.invoice_creation || null, consent_collection: b.consent_collection || null, payment_intent_data: b.payment_intent_data, subscription_data: b.subscription_data, _promo: promo && promo.id, _line_items: b.line_items, customer_details: { email: b.customer ? db.customers[b.customer].email : b.customer_email } };
      s.url = `https://checkout.stripe.com/c/pay/${s.id}`;
      db.sessions[s.id] = s;
      if (hooks.afterSessionCreate) hooks.afterSessionCreate(s);
      return expandSession(s);
    }],
    ['GET', /^\/subscriptions$/, (m, q) => {
      const items = Object.values(db.subscriptions).filter((x) => (!q.customer || x.customer === q.customer) && (q.status === 'all' || !q.status || x.status === q.status));
      const page = list(items, q);
      return { ...page, data: page.data.map((x) => ({ ...x, customer: (q.expand || []).includes('data.customer') ? db.customers[x.customer] : x.customer, default_payment_method: (q.expand || []).includes('data.default_payment_method') ? db.payment_methods[x.default_payment_method] : x.default_payment_method })) };
    }],
    ['GET', /^\/subscriptions\/([^/]+)$/, (m) => db.subscriptions[m[1]] || err(404, 'No such subscription')],
    ['POST', /^\/subscriptions\/([^/]+)$/, (m, b) => {
      const x = db.subscriptions[m[1]];
      if (!x) return err(404, 'No such subscription');
      // Like Stripe: a canceled subscription accepts metadata (and cancellation_details) only.
      if (x.status === 'canceled' && Object.keys(b).some((k) => !['metadata', 'cancellation_details'].includes(k))) return err(400, 'A canceled subscription can only update its cancellation_details and metadata.', 'resource_missing');
      const prev = { cancel_at_period_end: x.cancel_at_period_end };
      if (b.metadata) x.metadata = mergeMeta(x.metadata, b.metadata);
      if (b.cancel_at_period_end !== undefined) x.cancel_at_period_end = b.cancel_at_period_end;
      if (hooks.onSubscriptionUpdate) hooks.onSubscriptionUpdate(x, prev);
      return x;
    }],
    ['GET', /^\/charges$/, (m, q) => list(Object.values(db.charges).filter((x) => !q.payment_intent || x.payment_intent === q.payment_intent), q)],
    ['GET', /^\/charges\/([^/]+)$/, (m) => db.charges[m[1]] || err(404, 'No such charge')],
    ['POST', /^\/invoices\/([^/]+)\/void$/, (m) => {
      const x = db.invoices[m[1]];
      if (!x) return err(404, 'No such invoice');
      if (!['open', 'uncollectible'].includes(x.status)) return err(400, `You can only void open or uncollectible invoices (this one is ${x.status})`);
      x.status = 'void'; x.next_payment_attempt = null;
      return x;
    }],
    ['GET', /^\/invoices\/([^/]+)$/, (m) => db.invoices[m[1]] || err(404, 'No such invoice')],
    ['POST', /^\/invoices\/([^/]+)$/, (m, b) => { const x = db.invoices[m[1]]; if (!x) return err(404, 'No such invoice'); if (b.metadata) x.metadata = mergeMeta(x.metadata, b.metadata); if (b.auto_advance !== undefined) x.auto_advance = b.auto_advance === true || b.auto_advance === 'true'; return x; }],
    ['POST', /^\/payment_intents\/([^/]+)$/, (m, b) => { const x = db.payment_intents[m[1]]; if (!x) return err(404, 'No such payment intent'); if (b.metadata) x.metadata = mergeMeta(x.metadata, b.metadata); return x; }],
    ['GET', /^\/invoices$/, (m, q) => list(Object.values(db.invoices).filter((x) => (!q.subscription || x.subscription === q.subscription) && (!q.status || x.status === q.status)), q)],
    ['GET', /^\/payment_methods\/([^/]+)$/, (m) => db.payment_methods[m[1]] || err(404, 'No such payment method')],
    ['DELETE', /^\/subscriptions\/([^/]+)$/, (m) => {
      const x = db.subscriptions[m[1]];
      if (!x) return err(404, 'No such subscription');
      x.status = 'canceled';
      return x;
    }],
    ['POST', /^\/subscriptions$/, (m, b) => {
      if (hooks.beforeSubscriptionCreate) hooks.beforeSubscriptionCreate(b);
      if (b.trial_end && b.trial_end <= clock + 2 * 86400) return err(400, 'trial_end must be 48h in future');
      const x = { id: id('sub'), object: 'subscription', created: tick(), customer: b.customer, status: b.trial_end ? 'trialing' : 'active', trial_end: b.trial_end || null, items: { data: b.items.map((i) => ({ price: priceOf(i.price), quantity: i.quantity })) }, default_payment_method: b.default_payment_method || null, cancel_at_period_end: false, schedule: null, metadata: meta(b.metadata), trial_settings: b.trial_settings, payment_settings: b.payment_settings || null, off_session: b.off_session };
      return (db.subscriptions[x.id] = x);
    }],
    ['POST', /^\/subscription_schedules$/, (m, b) => {
      const sub = db.subscriptions[b.from_subscription];
      if (!sub || sub.schedule) return err(400, 'subscription already has a schedule');
      if (sub.status === 'canceled') return err(400, 'You cannot create a subscription schedule from a canceled subscription.');
      const sc = { id: id('sub_sched'), object: 'subscription_schedule', created: tick(), status: 'active', subscription: sub.id, end_behavior: 'release', metadata: {}, phases: [{ start_date: sub.created, items: sub.items.data.map((i) => ({ price: i.price.id, quantity: 1 })) }] };
      sub.schedule = sc.id;
      return (db.schedules[sc.id] = sc);
    }],
    ['POST', /^\/subscription_schedules\/([^/]+)\/cancel$/, (m) => {
      const sc = db.schedules[m[1]];
      if (!sc) return err(404, 'No such schedule');
      if (sc.status === 'canceled') return err(400, 'You cannot cancel a canceled schedule.', 'resource_missing');
      sc.status = 'canceled';
      // Like Stripe: cancelling the schedule ends the subscription and detaches the schedule.
      if (db.subscriptions[sc.subscription]) { db.subscriptions[sc.subscription].status = 'canceled'; db.subscriptions[sc.subscription].schedule = null; }
      return sc;
    }],
    ['GET', /^\/subscription_schedules\/([^/]+)$/, (m) => db.schedules[m[1]] || err(404, 'No such schedule')],
    ['POST', /^\/subscription_schedules\/([^/]+)$/, (m, b) => {
      const sc = db.schedules[m[1]];
      if (!sc) return err(404, 'No such schedule');
      if (b.phases && b.phases[0].start_date === undefined) return err(400, 'first phase needs start_date');
      Object.assign(sc, { end_behavior: b.end_behavior || sc.end_behavior, metadata: mergeMeta(sc.metadata, b.metadata), phases: b.phases || sc.phases });
      return sc;
    }],
    ['GET', /^\/billing_portal\/configurations$/, (m, q) => list(Object.values(db.portal_configs).filter((x) => q.is_default === undefined || x.is_default === q.is_default), q)],
    ['POST', /^\/billing_portal\/configurations\/([^/]+)$/, (m, b) => {
      const x = db.portal_configs[m[1]];
      if (!x) return err(404, 'No such configuration');
      if (b.features) x.features = b.features;
      return x;
    }],
    ['POST', /^\/billing_portal\/configurations$/, (m, b) => { const x = { id: id('bpc'), created: tick(), active: true, is_default: false, features: b.features, metadata: meta(b.metadata) }; return (db.portal_configs[x.id] = x); }],
    ['POST', /^\/billing_portal\/sessions$/, (m, b) => {
      if (!db.portal_configs[b.configuration]) return err(400, 'No such configuration');
      const x = { id: id('bps'), created: tick(), customer: b.customer, configuration: b.configuration, flow: b.flow_data || null, url: `https://billing.stripe.com/p/session/test_${seq}` };
      return (db.portal_sessions[x.id] = x);
    }],
  ];

  const notifications = [];
  async function fetch(url, opts = {}) {
    const u = new URL(url);
    if (u.hostname !== 'api.stripe.com') { // the email-tool webhook
      notifications.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({}) };
    }
    const path = u.pathname.replace(/^\/v1/, '');
    const method = opts.method || 'GET';
    const params = method === 'GET' ? parseForm(u.search.slice(1)) : parseForm(String(opts.body || ''));
    const key = opts.headers && opts.headers['Idempotency-Key'];
    calls.push({ method, path, params, idempotencyKey: key, version: opts.headers && opts.headers['Stripe-Version'] });
    // API-version rules taken from Stripe's changelog (2025-09-30.clover).
    const version = (opts.headers && opts.headers['Stripe-Version']) || '';
    const clover = version.slice(0, 10) >= '2025-09-30';
    const portalConfigCall = /^\/billing_portal\/configurations/.test(path);
    if (method === 'POST' && portalConfigCall && !clover && JSON.stringify(params).includes('trial_update_behavior')) {
      return reply(err(400, 'Received unknown parameter: features[subscription_update][trial_update_behavior]', 'parameter_unknown'));
    }
    if (method === 'POST' && /^\/subscription_schedules/.test(path) && clover && (params.phases || []).some((ph) => ph.iterations !== undefined)) {
      return reply(err(400, 'Received unknown parameter: phases[0][iterations]', 'parameter_unknown'));
    }
    let result;
    const fingerprint = `${method} ${path} ${JSON.stringify(params)}`;
    if (key && idem[key] && idem[key].fingerprint !== fingerprint) {
      result = err(400, 'Keys for idempotent requests can only be used with the same parameters they were first used with.', 'idempotency_key_in_use', 'idempotency_error');
    } else if (key && idem[key]) result = idem[key].result;
    else {
      const route = routes.find(([mm, re]) => mm === method && re.test(path));
      result = route ? route[2](path.match(route[1]), params) : err(404, `no fake route ${method} ${path}`);
      if (key && !(result && result.status && result.body)) idem[key] = { result, fingerprint };
    }
    if (portalConfigCall && !clover && result && !(result.status && result.body)) {
      // Older versions do not show the field in responses either.
      const strip = (x) => { const y = JSON.parse(JSON.stringify(x)); if (y.features && y.features.subscription_update) delete y.features.subscription_update.trial_update_behavior; return y; };
      result = result.object === 'list' ? { ...result, data: result.data.map(strip) } : strip(result);
    }
    return reply(result);
  }
  function reply(result) {
    const isErr = result && result.status && result.body;
    const body = JSON.parse(JSON.stringify(isErr ? result.body : result));
    return { ok: !isErr, status: isErr ? result.status : 200, json: async () => body };
  }

  /** Simulate the buyer finishing Stripe Checkout with a test card. */
  function complete(sessionId, { last4 = '4242', businessName = 'Test Builders Ltd', billingName } = {}) {
    const s = db.sessions[sessionId];
    if (billingName !== undefined) s.customer_details = { ...(s.customer_details || {}), name: billingName };
    if (s.status !== 'open') throw new Error(`session ${sessionId} is ${s.status}`);
    for (const f of s.custom_fields || []) {
      if (f.key === 'business_name') f.text = { ...(f.text || {}), value: businessName };
      if (!f.optional && !(f.text && f.text.value)) throw new Error(`required field ${f.key} empty`);
    }
    if (s.consent_collection && s.consent_collection.terms_of_service === 'required') s.consent = { terms_of_service: 'accepted' };
    const pm = { id: id('pm'), object: 'payment_method', card: { last4 } };
    db.payment_methods[pm.id] = pm;
    s.status = 'complete';
    s.payment_status = 'paid';
    if (s.mode === 'payment') {
      const pi = { id: id('pi'), object: 'payment_intent', amount: s.amount_total, payment_method: pm.id, setup_future_usage: s.payment_intent_data && s.payment_intent_data.setup_future_usage, metadata: meta(s.payment_intent_data && s.payment_intent_data.metadata) };
      db.payment_intents[pi.id] = pi;
      s.payment_intent = pi.id;
      const ch = { id: id('ch'), object: 'charge', amount: s.amount_total, payment_intent: pi.id, invoice: null, refunded: false, customer: s.customer };
      db.charges[ch.id] = ch;
    } else {
      const sub = { id: id('sub'), object: 'subscription', created: tick(), customer: s.customer, status: 'active', items: { data: s._line_items.map((li) => ({ price: priceOf(li.price), quantity: 1 })) }, default_payment_method: pm.id, schedule: null, cancel_at_period_end: false, metadata: meta(s.subscription_data && s.subscription_data.metadata) };
      db.subscriptions[sub.id] = sub;
      s.subscription = sub.id;
      payInvoice(sub.id, s.amount_total);
    }
    if (s._promo) db.promotion_codes[s._promo].times_redeemed += 1;
    return s;
  }

  /** An instalment invoice paid by card: invoice + charge, like Stripe. */
  function payInvoice(subId, amount) {
    const sub = db.subscriptions[subId];
    const inv = { id: id('in'), object: 'invoice', created: tick(), subscription: subId, customer: sub.customer, status: 'paid', amount_due: amount, amount_paid: amount, attempt_count: 1, hosted_invoice_url: null, next_payment_attempt: null };
    inv.status_transitions = { paid_at: inv.created };
    const ch = { id: id('ch'), object: 'charge', amount, payment_intent: null, invoice: inv.id, refunded: false, customer: sub.customer };
    inv.charge = ch.id;
    db.invoices[inv.id] = inv;
    db.charges[ch.id] = ch;
    return inv;
  }
  /** A later instalment that the card declines (Stripe will retry). */
  function failInvoice(subId, amount = 90000) {
    const sub = db.subscriptions[subId];
    const inv = { id: id('in'), object: 'invoice', created: tick(), subscription: subId, customer: sub.customer, status: 'open', amount_due: amount, amount_paid: 0, attempt_count: 1, hosted_invoice_url: `https://invoice.stripe.com/i/test_${seq}`, next_payment_attempt: clock + 3 * 86400 };
    db.invoices[inv.id] = inv;
    sub.status = 'past_due'; // the account setting: a failed renewal leaves the plan past due
    return inv;
  }
  /** Stripe's last retry failed: no automatic attempt left; the plan stays past due (not cancelled). */
  function retriesExhausted(invId) { const inv = db.invoices[invId]; inv.attempt_count = 4; inv.next_payment_attempt = null; return inv; }
  /** The buyer pays an open invoice through the pay link. */
  function payOpen(invId) { const inv = db.invoices[invId]; inv.status = 'paid'; inv.amount_paid = inv.amount_due; inv.next_payment_attempt = null; db.subscriptions[inv.subscription].status = 'active'; return inv; }
  /** Full refund of a charge (Dashboard or API). */
  function refund(chargeId, amount) {
    const ch = db.charges[chargeId];
    ch.amount_refunded = amount == null ? ch.amount : amount;
    ch.refunded = ch.amount_refunded >= ch.amount;
    return ch;
  }
  /** Stripe ending a subscription (trial end after cancel, or immediate cancel). */
  function endSubscription(subId) { db.subscriptions[subId].status = 'canceled'; }
  /** Stripe forgets idempotency keys after 24 hours. */
  function clearIdempotency() { for (const k of Object.keys(idem)) delete idem[k]; }
  return { fetch, db, calls, hooks, notifications, endSubscription, clearIdempotency, payInvoice, failInvoice, retriesExhausted, payOpen, refund, complete, advance: (sec) => { clock += sec; }, now: () => clock, parseForm };
}

module.exports = { createFake, parseForm };
