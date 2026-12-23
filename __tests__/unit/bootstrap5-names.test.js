const fs = require('fs');
const path = require('path');

// No Bootstrap 4 names (HARD-50).
//
// The site moved from Bootstrap 4.6 to 5.3 over Christmas 2026. Before that, templates
// carried both versions' names side by side so the markup was ready a page at a time; at the
// cutover the Bootstrap 4 halves were deleted. Bootstrap 5 ignores a Bootstrap 4 name, so one
// put back fails silently: `data-toggle` opens nothing, `sr-only` puts screen-reader text on
// the page, `badge-warning` loses its colour, `<select class="form-control">` its arrow.
// This test fails on any of them, partner or not, in views/ and static/beta/js/.
//
// `form-group`, `form-row` and `form-inline` are not here: they are kept, with their rules in
// static/beta/css/custom.css (HARD-50 step 3).

const ROOT = path.join(__dirname, '..', '..');
const DIRS = ['views', 'static/beta/js'];

const BP = '((?:sm|md|lg|xl)-)?';
const COLOURS = 'primary|secondary|success|danger|warning|info|light|dark';

// Bootstrap 4 class → its Bootstrap 5 partner, or null where there is no name to put
// alongside and the markup is rewritten instead (`btn-block` → `d-block w-100`,
// `jumbotron` → utilities). `form-inline`, `form-group` and `form-row` are not here: they
// are kept, with their rules in static/beta/css/custom.css.
const CLASS_RULES = [
  [new RegExp(`^([mp])([lr])-${BP}(n?[0-5]|auto)$`), (m, mp, lr, bp = '', n) => `${mp}${lr === 'l' ? 's' : 'e'}-${bp}${n}`],
  [new RegExp(`^(text|float)-${BP}(left|right)$`), (m, what, bp = '', side) => `${what}-${bp}${side === 'left' ? 'start' : 'end'}`],
  [/^(border|rounded)-(left|right)(-0)?$/, (m, what, side, zero = '') => `${what}-${side === 'left' ? 'start' : 'end'}${zero}`],
  [new RegExp(`^badge-(${COLOURS})$`), (m, c) => `text-bg-${c}`],
  [/^badge-pill$/, () => 'rounded-pill'],
  // A colour filled in by EJS — class="badge badge-<%= colour %>" — tokenises to `badge-`;
  // it needs `text-bg-<%= colour %>` beside it (team-strength.ejs, 26 Nov 2026).
  [/^badge-$/, () => 'text-bg-'],
  [/^sr-only(-focusable)?$/, (m, f = '') => `visually-hidden${f}`],
  [/^font-weight-(bold|bolder|normal|light|lighter)$/, (m, w) => `fw-${w}`],
  [/^font-italic$/, () => 'fst-italic'],
  [/^text-monospace$/, () => 'font-monospace'],
  [/^no-gutters$/, () => 'g-0'],
  [new RegExp(`^dropdown-menu-${BP}(left|right)$`), (m, bp = '', side) => `dropdown-menu-${bp}${side === 'left' ? 'start' : 'end'}`],
  [/^(btn-block|jumbotron|card-deck|card-columns|embed-responsive|media-body|input-group-(append|prepend)|form-control-(file|range)|thead-(light|dark)|text-justify|pre-scrollable|text-hide)$/, () => null],
  [/^custom-(select|file|file-input|file-label|control|control-input|control-label|checkbox|radio|switch|range)$/, () => null],
];

// Bootstrap's own data attributes. Others the site uses (data-content, data-placement…)
// are its own and are left alone.
const DATA_ATTRS = ['toggle', 'target', 'dismiss', 'slide', 'slide-to', 'ride', 'parent', 'backdrop', 'keyboard'];

