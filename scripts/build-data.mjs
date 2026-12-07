// Builds data/examples.json and data/migration.json from the three.js repository, for the docs and
// lint tools to work offline. Run by maintainers when the bundled three version changes:
//   node scripts/build-data.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const version = JSON.parse(fs.readFileSync(path.join(root, 'node_modules/three/package.json'), 'utf8')).version;
const tag = `r${version.split('.')[1]}`;
const raw = p => `https://raw.githubusercontent.com/mrdoob/three.js/${tag}/${p}`;

async function get(url, tries = 3) {
  for (let i = 1; ; i++) {
    const r = await fetch(url);
    if (r.ok) return r.text();
    if (i >= tries) throw new Error(`${r.status} ${url}`);
    await new Promise(res => setTimeout(res, 500 * i));
  }
}

// ---- examples ----
const files = JSON.parse(await get(raw('examples/files.json')));
const tags = JSON.parse(await get(raw('examples/tags.json')));
const list = Object.entries(files).flatMap(([category, names]) => names.map(name => ({ category, name })));
const strip = s => s.replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim();
const examples = [];
for (let i = 0; i < list.length; i += 16) {
  const batch = await Promise.all(list.slice(i, i + 16).map(async ({ category, name }) => {
    const html = await get(raw(`examples/${name}.html`));
    const title = strip((html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || name).replace(/^three\.js\s*/i, '');
    const infoBlock = (html.match(/<div id="info"[^>]*>([\s\S]*?)<\/div>/i) || [])[1] || '';
    const info = strip(infoBlock).replace(/^three\.js\s*(-\s*)?/i, '').slice(0, 160);
    const addons = [...new Set([...html.matchAll(/from\s+['"]three\/addons\/([^'"]+)\.js['"]/g)].map(m => m[1]))];
    const names = new Map();
    const count = n => names.set(n, (names.get(n) || 0) + 1);
    for (const m of html.matchAll(/\bTHREE\.([A-Z][A-Za-z0-9]+)/g)) count(m[1]);
    for (const m of html.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"](three(?:\/webgpu|\/tsl|\/addons\/[^'"]+)?)['"]/g)) {
      for (const part of m[1].split(',')) { const n = part.trim().split(/\s+as\s+/)[0]; if (/^[A-Za-z_]\w*$/.test(n)) count(n); }
    }
    const used = [...names.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n).slice(0, 40);
    return { name, category, title, info, tags: tags[name] || [], addons, uses: used };
  }));
  examples.push(...batch);
  process.stderr.write(`\rexamples ${examples.length}/${list.length}`);
}
process.stderr.write('\n');

// ---- migration guide ----
const md = await get('https://raw.githubusercontent.com/wiki/mrdoob/three.js/Migration-Guide.md');
// GitHub heading anchors: lower case, punctuation dropped, spaces to hyphens ("## r119 → r120" -> #r119--r120)
const anchorOf = line => line.replace(/^#+\s*/, '').trim().toLowerCase().replace(/[^\w\- ]/g, '').replace(/ /g, '-');
const releases = [];
let current = null;
for (const line of md.split('\n')) {
  const h = line.match(/^##\s*r?(\d+)\s*(?:→|->)\s*r?(\d+)/);
  if (h) { current = { from: +h[1], to: +h[2], anchor: anchorOf(line), notes: [] }; releases.push(current); continue; }
  if (!current) continue;
  const top = line.match(/^- (.*)/), sub = line.match(/^\s{2,}[-*] (.*)/);
  if (top) current.notes.push(top[1].trim());
  else if (sub && current.notes.length) current.notes[current.notes.length - 1] += ` (${sub[1].trim()})`;
}

// renames and removals the lint tool can check mechanically
const changes = [];
for (const r of releases) {
  for (const note of r.notes) {
    const renamed = note.match(/^`([\w.]+)(?:\(\))?` (?:has been|was|is now) renamed to `([\w.]+)(?:\(\))?`/);
    const removed = note.match(/^`([\w.]+)(?:\(\))?` (?:has been|was) removed/);
    const deprecated = note.match(/^`([\w.]+)(?:\(\))?` (?:has been|is) deprecated/);
    if (renamed) changes.push({ name: renamed[1], kind: 'renamed', to: renamed[2], release: r.to });
    else if (removed) changes.push({ name: removed[1], kind: 'removed', release: r.to });
    else if (deprecated) changes.push({ name: deprecated[1], kind: 'deprecated', release: r.to });
  }
}

fs.mkdirSync(path.join(root, 'data'), { recursive: true });
const header = { three: tag, generated: new Date().toISOString().slice(0, 10) };
fs.writeFileSync(path.join(root, 'data/examples.json'), JSON.stringify({ ...header, source: `https://github.com/mrdoob/three.js/tree/${tag}/examples (MIT License, Copyright 2010-2026 three.js authors)`, examples }));
fs.writeFileSync(path.join(root, 'data/migration.json'), JSON.stringify({ ...header, source: 'https://github.com/mrdoob/three.js/wiki/Migration-Guide (written by the three.js authors)', releases, changes }));
console.log(`examples: ${examples.length} · releases: ${releases.length} · notes: ${releases.reduce((a, r) => a + r.notes.length, 0)} · mechanical changes: ${changes.length}`);
