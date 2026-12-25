const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const site = path.join(__dirname, '..', 'www');
const SITE = 'https://develop-coaching.com';
const ORG_ID = `${SITE}/#organization`;
const BLOCK = /<script\b[^>]*\btype\s*=\s*["']?application\/ld\+json\b[^>]*>([\s\S]*?)<\/script\s*>/gi;

const pages = fs.readdirSync(site, { recursive: true })
  .map(file => file.split(path.sep).join('/'))
  .filter(file => /\.html?$/i.test(file))
  .sort()
  .map(file => {
    const html = fs.readFileSync(path.join(site, file), 'utf8');
    return { file, html, blocks: [...html.matchAll(BLOCK)].map(match => match[1]) };
  });

// Every object in a block, at any depth, that declares a type.
function* typed(value) {
  if (Array.isArray(value)) {
    for (const item of value) yield* typed(item);
  } else if (value && typeof value === 'object') {
    if (value['@type']) yield value;
    for (const item of Object.values(value)) yield* typed(item);
  }
}
const isType = (node, type) => [].concat(node['@type']).includes(type);
const nodes = file => {
  const page = pages.find(p => p.file === file);
  assert.ok(page, `${file} is missing`);
  return page.blocks.flatMap(block => [...typed(JSON.parse(block))]);
};

test('every structured data block on every page is valid JSON', () => {
  assert.ok(pages.length > 400, `only ${pages.length} pages found`);
  let count = 0;
  const broken = [];
  for (const { file, html, blocks } of pages) {
    // An unclosed or oddly written tag must not slip past the block pattern.
    const mentions = (html.match(/<script\b[^>]*application\/ld\+json/gi) || []).length;
    assert.equal(blocks.length, mentions, `unreadable structured data tag in ${file}`);
    for (const block of blocks) {
      count += 1;
      try {
        const data = JSON.parse(block);
        if (!data || typeof data !== 'object') broken.push(`${file}: not an object`);
      } catch (error) {
        broken.push(`${file}: ${error.message}`);
      }
    }
  }
  assert.ok(count > 400, `only ${count} blocks found`);
  assert.deepEqual(broken, []);
});

test('no structured data block mentions Jarvis', () => {
  // Check the parsed values too, so an escaped spelling is caught.
  const found = pages
    .filter(({ blocks }) => blocks.some(block => /jarvis/i.test(block + JSON.stringify(JSON.parse(block)))))
    .map(({ file }) => file);
  assert.deepEqual(found, []);
});

test('the Develop Coaching organisation is described the same way everywhere', () => {
  const expected = 'The only construction business coaching that includes CostTracker Pro, '
    + 'FlowBuild, Architect Attractor, SiteSafe Pro and Muster free for members.';
  let described = 0;
  for (const { file } of pages) {
    const orgs = nodes(file).filter(node => node['@id'] === ORG_ID && isType(node, 'Organization'));
    for (const org of orgs) {
      assert.equal(org.name, 'Develop Coaching', file);
      assert.equal(org.url, `${SITE}/`, file);
      // Four /vsl/ pages carry the organisation without a description.
      if ('description' in org) {
        described += 1;
        assert.equal(org.description, expected, file);
      }
    }
  }
  assert.ok(described > 400, `only ${described} described organisations found`);
});

test('software entries use the right names and addresses', () => {
  const products = {
    'costtracker-pro': ['CostTracker Pro', 'https://costtrackerpro.develop-coaching.com/'],
    'flowbuild': ['FlowBuild'],
    'architect-attractor': ['Architect Attractor', 'https://leads.develop-coaching.com/free-monday-jobs'],
    'sitesafe-pro': ['SiteSafe Pro'],
    'muster': ['Muster'],
  };
  const list = nodes('software/index.html').find(node => isType(node, 'ItemList'));
  assert.equal(list.numberOfItems, 5);
  assert.deepEqual(list.itemListElement.map(entry => entry.item.name), Object.values(products).map(([name]) => name));

  for (const [slug, [name, sameAs]] of Object.entries(products)) {
    const url = `${SITE}/software/${slug}/`;
    const own = nodes(`software/${slug}/index.html`).filter(node => isType(node, 'SoftwareApplication'));
    assert.equal(own.length, 1, slug);
    const listed = list.itemListElement.find(entry => entry.item.name === name).item;
    for (const app of [own[0], listed]) {
      assert.equal(app.name, name);
      assert.equal(app.url, url);
      assert.equal(app.sameAs, sameAs, slug);
    }
  }
});

test('the homepage describes the free Builder Tools as website tools only', () => {
  const tools = nodes('index.html').filter(node => isType(node, 'WebApplication'));
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'Develop Coaching Builder Tools');
  assert.equal(tools[0].url, 'https://tools.develop-coaching.com/');
  assert.equal(tools[0].isAccessibleForFree, true);
  assert.equal(tools[0].offers.price, '0');
  assert.doesNotMatch(JSON.stringify(tools[0]), /\bMCP\b|connect to ai|chatgpt|claude/i);
});