// A class list in markup or a JS-built string: class="…", class='…', class=\"…\" inside a
// JS string, or `className: '…'` / `className = '…'`.
const CLASS_LIST = /\bclass(?:Name)?\s*[=:]\s*\\?(["'])([\s\S]*?)\\?\1/g;
// In a .js file, any string literal: classes reach the DOM through helpers as well as
// through className — `el('p', 'small mb-1 font-weight-bold', …)` in player-request.js.
// Only exact Bootstrap 4 tokens count, so ordinary text does not trip it.
const STRING = /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g;
// A tag, in a template or a JS string. `%>` does not end one, so EJS inside a tag is kept.
const TAG = /<[a-zA-Z][\s\S]*?(?<!%)>/g;

// In a template, the code blocks too (`<% … %>`, not `<%=`/`<%-` output or `<%#` comments):
// a class kept in a variable there — `var badge = { up: 'badge-success' }[zone]` in
// league-run-in.ejs — reaches the page without ever being in a class="…" of its own.
const SCRIPTLET = /<%(?![=\-#])([\s\S]*?)%>/g;
const classLists = (src, js) => js
  ? [...src.matchAll(STRING)].map(m => m[2])
  : [...src.matchAll(CLASS_LIST)].map(m => m[2])
    .concat([...src.matchAll(SCRIPTLET)].flatMap(([, code]) => [...code.matchAll(STRING)].map(m => m[2])));

function bootstrap4Names(src, { js = false } = {}) {
  const found = [];
  for (const list of classLists(src, js)) {
    // Tokens, so a class inside an EJS conditional — class="<%= x ? 'text-right' : '' %>" —
    // is still seen.
    const tokens = new Set(list.split(/[^a-zA-Z0-9-]+/).filter(Boolean));
    for (const token of tokens) {
      for (const [re, partner] of CLASS_RULES) {
        const m = token.match(re);
        if (!m) continue;
        const want = partner(...m);
        found.push(want ? `${token} (now ${want})` : token);
        break;
      }
    }
  }
  // Words that are ordinary JS strings too ('close' is an event name), so only looked for in
  // a class list proper: class="…" or className.
  for (const [, , list] of src.matchAll(CLASS_LIST)) {
    for (const token of new Set(list.split(/[^a-zA-Z0-9-]+/))) {
      if (token === 'close') found.push('close (now btn-close)');
      if (token === 'media') found.push('media');
    }
  }
  for (const [tag] of src.matchAll(TAG)) {
    for (const attr of DATA_ATTRS) {
      if (new RegExp(`\\sdata-${attr}\\s*=`).test(tag)) found.push(`data-${attr} (now data-bs-${attr})`);
    }
    // A <select> styled as a text box: under 5 it has no arrow.
    if (/^<select\b/i.test(tag) && /\bclass\s*=\s*\\?["'][^"']*(?<![\w-])form-control(?![\w-])/.test(tag)) {
      found.push('<select class="form-control"> (now form-select)');
    }
  }
  // A select built in JS: el('select', 'form-control …') or el('select', { className: 'form-control …' }).
  for (const _ of src.matchAll(/\(\s*['"]select['"]\s*,\s*(?:\{\s*className\s*:\s*)?['"][^'"]*(?<![\w-])form-control(?![\w-])/g)) {
    found.push("el('select', 'form-control') (now form-select)");
  }
  // A selector on a Bootstrap 4 attribute matches nothing now that none carries it.
  // Select on a class or id of the page's own instead (fixture-date-edit.js, 25 Nov 2026).
  for (const [sel] of src.matchAll(/\[data-(?:toggle|target|dismiss)\b/g)) found.push(`selector ${sel}`);
  return found;
}

function files(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files(full, out);
    else if (/\.(ejs|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const counts = Object.fromEntries(DIRS
  .flatMap(d => files(path.join(ROOT, d)))
  .map(f => path.relative(ROOT, f).split(path.sep).join('/'))
  // Emails are mailed HTML built from their own styles; Bootstrap is never loaded there.
  .filter(rel => !rel.startsWith('views/emails/'))
  .map(rel => [rel, bootstrap4Names(fs.readFileSync(path.join(ROOT, rel), 'utf8'), { js: rel.endsWith('.js') })])
  .filter(([, found]) => found.length > 0));

describe('Bootstrap 4 names (HARD-50)', () => {
  it('are gone from views/ and static/beta/js/', () => {
    const left = Object.entries(counts).map(([f, found]) => `${f}: ${[...new Set(found)].join(', ')}`);
    expect(left).toEqual([]);
  });

  // A guard that has quietly stopped matching passes for the wrong reason.
  it('are recognised, with or without their Bootstrap 5 partner', () => {
    const n = (src, opts) => bootstrap4Names(src, opts);
    expect(n('<a href="#m" data-toggle="modal" data-target="#m">')).toEqual(
      ['data-toggle (now data-bs-toggle)', 'data-target (now data-bs-target)']);
    expect(n('<a href="#m" data-toggle="modal" data-bs-toggle="modal">')).toEqual(['data-toggle (now data-bs-toggle)']);
    expect(n('<a href="#m" data-bs-toggle="modal" data-bs-target="#m">')).toEqual([]);
    expect(n('<button type="button"\n  class="btn-close" data-dismiss="modal">')).toEqual(['data-dismiss (now data-bs-dismiss)']);
    expect(n('<button type="button" class="close" data-bs-dismiss="modal">')).toEqual(['close (now btn-close)']);
    expect(n(`b.innerHTML = '<button type="button" class="close ms-1">';`, { js: true })).toEqual(['close (now btn-close)']);
    expect(n('<button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button>')).toEqual([]);
    expect(n('<td class="text-right text-end">')).toEqual(['text-right (now text-end)']);
    expect(n('<td class="text-end">')).toEqual([]);
    expect(n('<div class="text-md-left">')).toEqual(['text-md-left (now text-md-start)']);
    expect(n('<i class="ms-2 me-auto ps-md-3">')).toEqual([]);
    expect(n('<i class="ml-n1">')).toEqual(['ml-n1 (now ms-n1)']);
    expect(n('<span class="badge badge-warning">')).toEqual(['badge-warning (now text-bg-warning)']);
    expect(n('<span class="badge text-bg-warning">')).toEqual([]);
    expect(n('<span class="sr-only visually-hidden">')).toEqual(['sr-only (now visually-hidden)']);
    expect(n('<div class="row no-gutters">')).toEqual(['no-gutters (now g-0)']);
    expect(n('<button class="btn btn-block">')).toEqual(['btn-block']);
    expect(n('<div class="input-group-append">')).toEqual(['input-group-append']);
    expect(n('<div class="custom-file"><input class="custom-file-input">')).toEqual(['custom-file', 'custom-file-input']);
    expect(n('<thead class="thead-light">')).toEqual(['thead-light']);
    expect(n('<input type="file" class="form-control-file">')).toEqual(['form-control-file']);
    expect(n('<select class="form-control" id="x">')).toEqual(['<select class="form-control"> (now form-select)']);
    expect(n('<select\n  name="x" class="form-control form-control-sm">')).toEqual(['<select class="form-control"> (now form-select)']);
    expect(n('<select class="form-select form-select-sm"><input class="form-control">')).toEqual([]);
    expect(n(`var s = el('select', 'form-control form-control-sm');`, { js: true })).toEqual(["el('select', 'form-control') (now form-select)"]);
    expect(n(`var s = el('select', { className: 'form-control', 'data-slot': x });`, { js: true })).toEqual(["el('select', 'form-control') (now form-select)"]);
    expect(n(`var s = el('select', 'form-select'); var i = el('input', 'form-control');`, { js: true })).toEqual([]);
    expect(n(`<td class="<%= x ? 'text-right' : '' %>">`)).toEqual(['text-right (now text-end)']);
    expect(n(`var s = '<span class="badge badge-info">';`)).toEqual(['badge-info (now text-bg-info)']);
    expect(n(`el('button', { className: 'btn btn-block' })`, { js: true })).toEqual(['btn-block']);
    expect(n(`el('p', 'small font-weight-bold', 'Already on file?')`, { js: true })).toEqual(['font-weight-bold (now fw-bold)']);
    expect(n(`el('p', 'small fw-bold', 'Text-right is fine')`, { js: true })).toEqual([]);
    expect(n(`$x.attr('title', "don't").text('a')`, { js: true })).toEqual([]);
    expect(n('<div data-toggle="<%= a > b ? 1 : 2 %>">')).toEqual(['data-toggle (now data-bs-toggle)']);
    expect(n(`$('a[data-target="#exampleModal"]').click(f)`, { js: true })).toEqual(['selector [data-target']);
    expect(n(`$('a.js-rearrange-link').click(f)`, { js: true })).toEqual([]);
    expect(n('<span class="badge badge-<%= colour %>">')).toEqual(['badge- (now text-bg-)']);
    expect(n('<span class="badge text-bg-<%= colour %>">')).toEqual([]);
    expect(n(`<% var badge = { up: 'badge-success', down: 'text-bg-danger' }[z]; %>`)).toEqual(['badge-success (now text-bg-success)']);
    expect(n(`<%# a comment naming 'badge-success' %><%= 'text-right' %>`)).toEqual([]);
    // The site's own data attributes and words that only look like class names pass.
    expect(n('<a data-content="x" data-placement="top" data-fixture-id="3" class="ms-2 text-end">')).toEqual([]);
    expect(n('<p style="text-align: right; border-left: 0">text-right is a class; close the door</p>')).toEqual([]);
    expect(n(`dialog.addEventListener('close', f); event.notification.close();`, { js: true })).toEqual([]);
  });
});
