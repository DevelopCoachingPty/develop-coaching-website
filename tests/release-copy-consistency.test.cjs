const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Claims that several pages repeat. Each page is edited on its own, so these keep them in step.
const site = path.join(__dirname, '..', 'www');
const read = (file) => fs.readFileSync(path.join(site, file), 'utf8');
const visible = (file) => read(file).replace(/<[^>]+>/g, ' ').replace(/&pound;/g, '£').replace(/\s+/g, ' ');
const pages = fs.readdirSync(site, { recursive: true })
  .map((file) => file.split(path.sep).join('/'))
  .filter((file) => /\.(html?|txt)$/i.test(file));

test('Monday planning jobs are always "up to 10", never a flat 10', () => {
  const claim = /(up to )?10 (?:(?:local|approved|residential|planning) )+jobs/gi;
  const found = [];
  for (const file of pages) {
    for (const match of visible(file).matchAll(claim)) found.push({ file, ok: Boolean(match[1]), text: match[0] });
  }
  assert.ok(found.length >= 4, `only ${found.length} mentions found`);
  assert.deepEqual(found.filter((hit) => !hit.ok), []);
});

test('every page that gives the Scale Session turnover range gives the same one', () => {
  const range = /£ ?[\d.,]+ ?(?:k|m|million) to £ ?[\d.,]+ ?(?:k|m|million)/gi;
  const quoted = (file, near) => {
    const text = visible(file);
    const at = text.indexOf(near);
    assert.ok(at >= 0, `${file} no longer mentions "${near}"`);
    return (text.slice(at, at + 200).match(range) || []).map((value) => value.toLowerCase().replace(/ /g, ''));
  };
  // The booking page states who the call is for. Other pages that send people there must match it.
  const booking = [...new Set(visible('book-a-call/index.html').match(range).map((value) => value.toLowerCase().replace(/ /g, '')))];
  assert.deepEqual(booking, ['£750kto£5m']);
  assert.deepEqual(quoted('5-profit-leaks-workshop/index.html', 'Free 15-minute Scale Session'), booking);
});
