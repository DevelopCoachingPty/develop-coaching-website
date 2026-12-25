const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const site = path.join(__dirname, '..', 'www');
const read = file => fs.readFileSync(path.join(site, file), 'utf8');
const files = fs.readdirSync(site, { recursive: true })
  .map(file => file.split(path.sep).join('/'))
  .filter(file => /\.(html?|js|json|xml|txt|md)$/i.test(file));

const validSchema = file => {
  const blocks = [...read(file).matchAll(/<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(blocks.length, `${file} has no structured data`);
  for (const [, json] of blocks) assert.doesNotThrow(() => JSON.parse(json), file);
};

test('no public file offers the retired Builder Tools AI connection', () => {
  assert.ok(files.length > 400, `only ${files.length} files found`);
  const retired = [
    /tools\.develop-coaching\.com\/(connect|api\/mcp)\b/i,
    /\bMCP\b/,
    /model context protocol/i,
    /connect to AI\b/i,
    /tools (in|with|to|from|inside) (your )?(ChatGPT|Claude)/i,
  ];
  // Paid software (CostTracker Pro, Muster, Jarvis) can use a customer's own AI account.
  // That is a separate product feature, so only those pages may describe it.
  const ownAccount = /connect\w*[^.<]{0,60}(ChatGPT|Claude)/i;
  const found = [];
  for (const file of files) {
    const text = read(file);
    for (const pattern of retired) if (pattern.test(text)) found.push(`${file}: ${pattern}`);
    if (!file.startsWith('software/') && ownAccount.test(text)) found.push(`${file}: AI connection claim`);
  }
  assert.deepEqual(found, []);
});

test('the homepage tools section points to the live tools and Monday jobs', () => {
  const home = read('index.html');
  const start = home.indexOf('<section class="dc-tools"');
  const section = home.slice(start, home.indexOf('</section>', start));
  assert.ok(section.includes('href="https://tools.develop-coaching.com"'));
  assert.ok(section.includes('href="https://leads.develop-coaching.com/free-monday-jobs"'));
  assert.match(section, /up to 10 local approved residential planning jobs/i);
  assert.doesNotMatch(section, /ChatGPT|Claude/i);
  validSchema('index.html');
});

test('Sam and Nathan are never given the £1.4M figure', () => {
  const figure = /1\.4\s*(m\b|mn\b|million)/i;
  const page = read('sam-and-nathan-testimonial/index.html');
  // Drop drawing data, where 1.4 is only a coordinate.
  assert.doesNotMatch(page.replace(/<svg[\s\S]*?<\/svg>/gi, ''), figure);
  assert.ok(page.includes('"We wanted to do larger scale projects more, and make more money"'));
  validSchema('sam-and-nathan-testimonial/index.html');

  // On shared pages, check the story card or FAQ around each mention.
  let mentions = 0;
  for (const file of files.filter(name => name.endsWith('.html') && !name.startsWith('sam-and-nathan'))) {
    const text = read(file);
    for (const match of text.matchAll(/Sam (?:and|&amp;|&#038;|&) Nathan/gi)) {
      mentions += 1;
      const before = text.slice(0, match.index);
      const after = text.slice(match.index);
      const from = Math.max(before.lastIndexOf('<article'), before.lastIndexOf('<details'),
        before.lastIndexOf('<button'), before.lastIndexOf('"@type"'), match.index - 1500);
      const ends = ['</article>', '</details>', '</button>', '"@type"'].map(tag => after.indexOf(tag)).filter(n => n > 0);
      const card = text.slice(from, match.index + Math.min(1500, ...ends));
      assert.doesNotMatch(card, figure, file);
    }
  }
  assert.ok(mentions > 0);
});

test('the finished 5 Profit Leaks workshop sells nothing and makes no unsourced claim', () => {
  const page = read('5-profit-leaks-workshop/index.html');
  assert.doesNotMatch(page, /13(th)?\s+(of\s+)?August|August\s+13|2026-08-13/i);
  assert.doesNotMatch(page, /buy\.stripe\.com|Grab Your Spot|countdown/i);
  assert.doesNotMatch(page, /£350,000|£300,000|£100k|Dominic|remortgag|breaking even/i);
  assert.match(page, /This workshop has finished/);
  for (const href of ['/live-workshop-jan/', '/book-a-call/', 'https://tools.develop-coaching.com',
    'https://leads.develop-coaching.com/free-monday-jobs']) {
    assert.ok(page.includes(`href="${href}"`), href);
    if (href.startsWith('/')) assert.ok(fs.existsSync(path.join(site, href, 'index.html')), href);
  }
  assert.match(page, /up to 10 local approved residential planning jobs/i);
  validSchema('5-profit-leaks-workshop/index.html');
  // The old structured data described a £45 ticket with a refund and a replay.
  assert.doesNotMatch(page, /"@type":"FAQPage"/);
});

test('the next live workshop card comes down when the session ends', () => {
  const page = read('5-profit-leaks-workshop/index.html');
  const card = page.match(/data-show-until="([^"]+)">([\s\S]*?)<\/div>/);
  assert.equal(card[1], '2027-01-06T21:00:00Z');
  assert.match(card[2], /Wednesday 6 January 2027, 7\.30pm UK/);
  const script = page.match(/<script>(\s*\/\/ Take a dated event down[\s\S]*?)<\/script>/)[1];
  const hiddenAt = iso => {
    const el = { hidden: false, getAttribute: () => card[1] };
    vm.runInNewContext(script, {
      document: { querySelectorAll: () => [el] },
      Date: { now: () => Date.parse(iso), parse: Date.parse },
    });
    return el.hidden;
  };
  assert.equal(hiddenAt('2027-01-06T20:59:59Z'), false);
  assert.equal(hiddenAt('2027-01-06T21:00:00Z'), true);
});
