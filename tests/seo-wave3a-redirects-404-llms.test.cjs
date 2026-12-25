const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WWW = path.join(__dirname, '..', 'www');
const SITE = 'https://develop-coaching.com';
const OWN_HOSTS = new Set(['develop-coaching.com', 'www.develop-coaching.com']);
const TOOLS = 'https://tools.develop-coaching.com';
const JOBS = 'https://leads.develop-coaching.com/free-monday-jobs';
const HELD_TOOLS = ['/architect-finder', '/ballpark', '/rival-benchmark'];
const OPEN_TOOLS = new Set([
  'builder-freedom', 'cash-flow-squeeze', 'cis-risk-check', 'contract-check', 'cost-guide',
  'enquiry-qualifier', 'fire-calculator', 'hidden-site-costs', 'hire-calculator', 'job-post-mortem',
  'late-payment-chaser', 'margin-check', 'payment-notice-dates', 'price-rise-letter', 'quote-check',
  'rams-draft', 'review-request', 'scale-scorecard', 'snagging-list', 'stage-payment-planner',
  'tender-answer-polisher', 'true-day-rate', 'variation-order', 'website-trust-check',
]);
const DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]|&[mn]dash;|&#(?:8211|8212|x2013|x2014);`, 'i');
const BANNED = /\bVAT\b|jarvis|planning pipe|\bMCP\b|ex-builder|off[ -]the[ -]tools|peakspan|developcoaching\.com\.au|develop-coaching\.co\.uk/i;

