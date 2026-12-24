'use strict';
// Rate limits without a database: in memory, per serverless instance, so best effort only (the site has
// no Vercel KV). They slow a burst from one source; a Vercel firewall rate-limit rule is the outer wall.
const { isIP } = require('net');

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
      hits.delete(id); // re-added at the end, so the id dropped past maxIds is always the least recently seen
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

/**
 * The visitor a per-address limit counts. IPv4 stays as it is; IPv6 is grouped by its /64, the block one
 * connection is normally given. An IPv4 address written as IPv6 is that IPv4 address, however it is spelt.
 */
function network(address) {
  const plain = String(address || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(plain) !== 6) return plain;
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(plain); // "::ffff:192.0.2.1"
  const text = dotted ? `${dotted[1]}${((+dotted[2] << 8) | +dotted[3]).toString(16)}:${((+dotted[4] << 8) | +dotted[5]).toString(16)}` : plain;
  const [head, tail] = text.split('::').map((part) => (part ? part.split(':') : []));
  const groups = (tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head).map((g) => parseInt(g, 16));
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.');
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
}
const clientNetwork = (req) => network(clientIp(req));

module.exports = { createLimiter, clientIp, clientNetwork, network };
