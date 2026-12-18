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

test('How We Help links to Trade to Company in the header and popup menus', () => {
  for (const file of ['index.html', 'about-greg-wilkes/index.html', 'courses/win-big-clients/index.html']) {
    const menus = read(file).match(/How We Help[^\n]*<\/a>\s*<ul\b[\s\S]*?<\/ul>/g) || [];
    assert.equal(menus.length, 3, file);
    for (const menu of menus) {
      assert.match(menu, /href="\/trade-to-company\/"[^>]*>Trade to Company<\/a>/, file);
      assert.doesNotMatch(menu, /win-big-clients|aria-current="page"/i, file);
    }
  }
});
