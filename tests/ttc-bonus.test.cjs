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
  });
}
