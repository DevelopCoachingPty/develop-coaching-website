const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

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
