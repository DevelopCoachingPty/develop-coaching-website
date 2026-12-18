const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const target = require('../scripts/set_help_menu.cjs');

const site = path.join(__dirname, '..', 'www');
const read = file => fs.readFileSync(path.join(site, file), 'utf8');

test('the course and related pages stay out of search after enrolment closes', () => {
  const maps = fs.readdirSync(site).filter(file => file.endsWith('sitemap.xml')).map(read).join('\n');
  const search = JSON.parse(read('search-index.json')).map(row => row.u);
  const course = read('trade-to-company/index.html');
  const url = 'https://develop-coaching.com/trade-to-company/';
  const robots = course.split('</head>')[0].match(/<meta\b[^>]*name=["']robots["'][^>]*>/gi);
  assert.deepEqual(robots, ['<meta name="robots" content="noindex,nofollow">']);
  assert.ok(course.includes(`<link rel="canonical" href="${url}">`));

  for (const slug of ['trade-to-company', 'trade-to-company-terms', 'trade-to-company-welcome',
    'trade-to-company-call-booked', 'live-workshop-jan-replay']) {
    assert.match(read(`${slug}/index.html`), /<meta name="robots" content="noindex,nofollow"/i, slug);
    assert.ok(!maps.includes(`/${slug}/`), slug);
    assert.ok(!search.includes(`/${slug}/`), slug);
  }
});

test('every How We Help menu has the configured link and correct active state', () => {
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
      assert.doesNotMatch(menu, /trade-to-company|Trade\s+to\s+Company/i, file);
      const items = menu.match(/<li\b[^>]*\bmenu-item-5612\b[^>]*>.*?<\/li>/g) || [];
      assert.equal(items.length, 1, file);
      const item = items[0];
      assert.equal(item.match(/href="([^"]+)"/)?.[1], target.url, file);
      const label = item.match(/>([^<>]+)<\/a>/)?.[1];
      assert.equal(label?.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'), target.label, file);
      const active = file === target.url.slice(1) + 'index.html';
      for (const marker of ['current-menu-item', 'elementor-item-active', 'aria-current="page"']) {
        assert.equal(item.includes(marker), active, file);
      }
      for (const marker of ['current-menu-ancestor', 'current-menu-parent']) {
        assert.equal(menu.split('>')[0].includes(marker), active, file);
      }
    }
  }
  assert.deepEqual([...expectedCounts.keys()], [], 'Missing menu pages');
});

test('changing the menu target moves active styling and preserves other links', () => {
  const html = read('courses/win-big-clients/index.html');
  const page = '/courses/win-big-clients/';
  const away = target.update(html, page, 'Tips & Tools', '/tips/');
  assert.equal(away.match(/>Tips &amp; Tools<\/a>/g)?.length, 3);
  assert.doesNotMatch(away, /current-menu-item menu-item-5612|current-menu-ancestor current-menu-parent/);
  assert.equal(target.update(away, page, 'Tips & Tools', '/tips/'), away);
  assert.equal(target.update(away, page, target.label, target.url), html);
});

test('course previews still use the page title and description', () => {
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
});