const read = (name) => fs.readFileSync(path.join(WWW, name), 'utf8');
const config = JSON.parse(read('vercel.json'));
const bulk = JSON.parse(read(config.bulkRedirectsPath));
const isPattern = (source) => /[:(*]/.test(source);

// The path-to-regexp subset used in vercel.json. Vercel matches sources case-insensitively.
function sourceRegex(source) {
  let out = '';
  for (let i = 0; i < source.length;) {
    if (source.startsWith('{/}?', i)) { out += '/?'; i += 4; continue; }
    const name = /^:(\w+)/.exec(source.slice(i));
    if (!name) { out += source[i].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'); i += 1; continue; }
    i += name[0].length;
    if (source[i] === '(') {
      let depth = 0;
      let end = i;
      do {
        if (source[end] === '(' && source[end - 1] !== '\\') depth += 1;
        if (source[end] === ')' && source[end - 1] !== '\\') depth -= 1;
        end += 1;
      } while (depth);
      out += `(?<${name[1]}>${source.slice(i + 1, end - 1)})`;
      i = end;
    } else if (source[i] === '*') {
      out = out.replace(/\\\/$/, '') + `(?:\\/(?<${name[1]}>.*))?`;
      i += 1;
    } else {
      out += `(?<${name[1]}>[^/]+?)`;
    }
  }
  return new RegExp(`^${out}$`, 'i');
}

const rules = config.redirects.map((rule) => ({
  ...rule,
  regex: sourceRegex(rule.source),
  host: (rule.has || []).find((item) => item.type === 'host')?.value,
}));

function redirectFor(host, pathname) {
  const hit = bulk.find((rule) => {
    const url = new URL(rule.source, SITE);
    return url.host === host && url.pathname === pathname;
  });
  if (hit) return hit.destination;
  const rule = rules.find((item) => (!item.host || new RegExp(`^${item.host}$`).test(host)) && item.regex.test(pathname));
  if (!rule) return null;
  const groups = rule.regex.exec(pathname).groups || {};
  return rule.destination.replace(/:(\w+)\*?/g, (all, name) => (name in groups ? groups[name] || '' : all));
}

function fileFor(pathname) {
  const relative = decodeURIComponent(pathname).slice(1);
  const file = path.join(WWW, relative, pathname.endsWith('/') ? 'index.html' : '');
  return fs.existsSync(file) && fs.statSync(file).isFile() ? file : null;
}

const isIndexable = (file) => !/<meta[^>]+name=["']robots["'][^>]*noindex/i.test(fs.readFileSync(file, 'utf8'));

// Problem with a destination, or null when it is a real page reached in one hop.
function destinationProblem(destination) {
  if (!/^(\/|https:\/\/)/.test(destination)) return 'not an absolute path or https URL';
  const url = new URL(destination, SITE);
  if (!OWN_HOSTS.has(url.host)) return null;
  const next = redirectFor(url.host, url.pathname);
  if (next) return `chains on to ${next}`;
  if (config.rewrites.some((rule) => rule.source === url.pathname)) return null;
  return fileFor(url.pathname) ? null : 'no such file in www';
}

test('every fixed redirect destination is a real page reached in one hop', () => {
  const fixed = [...config.redirects, ...bulk].filter((rule) => !/:\w/.test(rule.destination.replace(/^https:/, '')));
  assert.ok(fixed.length > 1100);
  const problems = fixed.map((rule) => [rule.source, rule.destination, destinationProblem(rule.destination)]).filter((row) => row[2]);
  assert.deepEqual(problems, []);
});

test('no redirect source loops back to itself', () => {
  for (const rule of rules.filter((item) => !isPattern(item.source))) {
    const source = rule.source.replace('{/}?', '/').replace('//', '/');
    let url = new URL(source, rule.host ? 'https://developcoaching.com.au' : SITE);
    const seen = new Set();
    for (let next = redirectFor(url.host, url.pathname); next; next = redirectFor(url.host, url.pathname)) {
      assert.ok(!seen.has(url.href), `loop at ${rule.source}`);
      seen.add(url.href);
      url = new URL(next, url);
    }
    assert.ok(seen.size <= 1, `${rule.source} takes ${seen.size} hops`);
  }
});

test('repaired coaching addresses reach the right indexable page', () => {
  const expected = {
    '/book-scales-session': '/schedule-a-call/',
    '/dtc-call-only': '/schedule-a-call/',
    '/elementor-3066': '/schedule-a-call/',
    '/www.develop-coaching.com/about-me': '/about-greg-wilkes/',
    '/about-me': '/about-greg-wilkes/',
    '/the-build-and-scale-summit': '/5-pillars-free-trainings/',
    '/elementor-13208': '/va/',
    '/how-to-understand-a-pl-report': '/profit-and-loss-statement-for-small-construction-company/',
    '/home-v2': '/',
    // One from each group of old building firm addresses.
    '/loft-conversions.html': '/design-and-build-contractor/',
    '/about.html': '/about-greg-wilkes/',
    '/turn-40k-investment-into-260k-roi-within-10-weeks': '/how-to-get-into-property-development/',
    '/blog/new-kitchen-advice.html': '/blog/',
  };
  for (const [source, destination] of Object.entries(expected)) {
    for (const variant of [source, `${source}/`]) {
      assert.equal(redirectFor('develop-coaching.com', variant), destination, variant);
    }
    assert.ok(isIndexable(fileFor(destination)), `${destination} is noindex`);
  }
});

function assertCleanCopy(text) {
  assert.doesNotMatch(text, DASHES);
  assert.doesNotMatch(text, BANNED);
  assert.doesNotMatch(text, /https?:\/\/www\.develop-coaching\.com/);
}

test('404 page is noindex, clean and links to live destinations', () => {
  const html = read('404.html');
  assert.match(html, /<meta name="robots" content="noindex, nofollow">/);
  assertCleanCopy(html);
  const links = [...html.matchAll(/<a\b[^>]*href="([^"]+)"/g)].map((match) => match[1]);
  for (const link of [TOOLS, JOBS, '/schedule-a-call/', '/', '/client-wins/', '/blog/']) assert.ok(links.includes(link), link);
  // Root-relative or https only, so the page works from any broken address.
  for (const [, url] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    assert.match(url, /^(\/|https:\/\/)/);
    if (url.startsWith('/')) assert.ok(fileFor(url), url);
    if (url.startsWith('/') && links.includes(url)) assert.equal(destinationProblem(url), null, url);
  }
});

test('llms.txt lists only open, indexable pages and is served directly', () => {
  const text = read('llms.txt');
  assert.match(text, /^# Develop Coaching\n\n> /);
  assertCleanCopy(text);
  assert.equal(fs.existsSync(path.join(WWW, 'llms-full.txt')), false);
  assert.equal(redirectFor('develop-coaching.com', '/llms.txt'), null);
  assert.ok(!config.rewrites.some((rule) => sourceRegex(rule.source).test('/llms.txt')));
  const urls = [...text.matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1]);
  assert.ok(urls.length > 40);
  assert.equal(new Set(urls).size, urls.length);
  for (const value of urls) {
    if (value === TOOLS || value === JOBS) continue;
    const url = new URL(value);
    if (url.origin === TOOLS) {
      assert.ok(!HELD_TOOLS.includes(url.pathname) && OPEN_TOOLS.has(url.pathname.slice(1)), value);
      continue;
    }
    assert.equal(url.origin, SITE, value);
    assert.equal(destinationProblem(value), null, value);
    assert.ok(isIndexable(fileFor(url.pathname)), `${value} is noindex`);
  }
});

function jpegSize(buffer) {
  assert.equal(buffer.readUInt16BE(0), 0xffd8, 'starts as a JPEG');
  assert.equal(buffer.readUInt16BE(buffer.length - 2), 0xffd9, 'is not cut short');
  for (let at = 2; at < buffer.length; at += 2 + buffer.readUInt16BE(at + 2)) {
    const marker = buffer[at + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buffer.readUInt16BE(at + 5), width: buffer.readUInt16BE(at + 7) };
    }
  }
  return assert.fail('no frame header');
}

test('podcast thumbnails stay small at full size', () => {
  for (const name of ['2026/05/19.jpg', '2026/05/18.jpg', '2026/04/17.jpg']) {
    const buffer = fs.readFileSync(path.join(WWW, 'wp-content/uploads', name));
    assert.ok(buffer.length < 200_000, `${name} is ${buffer.length} bytes`);
    assert.deepEqual(jpegSize(buffer), { height: 2000, width: 2000 }, name);
  }
});
