'use strict';
// Fast-action bonus pack: the box on the course page and the section on the welcome page switch
// themselves off at the deadline with no deploy. These guards keep the parts that make that safe.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ttc = require('../www/api/_lib/ttc');

const REPO = path.resolve(__dirname, '..');
const PAGES = ['www/trade-to-company/index.html', 'www/trade-to-company-welcome/index.html'];
const DEADLINE = 1799452799; // 11.59pm UK, Friday 8 January 2027
const read = (f) => fs.readFileSync(path.join(REPO, f), 'utf8');

test('BONUS the fallback deadline is 11.59pm UK on Friday 8 January 2027, before enrolment closes', () => {
  assert.equal(new Date(DEADLINE * 1000).toISOString(), '2027-01-08T23:59:59.000Z'); // UK is on GMT in January
  assert.ok(DEADLINE < ttc.config({}).closeAt);
});

for (const f of PAGES) {
  test(`BONUS ${f}: hidden in the HTML, same fixed deadline, config can move it, no page switch`, () => {
    const html = read(f);
    assert.match(html, /<[a-z]+ [^>]*id="ttcBonus"[^>]*\bhidden\b[^>]*>/, 'hidden by default, so no-JS and late visitors never see it');
    assert.equal(html.match(/var BONUS_UNTIL = (\d+);/)[1], String(DEADLINE));
    assert.match(html, /cfg\.bonusUntil/, 'reads bonusUntil from /api/ttc-checkout/');
    assert.match(html, /\/api\/ttc-checkout\//);
    assert.ok(!/bonus_preview|bonusPreview/.test(html), 'no preview switch in public behaviour');
    assert.match(html, /headers\.get\('Date'\)/, "uses the server's clock (the settings reply's Date header) over the device clock");
  });
}

// Open questions for Greg are left in the copy as <span class="gap">[GREG: ...]</span>. This test fails
// while any is left anywhere on the live site, so a gap can never be merged and go live by accident.
test('GAPS no open [GREG: ...] question or placeholder is left on any page (fails until Greg fills them)', () => {
  const found = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
      const rel = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'wp-content') walk(rel); continue; }
      if (!/\.(html|js|mjs|json)$/.test(e.name)) continue;
      const text = fs.readFileSync(path.join(REPO, rel), 'utf8');
      for (const m of text.matchAll(/\[GREG:[^\]]*\]|\[PLACEHOLDER\]|class="gap"/g)) found.push(`${rel}: ${m[0].slice(0, 90)}`);
    }
  };
  walk('www');
  assert.deepEqual(found, [], `${found.length} open gap(s) for Greg:\n${found.join('\n')}`);
});
