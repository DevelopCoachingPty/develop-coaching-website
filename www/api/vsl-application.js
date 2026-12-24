'use strict';
// POST /api/vsl-application/  The /vsl/ application form: checks it, then passes it to FlowBuild.
//   { work_source, business_type, turnover, approach, business_name, first_name, last_name, email, phone,
//     turnstileToken, event_id?, fbp?, fbc?, utm_*?, fbclid?, dc_*? }
//   -> { status: 'ok', route: 'qualified' | 'free-training' }, or { status, message, field? }
// GET  /api/vsl-application/  -> { ready, turnstileSiteKey } so the page knows it can use this endpoint.
//
// Environment (Vercel, Production only, so a preview never writes to the live CRM):
//   VSL_APPLICATION_WEBHOOK_URL   the FlowBuild inbound webhook for applications.
//   VSL_TURNSTILE_SITE_KEY, VSL_TURNSTILE_SECRET   a matching Cloudflare Turnstile pair.
//   VSL_ALLOWED_HOSTS             optional extra hosts for testing, comma separated.
// Without the first three it answers 503 and sends nothing. Nothing personal is written to the logs.
const { verifyTurnstile, TURNSTILE_TEST_PASS, TURNSTILE_TEST_FAIL } = require('./_lib/ttc');
const { createLimiter, clientIp, network } = require('./_lib/rate-limit');

const ACTION = 'vsl-application';
const PRODUCTION_HOSTS = ['develop-coaching.com', 'www.develop-coaching.com'];
const HOOK = /^https:\/\/services\.leadconnectorhq\.com\/hooks\/[A-Za-z0-9]+\/webhook-trigger\/[A-Za-z0-9-]+$/;
const HOOK_TIMEOUT_MS = 8000;
const MAX_BODY = 8192; // a full application with every tracking field is about 3 KB

// The exact answers on the form. tests/vsl-application.test.cjs checks these against www/vsl/index.html,
// so change both together.
const ANSWERS = {
  work_source: ['Word of mouth and repeat clients', 'One or two architects or main contractors', 'Lead sites and directories', 'Our own marketing and ads'],
  business_type: ['Building company (residential or commercial)', 'Trade contractor', 'Property development', 'We sell services to builders', 'Something else'],
  turnover: ['Under £750k', '£750k to £1.5m', '£1.5m to £3m', '£3m to £5m', 'Over £5m'],
  approach: ["Give me a clear plan and I'll put the work in", "I'd rather someone did it all for me", 'I want results fast without changing much', "I'm not sure yet"],
};
// These answers go to the free training page (data-route="free" on the form).
const FREE_ROUTE = ['Property development', 'We sell services to builders', 'Under £750k'];

// Best effort, per server instance (see _lib/rate-limit.js).
const limiters = {
  visitor: createLimiter([[60, 5], [3600, 20]]),
  // Counted only after the bot check, so nobody can use up another person's allowance by typing their details.
  person: createLimiter([[600, 3], [86400, 6]]),
  total: createLimiter([[3600, 60], [86400, 300]]),
};

const TOO_MANY = { status: 'busy', message: 'Too many attempts. Please wait a few minutes and try again.' };
const UNAVAILABLE = { status: 'unavailable', message: 'We could not send your application. Please try again shortly or email hello@develop-coaching.com.' };

// ---------- cleaning ----------

