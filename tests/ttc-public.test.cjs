const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const site = path.join(__dirname, '..', 'www');
const read = file => fs.readFileSync(path.join(site, file), 'utf8');

test('only the Trade to Company course is discoverable among its related pages', () => {
  const maps = fs.readdirSync(site).filter(file => file.endsWith('sitemap.xml')).map(read).join('\n');
  const course = read('trade-to-company/index.html');
  const url = 'https://develop-coaching.com/trade-to-company/';
  const robots = course.match(/<meta\b[^>]*name=["']robots["'][^>]*>/gi) || [];
  for (const tag of robots) assert.doesNotMatch(tag, /noindex|nofollow/i);
  assert.ok(course.includes(`<link rel="canonical" href="${url}">`));
  const entry = `<loc>${url}</loc>`;
  assert.ok(read('page-sitemap.xml').includes(entry));
  assert.equal(maps.indexOf(entry), maps.lastIndexOf(entry));

  for (const slug of ['trade-to-company-terms', 'trade-to-company-welcome',
    'trade-to-company-call-booked', 'live-workshop-jan-replay']) {
    assert.match(read(`${slug}/index.html`), /<meta name="robots" content="noindex,nofollow"/i, slug);
    assert.ok(!maps.includes(`/${slug}/`), slug);
  }
});

test('every How We Help menu points to Trade to Company', () => {
  const expectedCounts = new Map([
    ['index.html', 3],
    ['about-greg-wilkes/index.html', 3],
    ['courses/win-big-clients/index.html', 3],
    ['win-big-clients/index.html', 1],
  ]);
  const files = fs.readdirSync(site, { recursive: true }).filter(file => /\.html?$/i.test(file));
  for (const file of files) {
    const html = read(file);
    const labels = html.match(/<a\b[^>]*>\s*How We Help\s*</gi) || [];
    // Start at the parent li so a stale active class on the parent is caught too.
    const menus = html.match(/<li\b[^>]*>\s*<a\b[^>]*>\s*How We Help\s*<[\s\S]*?<\/ul>/gi) || [];
    assert.equal(menus.length, labels.length, `Unrecognised How We Help markup in ${file}`);
    if (expectedCounts.has(file)) {
      assert.equal(menus.length, expectedCounts.get(file), file);
      expectedCounts.delete(file);
    }
    for (const menu of menus) {
      assert.match(menu, /<a\b[^>]*\shref=["']\/trade-to-company\/["'][^>]*>\s*Trade to Company\s*<\/a>/, file);
      assert.doesNotMatch(menu, /win-big-clients|Win\s+Big\s+Clients/i, file);
      if (file === 'win-big-clients/index.html' || file === 'courses/win-big-clients/index.html') {
        assert.doesNotMatch(menu, /current-menu-(?:ancestor|parent|item)|elementor-item-active|aria-current=["']page["']/i, file);
      }
    }
  }
  assert.deepEqual([...expectedCounts.keys()], [], 'Missing menu pages');
});

test('course previews and site search use the page title and description', () => {
  const head = read('trade-to-company/index.html').split('</head>')[0];
  const metaTags = head.match(/<meta\b[^>]*>/gi) || [];
  const meta = key => {
    const tags = metaTags.filter(tag =>
      tag.includes(`name="${key}"`) || tag.includes(`property="${key}"`));
    assert.equal(tags.length, 1, key);
    const content = tags[0].match(/content="([^"]+)"/)?.[1];
    assert.ok(content, key);
    return content;
  };
  const title = head.match(/<title>([^<]+)<\/title>/)?.[1];
  assert.ok(title);
  const description = meta('description');
  const url = 'https://develop-coaching.com/trade-to-company/';
  const image = 'trade-to-company/assets/og-trade-to-company.jpg';
  for (const prefix of ['og', 'twitter']) {
    assert.equal(meta(`${prefix}:title`), title);
    assert.equal(meta(`${prefix}:description`), description);
    assert.equal(meta(`${prefix}:url`), url);
    assert.equal(meta(`${prefix}:image`), `https://develop-coaching.com/${image}`);
  }
  assert.equal(meta('og:image:width'), '1200');
  assert.equal(meta('og:image:height'), '630');
  const photo = fs.statSync(path.join(site, image));
  assert.ok(photo.isFile() && photo.size > 0 && photo.size < 200000);
  const entries = JSON.parse(read('search-index.json')).filter(row => row.u === '/trade-to-company/');
  assert.deepEqual(entries, [{ t: title, u: '/trade-to-company/', s: description, k: 'pages' }]);
});
