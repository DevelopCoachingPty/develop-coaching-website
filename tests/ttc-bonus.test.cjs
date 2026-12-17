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

// Copy questions and placeholders were marked <span class="gap">...</span> while the copy was drafted.
// All are resolved: none may come back, anywhere on the site.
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

test('GAPS no [GREG: ...] question, placeholder or gap marker is left anywhere on the site', () => {
  const left = scanWww(/\[GREG\b[^\]]*\]?|\[PLACEHOLDER\]|\[BONUS FORM LINK\]|<span class="gap">/g);
  assert.deepEqual(left.map((g) => `${g.file}: ${g.text.slice(0, 90)}`), []);
});

// The welcome bonus card's one next step is the live bonus form; the after-deadline line points to the
// welcome email instead and carries no link.
const BONUS_FORM_URL = 'https://link.flow-build.com/widget/form/kdGZA1WmSdpZlp2xQKas';
test('BONUS FORM the welcome bonus card links to the live bonus form (same tab); the after-deadline line has no link', () => {
  const html = read('www/trade-to-company-welcome/index.html');
  const card = html.match(/<div class="step-card" id="ttcBonus" hidden>([\s\S]*?)\n        <\/div>\n/);
  assert.ok(card, 'the bonus card is found');
  const links = [...card[1].matchAll(/<a\b[^>]*>/g)].map((m) => m[0]);
  assert.equal(links.length, 1, 'one link in the card');
  assert.ok(links[0].includes(`href="${BONUS_FORM_URL}"`), 'it is the live bonus form');
  assert.ok(!/target=/.test(links[0]), 'opens normally, in the same tab');
  assert.ok(links[0].includes('class="cta-button"'), "in the page's button style");
  const after = html.match(/<p class="bonus-note" id="ttcBonusAfter" hidden>([\s\S]*?)<\/p>/);
  assert.ok(after, 'the after-deadline line is found');
  assert.ok(!/<a\b/.test(after[1]), 'the after-deadline line has no link');
  assert.match(after[1], /are in your welcome email\.$/);
});