const text = (v, max) => (typeof v === 'string' ? v.slice(0, 2000) : '').normalize('NFC')
  .replace(/[\p{C}<>{}[\]`\\|]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();

/** Names go into messages people read, so they stay plain words: no symbols, and never a working link. */
function plainName(v, max, extra = '') {
  return text(v, 400).replace(/[\u2018\u2019]/g, "'").replace(/https?:\/\/|www\./gi, ' ')
    .replace(new RegExp(`[^\\p{L}\\p{M}' .\\-${extra}]`, 'gu'), ' ')
    .replace(/\.(?=\S)/g, '. ').replace(/\s+/g, ' ').trim().slice(0, max).trim();
}
const hasLetter = (v) => /\p{L}/u.test(v);

const cleanEmail = (v) => {
  const e = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return e.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_~-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(e) ? e : '';
};

/** International form only (the page converts UK and Australian numbers). No UK premium, 070 or 087 numbers. */
function cleanPhone(v) {
  const d = typeof v === 'string' && v.length <= 40 ? v.replace(/[\s().-]/g, '') : '';
  if (!/^\+[1-9]\d{7,14}$/.test(d)) return '';
  if (d.startsWith('+44') && !/^\+44(?!70|87|9)[1-9]\d{8,9}$/.test(d)) return '';
  return d;
}

const matching = (v, re) => (typeof v === 'string' && re.test(v) ? v : '');
const TRACKING = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term',
  'dc_landing_page', 'dc_utm_source', 'dc_utm_medium', 'dc_utm_campaign', 'dc_referrer', 'dc_ai_referrer', 'dc_enquiry_page'];

/** The FlowBuild payload, or { field, message }. Anything not listed here is dropped. */
function readApplication(b, userAgent) {
  const data = {};
  for (const [field, allowed] of Object.entries(ANSWERS)) {
    if (!allowed.includes(b[field])) return { field, message: 'Please answer every question and try again.' };
    data[field] = b[field];
  }
  data.business_name = plainName(b.business_name, 100, '\\p{N}&,()/+');
  data.first_name = plainName(b.first_name, 40);
  data.last_name = plainName(b.last_name, 60);
  data.email = cleanEmail(b.email);
  data.phone = cleanPhone(b.phone);
  if (!hasLetter(data.first_name)) return { field: 'first_name', message: 'Add your first and last name.' };
  if (!hasLetter(data.last_name)) return { field: 'last_name', message: 'Add your first and last name.' };
  if (!/[\p{L}\p{N}]/u.test(data.business_name)) return { field: 'business_name', message: 'Add your business name.' };
  if (!data.email) return { field: 'email', message: 'Check your email address.' };
  if (!data.phone) return { field: 'phone', message: 'Check your mobile number. Outside the UK and Australia, start with + and your country code.' };
  // Decided here from the answers, never taken from the browser.
  const free = Object.keys(ANSWERS).some((field) => FREE_ROUTE.includes(data[field]));
  data.route = free ? 'free-training' : 'qualified';
  data.source = 'vsl-application';
  for (const key of TRACKING) { const v = text(b[key], 200); if (v) data[key] = v; }
  const fbclid = matching(b.fbclid, /^[\w.-]{1,500}$/);
  if (fbclid) data.fbclid = fbclid;
  // Meta ids: empty unless qualified. The page only sends fbp and fbc with advertising consent.
  data.event_id = free ? '' : matching(b.event_id, /^vsl-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  data.fbp = free ? '' : matching(b.fbp, /^fb\.\d\.\d{1,16}\.[\w.-]{1,100}$/);
  data.fbc = free ? '' : matching(b.fbc, /^fb\.\d\.\d{1,16}\.[\w.-]{1,500}$/);
  data.client_user_agent = free ? '' : text(userAgent, 512);
  return { data };
}

// ---------- the endpoint ----------

function settings(env = process.env) {
  const extra = String(env.VSL_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  const hookUrl = env.VSL_APPLICATION_WEBHOOK_URL || '';
  const secret = env.VSL_TURNSTILE_SECRET || '';
  const siteKey = env.VSL_TURNSTILE_SITE_KEY || '';
  return { hosts: [...PRODUCTION_HOSTS, ...extra], hookUrl, secret, siteKey, complete: Boolean(HOOK.test(hookUrl) && secret && siteKey) };
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const s = settings();
  const host = String(req.headers.host || '').toLowerCase();
  // Cloudflare's always-pass and always-fail secrets are for testing only.
  const testSecretLive = PRODUCTION_HOSTS.includes(host) && [TURNSTILE_TEST_PASS, TURNSTILE_TEST_FAIL].includes(s.secret);
  const ready = s.complete && s.hosts.includes(host) && !testSecretLive;
  if (req.method === 'GET') return res.status(200).json({ ready, turnstileSiteKey: ready ? s.siteKey : null });
  if (req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); return res.status(405).json({ error: 'Method not allowed' }); }
  if (!s.hosts.includes(host)) return res.status(400).json({ error: 'Invalid origin' });
  const scheme = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? 'http' : 'https';
  if (req.headers.origin !== `${scheme}://${host}`) return res.status(403).json({ error: 'Invalid origin' });
  if (!ready) {
    console.error('[vsl] application endpoint not configured');
    return res.status(503).json(UNAVAILABLE);
  }
  const ip = clientIp(req);
  if (limiters.visitor.limited(network(ip) || 'unknown')) return res.status(429).json(TOO_MANY);
  if (!/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] || ''))) return res.status(415).json({ error: 'Invalid request' });
  if (Number(req.headers['content-length']) > MAX_BODY) return res.status(413).json({ error: 'Request too large' });
  let body;
  try {
    const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
    if (Buffer.byteLength(raw) > MAX_BODY) return res.status(413).json({ error: 'Request too large' });
    body = JSON.parse(raw);
  } catch { return res.status(400).json({ error: 'Invalid request' }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: 'Invalid request' });

  // Checked before the bot check, because a Turnstile token works once: a typo should not cost a new one.
  const { data, field, message } = readApplication(body, req.headers['user-agent']);
  if (!data) return res.status(400).json({ status: 'invalid', field, message });
  if (!(await verifyTurnstile(body.turnstileToken, ip, s.secret, globalThis.fetch, s.hosts, ACTION))) {
    return res.status(400).json({ status: 'invalid', field: 'turnstile', message: 'Please complete the quick check and try again.' });
  }
  // Both always counted, so using one person's details never hides from the other's limit.
  const repeats = [limiters.person.limited(`email:${data.email}`), limiters.person.limited(`phone:${data.phone}`)];
  if (repeats.includes(true)) return res.status(429).json(TOO_MANY);
  if (limiters.total.limited('all')) {
    console.error('[vsl] application ceiling reached on this instance');
    return res.status(429).json(TOO_MANY);
  }
  try {
    const sent = await fetch(s.hookUrl, {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal: AbortSignal.timeout(HOOK_TIMEOUT_MS),
    });
    if (!sent.ok) throw Object.assign(new Error('webhook refused'), { status: sent.status });
  } catch (e) {
    // Never retried here: the first try may have landed, and a repeat would be a second application.
    console.error('[vsl] application not delivered', e.status || e.name);
    return res.status(502).json(UNAVAILABLE);
  }
  return res.status(200).json({ status: 'ok', route: data.route });
}

module.exports = handler;
module.exports.config = { maxDuration: 20 };
module.exports._test = { ANSWERS, FREE_ROUTE, readApplication, cleanPhone, cleanEmail, plainName };
module.exports._reset = () => Object.values(limiters).forEach((l) => l.reset()); // tests
