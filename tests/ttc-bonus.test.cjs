'use strict';
// Fast-action bonus pack: the box on the course page and the section on the welcome page switch
// themselves off at the deadline with no deploy. These guards keep the parts that make that safe.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ttc = require('../www/api/_lib/ttc');

const REPO = path.resolve(__dirname, '..');
// Each page and the id of its bonus-timed element (the replay note is the inverse: shown after).
const PAGES = { 'www/trade-to-company/index.html': 'ttcBonus', 'www/trade-to-company-welcome/index.html': 'ttcBonus', 'www/live-workshop-jan-replay/index.html': 'ttcBonusClosedNote' };
const DEADLINE = 1799452799; // 11.59pm UK, Friday 8 January 2027
const read = (f) => fs.readFileSync(path.join(REPO, f), 'utf8');

test('BONUS the fallback deadline is 11.59pm UK on Friday 8 January 2027, before enrolment closes', () => {
  assert.equal(new Date(DEADLINE * 1000).toISOString(), '2027-01-08T23:59:59.000Z'); // UK is on GMT in January
  assert.ok(DEADLINE < ttc.config({}).closeAt);
});

for (const [f, id] of Object.entries(PAGES)) {
  test(`BONUS ${f}: hidden in the HTML, same fixed deadline and cut-off rule, config can move it, no page switch`, () => {
    const html = read(f);
    assert.match(html, new RegExp(`<[a-z]+ [^>]*id="${id}"[^>]*\\bhidden\\b[^>]*>`), 'hidden by default, so no-JS visitors never see it');
    if (/id="ttcBonusAfter"/.test(html)) assert.match(html, /<p [^>]*id="ttcBonusAfter"[^>]*\bhidden\b/, 'the after-deadline line is hidden by default too');
    assert.match(html, /\(until \+ 1\) \* 1000/, 'one cut-off rule: open through bonusUntil inclusive, like the server created <= bonusUntil');
    assert.ok(!/[^(]until \* 1000/.test(html), 'no page uses the old exclusive rule');
    assert.match(html, /3000\)/, 'device clock only after 3 seconds without the server');
    assert.equal(html.match(/var BONUS_UNTIL = (\d+);/)[1], String(DEADLINE));
    assert.match(html, /cfg\.bonusUntil/, 'reads bonusUntil from /api/ttc-checkout/');
    assert.match(html, /\/api\/ttc-checkout\//);
    assert.ok(!/bonus_preview|bonusPreview/.test(html), 'no preview switch in public behaviour');
    assert.match(html, /headers\.get\('Date'\)/, "uses the server's clock (the settings reply's Date header) over the device clock");
  });
}

// Open questions and placeholders are marked in the copy as <span class="gap">...</span>. Greg has answered
// every [GREG: ...] question, so none may come back. The one placeholder still allowed is
// [BONUS FORM LINK] (the form is built later), and it is a blocker: the second test fails until the real
// form URL replaces it, so it can never go live.
const ALLOWED_PLACEHOLDER = '[BONUS FORM LINK]';
function scanWww(re) {
  const found = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
      const rel = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'wp-content') walk(rel); continue; }
      if (!/\.(html|js|mjs|json)$/.test(e.name)) continue;
      const text = fs.readFileSync(path.join(REPO, rel), 'utf8');
      for (const m of text.matchAll(re)) found.push({ file: rel, text: m[0] });
    }
  };
  walk('www');
  return found;
}

test('GAPS no [GREG: ...] question or other placeholder is left; only [BONUS FORM LINK] may remain', () => {
  const greg = scanWww(/\[GREG\b[^\]]*\]?|\[PLACEHOLDER\]/g);
  assert.deepEqual(greg.map((g) => `${g.file}: ${g.text.slice(0, 90)}`), [], 'every question for Greg is answered');
  const marks = scanWww(/<span class="gap">([\s\S]*?)<\/span>/g).filter((g) => g.text !== `<span class="gap">${ALLOWED_PLACEHOLDER}</span>`);
  assert.deepEqual(marks.map((g) => `${g.file}: ${g.text.slice(0, 90)}`), [], `the only marked placeholder allowed is ${ALLOWED_PLACEHOLDER}`);
});

test('BLOCKER [BONUS FORM LINK] has been swapped for the live bonus form URL (fails until the form exists)', () => {
  const left = scanWww(/\[BONUS FORM LINK\]/g).filter((g) => !/^www\/api\//.test(g.file));
  assert.deepEqual(left.map((g) => g.file), [], `${ALLOWED_PLACEHOLDER} is still on: ${[...new Set(left.map((g) => g.file))].join(', ')}`);
});
