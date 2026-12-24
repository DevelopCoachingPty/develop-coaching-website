'use strict';
// Rate limits without a database: in memory, per serverless instance, so best effort only (the site has
// no Vercel KV). They slow a burst from one source; a Vercel firewall rate-limit rule is the outer wall.

/**
 * rules: [[seconds, max], ...]. limited(id) counts one attempt and says whether any rule is now exceeded.
 * Refused attempts count too. Only the newest (largest max + 1) times are kept per id: enough to decide
 * every rule exactly, so a flood from one id cannot grow memory or slow each check down.
 */
function createLimiter(rules, { maxIds = 5000 } = {}) {
  const keep = Math.max(...rules.map(([, max]) => max)) + 1;
  const windowMs = Math.max(...rules.map(([sec]) => sec)) * 1000;
  const hits = new Map();
  return {
    limited(id, now = Date.now()) {
      if (!id) return false;
      const list = (hits.get(id) || []).filter((t) => now - t < windowMs);
      list.push(now);
      if (list.length > keep) list.shift();
      hits.set(id, list);
      if (hits.size > maxIds) hits.delete(hits.keys().next().value);
      return rules.some(([sec, max]) => list.filter((t) => now - t < sec * 1000).length > max);
    },
    size: (id) => (hits.get(id) || []).length, // tests
    reset: () => hits.clear(), // tests
  };
}

/** Vercel sets both headers itself and overwrites anything the caller sends, so they cannot be spoofed. */
function clientIp(req) {
  const h = req.headers || {};
  return String(h['x-real-ip'] || String(h['x-forwarded-for'] || '').split(',')[0] || '').trim();
}

module.exports = { createLimiter, clientIp };
