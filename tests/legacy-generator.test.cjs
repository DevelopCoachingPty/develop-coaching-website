const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('static HTML omits WordPress and Elementor generator tags', () => {
  const site = path.join(__dirname, '..', 'www');
  const isLegacyGenerator = tag =>
    /\sname\s*=\s*["']?generator["'\s/>]/i.test(tag) &&
    /\scontent\s*=\s*["']?(?:WordPress|Elementor)\b/i.test(tag);
  const offenders = fs.readdirSync(site, { recursive: true })
    // Marketing has frozen this campaign until 12 January 2027.
    .filter(file => /\.html$/i.test(file) && !file.startsWith('trade-to-company' + path.sep))
    .filter(file => {
      const html = fs.readFileSync(path.join(site, file), 'utf8');
      return (html.match(/<meta\b[^>]*>/gi) || []).some(isLegacyGenerator);
    });
  assert.deepEqual(offenders, []);
});
