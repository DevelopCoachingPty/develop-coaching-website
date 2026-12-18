// Edit these two values, then run node scripts/set_help_menu.cjs.
const label = 'Win Big Clients';
const url = '/courses/win-big-clients/';

const fs = require('node:fs');
const path = require('node:path');
const site = path.join(__dirname, '..', 'www');

function escapeText(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// Replace only this Elementor item. Keep the sibling course and each menu's tab order.
function update(html, page, title, href) {
  const menus = /<li\b[^>]*>\s*<a\b[^>]*>\s*How We Help\s*<[\s\S]*?<\/ul>/gi;
  const item = /<li class="[^"]*\bmenu-item-5612"><a href="[^"]*"(?: aria-current="page")? class="elementor-sub-item(?: elementor-item-active)?"( tabindex="-1")?>[^<]*<\/a><\/li>/g;
  const active = page === href;
  const parent = ' current-menu-ancestor current-menu-parent';
  const current = active ? ' current-menu-item' : '';
  const aria = active ? ' aria-current="page"' : '';
  const highlight = active ? ' elementor-item-active' : '';
  let count = 0;
  const result = html.replace(menus, menu => {
    count++;
    if (menu.match(item)?.length !== 1) throw new Error('Unexpected menu in ' + page);
    return menu.replace(/(?: current-menu-ancestor current-menu-parent)? menu-item-has-children/,
      (active ? parent : '') + ' menu-item-has-children')
      .replace(item, (_, tab = '') =>
        `<li class="menu-item menu-item-type-post_type menu-item-object-courses${current} menu-item-5612">` +
        `<a href="${href}"${aria} class="elementor-sub-item${highlight}"${tab}>${escapeText(title)}</a></li>`);
  });
  if (count !== (html.match(/<a\b[^>]*>\s*How We Help\s*</gi) || []).length) {
    throw new Error('Unrecognised How We Help markup in ' + page);
  }
  return result;
}

if (require.main === module) {
  if (!label.trim() || !/^\/(?:[a-z0-9_-]+\/)*$/i.test(url) ||
      !fs.existsSync(path.join(site, url, 'index.html'))) {
    throw new Error('Specify a label and an existing site path with a trailing slash');
  }
  const changes = new Map();
  for (const file of fs.readdirSync(site, { recursive: true })) {
    if (!/\.html?$/i.test(file)) continue;
    const name = path.join(site, file);
    const html = fs.readFileSync(name, 'utf8');
    const page = '/' + file.split(path.sep).join('/').replace(/index\.html?$/i, '');
    const result = update(html, page, label, url);
    if (html !== result) changes.set(name, result);
  }
  for (const [name, result] of changes) fs.writeFileSync(name, result);
  console.log(`Updated ${changes.size} files`);
}

module.exports = { label, url, update };
