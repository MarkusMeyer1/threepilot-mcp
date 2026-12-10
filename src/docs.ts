import { z } from 'zod';
import { defineTool } from './tool.js';
import { GUIDE_NAMES, guideList, readGuide } from './guides.js';
import { apiIndex, ancestors, examples, migration, type ApiClass, type ApiIndex, type Member, type Param, type Change } from './api.js';

const DOCS = (name: string) => `https://threejs.org/docs/pages/${name}.html`;
const EXAMPLE = (name: string) => `https://threejs.org/examples/#${name}`;

const short = (s: string, n = 220) => {
  const first = s.split('\n\n')[0]!.trim();
  return first.length > n ? `${first.slice(0, n).replace(/\s+\S*$/, '')}...` : first;
};
const sig = (ps: Param[]) => ps.map(p => `${p.name}${p.optional ? '?' : ''}${p.type ? `: ${p.type}` : ''}${p.default !== undefined ? ` = ${p.default}` : ''}`).join(', ');
const memberLine = (m: Member) => {
  const st = m.static ? 'static ' : '';
  const head = m.kind === 'method' ? `${st}${m.name}(${sig(m.params ?? [])})${m.returns ? `: ${m.returns}` : ''}` : `${st}${m.name}${m.type ? `: ${m.type}` : ''}${m.default !== undefined ? ` (default ${m.default})` : ''}${m.kind === 'getter' ? ' (read-only)' : ''}`;
  return `${head}${m.deprecated ? ` [DEPRECATED ${m.deprecated}]` : ''} — ${short(m.desc, 140)}`;
};
const revision = (v: string) => Number(v.split('.')[1]);

/** Known messages: the text three.js or the browser prints, what it means and what to do. */
const ERRORS: { test: RegExp; explain: string }[] = [
  { test: /Failed to resolve module specifier ["']?three/i, explain: 'The browser does not know where "three" is. Without a bundler, add an import map in <head>: <script type="importmap">{ "imports": { "three": "https://unpkg.com/three@<version>/build/three.module.js", "three/addons/": "https://unpkg.com/three@<version>/examples/jsm/" } }</script>. With Vite, run npm install three and start the dev server.' },
  { test: /Cannot use import statement outside a module/i, explain: 'The script tag needs type="module": <script type="module">.' },
  { test: /does not provide an export named ['"]?(\w+)/i, explain: 'The name is not exported from that module. Addons (controls, loaders, post-processing) come from three/addons/..., not from "three"; WebGPU and TSL names come from three/webgpu and three/tsl. See the import line below.' },
  { test: /from origin ['"]?null|file:\/\/|blocked by CORS|has been blocked by CORS/i, explain: 'The page was opened from a file:// address, or a file comes from another site without CORS headers. Serve the folder over http (threepilot open does this), and host models and textures on the same site or one that sends Access-Control-Allow-Origin.' },
  { test: /Multiple instances of Three\.js being imported/i, explain: 'Two copies of three.js are loaded (for example "three" from npm and an addon from a CDN, or two versions). Load every three and three/addons import from the same place and version; in a bundler, dedupe three.' },
  { test: /Context Lost|CONTEXT_LOST_WEBGL/i, explain: 'The GPU dropped the WebGL context: too much GPU memory (big textures, many render targets), a driver reset, or too many renderers. Reuse one renderer, dispose() what you remove, and listen for webglcontextlost / webglcontextrestored.' },
  { test: /Too many active WebGL contexts/i, explain: 'A new WebGLRenderer is created again and again (often on every React render or route change). Create one, reuse it, and call renderer.dispose() and renderer.forceContextLoss() when the view goes away.' },
  { test: /Shader Error|not compiled|ERROR: \d+:\d+/i, explain: 'A shader does not compile. The line number counts the lines three.js adds before your code. Common causes: texture2D/gl_FragColor in GLSL 3 (use texture() and an out variable, or glslVersion: THREE.GLSL3 consistently), a missing uniform or varying, a float written without a dot (1 instead of 1.0).' },
  { test: /No DRACOLoader instance provided/i, explain: 'The model is Draco compressed. Create a DRACOLoader, set its decoder path, and pass it to GLTFLoader: const draco = new DRACOLoader(); draco.setDecoderPath("<folder with draco_decoder.js and .wasm>"); gltfLoader.setDRACOLoader(draco). Offline: copy node_modules/three/examples/jsm/libs/draco/ into your public folder and point to it.' },
  { test: /setKTX2Loader must be called|Missing initialization with `?\.detectSupport/i, explain: 'KTX2 textures need a KTX2Loader: const ktx2 = new KTX2Loader().setTranscoderPath("<folder with basis_transcoder.js and .wasm>").detectSupport(renderer); gltfLoader.setKTX2Loader(ktx2). Offline: copy node_modules/three/examples/jsm/libs/basis/.' },
  { test: /setMeshoptDecoder must be called/i, explain: 'The model is Meshopt compressed: import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js" and call gltfLoader.setMeshoptDecoder(MeshoptDecoder).' },
  { test: /Unexpected token ['"]?<|<!DOCTYPE|is not valid JSON/i, explain: 'A loader received an HTML page instead of the file: usually a wrong path, and the dev server answered with its 404 or index page. Check the URL in the network list (threepilot open lists failed requests).' },
  { test: /\.render\(\) called before the backend is initialized/i, explain: 'WebGPURenderer is asynchronous: await renderer.init() before the first render, or use renderer.setAnimationLoop(), which waits for it. WebGPURenderer uses its WebGL 2 backend automatically where WebGPU is missing.' },
  { test: /NodeBuilder: Material "?\w+"? is not compatible/i, explain: 'WebGPURenderer builds every material from nodes (TSL), so GLSL materials (ShaderMaterial, RawShaderMaterial) do not run: the mesh draws without the shader. onBeforeCompile is never called either. Rewrite the shader in TSL with a node material (MeshBasicNodeMaterial, MeshStandardNodeMaterial: colorNode, positionNode, from three/tsl), or keep GLSL and use WebGLRenderer.' },
  { test: /Computed radius is NaN/i, explain: 'The geometry has NaN in its positions: a division by zero or undefined values written into the position array. Check the math that fills the BufferAttribute.' },
  { test: /object not an instance of THREE\.Object3D/i, explain: 'Something that is not an Object3D was added to the scene: often the whole gltf result instead of gltf.scene, or an object made by a second copy of three.js.' },
  { test: /is not a property of THREE\.(\w+)/i, explain: 'That material type does not have this option (for example emissive on MeshBasicMaterial). Check the material class below, or use a material that has it.' },
  { test: /Texture marked for update but no image data/i, explain: 'texture.needsUpdate was set before the image loaded. Set it in the load callback, or let TextureLoader do it.' },
  { test: /Clock: This module has been deprecated/i, explain: 'THREE.Clock is deprecated since r183. Use THREE.Timer: const timer = new THREE.Timer(); timer.connect(document); in the loop call timer.update(time), then timer.getDelta() or timer.getElapsed().' },
  { test: /tainted|cross-origin data|texImage2D.*(?:security|cross-origin)/i, explain: 'An image from another site was used without CORS. Host it on the same site, or serve it with Access-Control-Allow-Origin and keep loader.setCrossOrigin("anonymous").' },
];

function classCard(idx: ApiIndex, c: ApiClass, maxMembers: number): string[] {
  const lines: string[] = [];
  const imp = c.importFrom.startsWith('three (') ? `internal to three (not exported)` : `import { ${c.name} } from '${c.importFrom}'`;
  lines.push(`${c.name} · ${imp}${c.deprecated ? ` · DEPRECATED ${c.deprecated}` : ''}`);
  const chain = ancestors(idx, c.name);
  if (chain.length) lines.push(`extends ${chain.map(a => a.name).join(' → ')}`);
  if (c.desc) lines.push(short(c.desc, 600));
  if (c.ctor) lines.push(`new ${c.name}(${sig(c.ctor)})`);
  const own = c.members.filter(m => !m.name.startsWith('is'));
  const props = own.filter(m => m.kind !== 'method');
  const methods = own.filter(m => m.kind === 'method');
  if (props.length) lines.push(`properties: ${props.slice(0, maxMembers).map(m => `${m.static ? 'static ' : ''}${m.name}${m.type ? `: ${m.type}` : ''}${m.default !== undefined ? ` = ${m.default}` : ''}${m.deprecated ? ' [deprecated]' : ''}`).join(' · ')}${props.length > maxMembers ? ` · ...${props.length - maxMembers} more` : ''}`);
  if (methods.length) {
    lines.push('methods:');
    for (const m of methods.slice(0, maxMembers)) lines.push(`- ${memberLine(m)}`);
    if (methods.length > maxMembers) lines.push(`- ...${methods.length - maxMembers} more: ${methods.slice(maxMembers).map(m => m.name).join(', ')}`);
  }
  for (const a of chain.slice(0, 3)) {
    const names = a.members.filter(m => m.kind === 'method' && !m.static).map(m => m.name);
    if (names.length) lines.push(`inherited from ${a.name}: ${names.slice(0, 25).join(', ')}${names.length > 25 ? ', ...' : ''}`);
  }
  lines.push(`docs: ${DOCS(c.name)}`);
  return lines;
}

function memberCard(idx: ApiIndex, owner: ApiClass, m: Member): string[] {
  const where = owner.importFrom.startsWith('three (') ? owner.name : `${owner.name} (import from '${owner.importFrom}')`;
  const lines = [`${owner.name}.${memberLine(m).split(' — ')[0]}`, `on ${where}`];
  if (m.desc) lines.push(m.desc.length > 900 ? `${m.desc.slice(0, 900)}...` : m.desc);
  for (const p of m.params ?? []) lines.push(`- ${p.name}${p.optional ? ' (optional)' : ''}${p.type ? ` {${p.type}}` : ''}${p.default !== undefined ? ` default ${p.default}` : ''}: ${p.desc}`);
  if (m.returns) lines.push(`returns ${m.returns}`);
  if (m.deprecated) lines.push(`DEPRECATED ${m.deprecated}`);
  lines.push(`docs: ${DOCS(owner.name)}`);
  return lines;
}

/** Finds a member on a class or its parents. */
function findMember(idx: ApiIndex, cls: string, name: string): { owner: ApiClass; m: Member } | null {
  for (const c of [idx.classes[cls], ...ancestors(idx, cls)]) {
    const m = c?.members.find(x => x.name === name);
    if (c && m) return { owner: c, m };
  }
  return null;
}

function changesFor(name: string, current: number): { line: string; change: Change }[] {
  const base = name.replace(/^THREE\./, '');
  return migration().changes
    .filter(c => c.name === base || c.name.endsWith(`.${base}`) || c.name === base.split('.').pop())
    .map(c => ({ change: c, line: `${c.name} ${c.kind === 'renamed' ? `was renamed to ${c.to}` : c.kind === 'removed' ? 'was removed' : 'was deprecated'} in r${c.release}${c.release > current ? ` (a newer release than your r${current}; not yet in effect)` : ''}` }));
}

function notesMentioning(term: string, limit: number): string[] {
  const out: string[] = [];
  const re = new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
  for (const r of migration().releases) {
    for (const n of r.notes) if (re.test(n)) out.push(`r${r.from} → r${r.to}: ${n.replace(/\[#?(\d+)\]\([^)]*\)/g, '#$1').slice(0, 300)}`);
    if (out.length >= limit) break;
  }
  return out.slice(0, limit);
}

/** Words inside a name: GLTFLoader -> gltf, loader; updateForWindowResize -> update, for, window, resize; webgl_animation_cloth -> webgl, animation, cloth. */
const nameParts = (id: string) => id.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const plural = (a: string, b: string) => a === b || a === `${b}s` || b === `${a}s` || a === `${b}es` || b === `${a}es`;
/** A query word matches whole words of a name (or a run of them: "webgl" in WebGLRenderer), never the middle of one ("wind" is not in drawIndex or Window). */
function nameHit(w: string, parts: string[]): boolean {
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (plural(w, p) || (w.length >= 4 && p.startsWith(w) && w.length / p.length >= 0.7)) return true;
    let run = p;
    for (let j = i + 1; j < parts.length && run.length < w.length + 2; j++) { run += parts[j]; if (plural(w, run)) return true; }
  }
  return false;
}
const textHit = (w: string, text: string) => new RegExp(`\\b${w}(s|es|ed|ing)?\\b`, 'i').test(text);

/** Examples that use a class or match words, best first. */
function findExamples(words: string[], cls: string | null, limit: number) {
  const scored = examples().examples.map(e => {
    let s = 0;
    if (cls && e.uses.includes(cls)) s += 20 + Math.max(0, 15 - e.uses.indexOf(cls) * 2); // used a lot in it (uses is sorted by count)
    if (cls && e.addons.some(a => a.endsWith(`/${cls}`))) s += 20;
    for (const w of words) {
      if (nameHit(w, nameParts(e.name))) s += 8;
      if (textHit(w, e.title) || textHit(w, e.info)) s += 4;
      if (e.tags.some(t => t.toLowerCase() === w)) s += 6;
      if (e.uses.some(u => u.toLowerCase() === w)) s += 6;
      if (e.addons.some(a => nameHit(w, nameParts(a)))) s += 3;
    }
    if (e.category.startsWith('webgpu') && !words.some(w => /webgpu|tsl|node/.test(w)) && !(cls && /Node|WebGPU/.test(cls))) s -= 10; // most pages use WebGLRenderer
    return { e, s };
  }).filter(x => x.s > 0).sort((a, b) => b.s - a.s);
  return scored.slice(0, limit).map(({ e }) => `- ${e.name} (${e.category}): ${short(e.info && e.info !== e.title ? e.info : e.title, 90)} · ${EXAMPLE(e.name)}`);
}

const STOP = new Set(['a', 'an', 'the', 'to', 'in', 'of', 'and', 'or', 'how', 'do', 'i', 'with', 'for', 'is', 'my', 'on', 'use', 'make', 'can', 'what', 'why', 'not', 'add']);

function search(idx: ApiIndex, query: string, limit: number): string[] {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 1 && !STOP.has(w));
  const lines: string[] = [];
  const hits: { s: number; line: string }[] = [];
  for (const c of Object.values(idx.classes)) {
    if (c.importFrom.startsWith('three (')) continue;
    const n = c.name.toLowerCase();
    let s = 0;
    for (const w of words) {
      if (n === w) s += 40; else if (nameHit(w, nameParts(c.name))) s += 12;
      if (textHit(w, c.desc)) s += 3;
    }
    if (words.length > 1 && words.every(w => nameHit(w, nameParts(c.name)))) s += 45; // every word in the name: WebGLRenderer for "webgl renderer"
    if (s > 0) hits.push({ s, line: `- ${c.name} (${c.importFrom}): ${short(c.desc, 120)}` });
    for (const m of c.members) {
      const mn = m.name.toLowerCase();
      let ms = 0;
      const mp = nameParts(m.name);
      for (const w of words) { if (mn === w) ms += 25; else if (w.length > 3 && nameHit(w, mp)) ms += 6; }
      if (ms >= 6) hits.push({ s: ms + s / 4, line: `- ${c.name}.${m.name}${m.kind === 'method' ? '()' : ''}: ${short(m.desc, 100)}` });
    }
  }
  hits.sort((a, b) => b.s - a.s);
  const seen = new Set<string>();
  const top = hits.filter(h => (seen.has(h.line) ? false : (seen.add(h.line), true))).slice(0, limit);
  if (top.length) { lines.push('API:'); lines.push(...top.map(h => h.line)); }
  const ex = findExamples(words, null, Math.min(5, limit));
  if (ex.length) { lines.push('official examples:'); lines.push(...ex); }
  return lines;
}

export const docsInput = {
  query: z.string().max(300).optional().describe('A class (InstancedMesh), a member (InstancedMesh.setColorAt or setColorAt), an old name (BoxBufferGeometry), or words ("load gltf with draco", "shadow"). Answers come from the three.js version the project uses.'),
  error: z.string().max(4000).optional().describe('An error or warning message from the console, to explain it and say what to do.'),
  from: z.number().int().min(40).max(400).optional().describe('Upgrade notes: list what changed from this three.js release (e.g. 150) up to the version the project uses.'),
  limit: z.number().int().min(1).max(50).optional().describe('Most items per list (default 12).'),
  guide: z.enum(GUIDE_NAMES).optional().describe('A short threepilot guide: workflow (which tool when), not-visible (checklist when nothing shows), or where to start for start-web, start-game, start-3d-artist, start-motion, start-creative-code.'),
};

export const docsTool = defineTool({
  name: 'docs',
  title: 'three.js documentation for the version in use',
  description: 'Answers from the three.js version the project really uses (its node_modules, or the bundled one): classes with constructor, properties, methods and import line; one member in detail; search by words; the 621 official examples that show it; what an old or removed name became; an explanation of an error message; upgrade notes between versions. Also short guides: which tool when, why nothing shows, where to start for each kind of work (guide). Works offline.',
  input: docsInput,
  positional: 'query',
  readOnly: true,
  async run(args) {
    if (args.guide) return { text: readGuide(args.guide) };
    if (!args.query && !args.error && args.from === undefined) throw new Error(`Give query, error, from or guide.\nGuides:\n${guideList()}`);
    if (args.query && /^\s*guides?\s*$/i.test(args.query)) return { text: `Guides (docs with guide: <name>):\n${guideList()}` };
    const idx = await apiIndex();
    const current = revision(idx.version);
    const limit = args.limit ?? 12;
    const out: string[] = [`three ${idx.version}${idx.own ? ` (the project's own, ${idx.root})` : ' (bundled with threepilot; the project has no three installed)'}`];

    if (args.error) {
      const msg = args.error;
      const known = ERRORS.filter(e => e.test.test(msg));
      out.push('error:');
      if (known.length) for (const k of known.slice(0, 2)) out.push(`- ${k.explain}`);
      // names in the message: renamed or removed APIs, or something imported from the wrong place
      const names = new Set<string>();
      for (const m of msg.matchAll(/THREE\.([A-Z]\w+)/g)) names.add(m[1]!);
      for (const m of msg.matchAll(/export named ['"]?(\w+)/g)) names.add(m[1]!);
      for (const m of msg.matchAll(/\b(\w+) is not (?:a constructor|defined|a function)/g)) names.add(m[1]!.replace(/^THREE\./, ''));
      for (const n of names) {
        const c = idx.classes[n] ?? idx.functions[n];
        const ch = changesFor(n, current);
        if (ch.length) for (const x of ch.slice(0, 2)) out.push(`- ${x.line}`);
        if (c) out.push(`- ${n} exists in three ${idx.version}: import { ${n} } from '${c.importFrom}'`);
        else if (!ch.length && /Buffer(Geometry)$/.test(n) && idx.classes[n.replace('Buffer', '')]) out.push(`- ${n} was the old name: use ${n.replace('Buffer', '')} (the *BufferGeometry aliases were deprecated in r145 and are gone now).`);
        else if (!ch.length && /^[A-Z]/.test(n)) out.push(`- ${n} is not part of three ${idx.version}.`);
      }
      if (!known.length && !names.size) out.push('- Not a message threepilot knows. Search for the key words with query, or check the page with open (it lists every console error with its source).');
    }

    if (args.query) {
      const q = args.query.trim().replace(/^THREE\./, '').replace(/\(\)$/, '');
      const dotted = q.match(/^([A-Za-z_$][\w$]*)[.#]([A-Za-z_$][\w$]*)$/);
      const single = /^[A-Za-z_$][\w$]*$/.test(q);
      let answered = false;
      if (dotted) {
        const hit = findMember(idx, dotted[1]!, dotted[2]!);
        if (hit) { out.push(...memberCard(idx, hit.owner, hit.m)); answered = true; }
      } else if (single) {
        const c = idx.classes[q] ?? (idx.functions[q] ? undefined : Object.values(idx.classes).find(x => x.name.toLowerCase() === q.toLowerCase()));
        if (c) {
          out.push(...classCard(idx, c, limit));
          const ex = findExamples([], c.name, 5);
          if (ex.length) { out.push('official examples using it:'); out.push(...ex); }
          answered = true;
        } else if (idx.functions[q]) {
          const f = idx.functions[q]!;
          out.push(`${f.name}(${sig(f.params)})${f.returns ? `: ${f.returns}` : ''} · import { ${f.name} } from '${f.importFrom}'${f.deprecated ? ` · DEPRECATED ${f.deprecated}` : ''}`);
          if (f.desc) out.push(short(f.desc, 600));
          for (const p of f.params) out.push(`- ${p.name}${p.optional ? ' (optional)' : ''}${p.type ? ` {${p.type}}` : ''}: ${p.desc}`);
          answered = true;
        } else {
          // a member name on its own
          const owners = Object.values(idx.classes).flatMap(c => c.members.filter(m => m.name === q).map(m => ({ owner: c, m })));
          if (owners.length === 1) { out.push(...memberCard(idx, owners[0]!.owner, owners[0]!.m)); answered = true; }
          else if (owners.length > 1) {
            out.push(`${q} is a member of ${owners.length} classes:`);
            for (const o of owners.slice(0, limit)) out.push(`- ${o.owner.name}.${memberLine(o.m)}`);
            answered = true;
          }
        }
      }
      if (!answered && (single || dotted)) {
        const name = dotted ? `${dotted[1]}.${dotted[2]}` : q;
        const ch = changesFor(name, current);
        const notes = notesMentioning(dotted ? dotted[2]! : q, 4);
        if (ch.length || notes.length) {
          const plain = q.replace('Buffer', '');
          out.push(`${name} is not in three ${idx.version}.${/BufferGeometry$/.test(q) && idx.classes[plain] ? ` Use ${plain} instead (same parameters).` : ''}`);
          for (const x of ch.slice(0, 3)) out.push(`- ${x.line}`);
          for (const n of notes) out.push(`- migration guide ${n}`);
          answered = true;
        } else if (/BufferGeometry$/.test(q) && idx.classes[q.replace('Buffer', '')]) {
          out.push(`${q} is the old name of ${q.replace('Buffer', '')} (the *BufferGeometry aliases were deprecated in r145 and are gone now). Use new THREE.${q.replace('Buffer', '')}(...).`);
          answered = true;
        }
      }
      if (!answered) {
        const found = search(idx, q, limit);
        if (found.length) out.push(...found);
        else out.push(`Nothing found for "${q}" in three ${idx.version} or its examples.`);
      }
    }

    if (args.from !== undefined) {
      const rel = migration().releases.filter(r => r.from >= args.from! && r.to <= current).sort((a, b) => a.from - b.from);
      if (!rel.length) out.push(`No migration notes between r${args.from} and r${current}.`);
      else {
        out.push(`upgrade notes r${args.from} → r${current} (${rel.reduce((t, r) => t + r.notes.length, 0)} notes; the three.js team suggests upgrading about 10 releases at a time):`);
        let shown = 0;
        for (const r of rel) {
          if (shown >= limit * 4) { out.push(`...more in the migration guide: https://github.com/mrdoob/three.js/wiki/Migration-Guide`); break; }
          out.push(`r${r.from} → r${r.to}:${r.anchor ? ` https://github.com/mrdoob/three.js/wiki/Migration-Guide#${r.anchor}` : ''}`);
          for (const n of r.notes) { out.push(`- ${n.replace(/\[#?(\d+)\]\([^)]*\)/g, '#$1').slice(0, 260)}`); shown++; }
        }
      }
    }
    return { text: out.join('\n'), json: undefined };
  },
});
