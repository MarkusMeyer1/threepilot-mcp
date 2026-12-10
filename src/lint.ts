import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { parse } from '@babel/parser';
import { defineTool } from './tool.js';
import { apiIndex, ancestors, migration, type ApiIndex } from './api.js';

type Severity = 'error' | 'warning' | 'hint';
export interface Finding { file: string; line: number; col: number; severity: Severity; rule: string; message: string; fix?: string }

/** A piece of JavaScript and where it sits in its file (inline <script> tags start further down). */
interface Source { file: string; code: string; line0: number; col0: number; html?: string; kind: 'js' | 'ts' | 'jsx' | 'tsx' }

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', '.vite', 'threepilot-out', 'coverage', '.cache']);
const EXT = /\.(m?js|cjs|jsx|ts|tsx|mts|html?)$/i;

function collect(target: string, out: string[] = [], depth = 0): string[] {
  const st = fs.statSync(target);
  if (st.isFile()) { if (EXT.test(target) && !/\.d\.ts$|\.min\.js$/.test(target)) out.push(target); return out; }
  if (depth > 8 || out.length > 2000) return out;
  for (const e of fs.readdirSync(target, { withFileTypes: true })) {
    if (e.name.startsWith('.') && e.name !== '.') continue;
    if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
    collect(path.join(target, e.name), out, depth + 1);
  }
  return out;
}

/** HTML comments replaced by spaces (newlines kept), so a <script> mentioned in a comment is not code. */
function blankComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, c => c.replace(/[^\n]/g, ' '));
}

const sourceCache = new Map<string, Source[]>();
function sources(file: string): Source[] {
  let c = sourceCache.get(file);
  if (!c) { c = readSources(file); sourceCache.set(file, c); }
  return c;
}

function readSources(file: string): Source[] {
  const raw = fs.readFileSync(file, 'utf8');
  if (/\.html?$/i.test(file)) {
    const text = blankComments(raw);
    const out: Source[] = [];
    for (const m of text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      const attrs = m[1]!;
      if (/\bsrc\s*=/.test(attrs) || /type\s*=\s*["'](?!module|text\/javascript)[^"']*["']/i.test(attrs)) continue;
      const startIdx = m.index! + m[0].indexOf('>') + 1;
      const before = text.slice(0, startIdx);
      const line0 = before.split('\n').length - 1;
      out.push({ file, code: m[2]!, line0, col0: startIdx - before.lastIndexOf('\n') - 1, html: text, kind: 'js' });
    }
    if (!out.length) out.push({ file, code: '', line0: 0, col0: 0, html: text, kind: 'js' });
    return out;
  }
  const text = raw;
  const kind = /\.tsx$/i.test(file) ? 'tsx' : /\.m?ts$/i.test(file) ? 'ts' : /\.jsx$/i.test(file) ? 'jsx' : 'js';
  return [{ file, code: text, line0: 0, col0: 0, kind }];
}

// ---- tiny AST helpers ----

function walk(node: any, visit: (n: any, parents: any[]) => void, parents: any[] = []) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, parents);
  parents.push(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments' || key === 'innerComments' || key === 'extra') continue;
    const v = node[key];
    if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === 'string') walk(c, visit, parents); }
    else if (v && typeof v.type === 'string') walk(v, visit, parents);
  }
  parents.pop();
}
const propName = (m: any): string | null => (m?.type === 'MemberExpression' || m?.type === 'OptionalMemberExpression') ? (m.computed ? (m.property.type === 'StringLiteral' ? m.property.value : null) : m.property.name ?? null) : null;
function dotted(n: any): string | null {
  if (!n) return null;
  if (n.type === 'Identifier') return n.name;
  if (n.type === 'ThisExpression') return 'this';
  if (n.type === 'MemberExpression' && !n.computed) { const o = dotted(n.object); return o ? `${o}.${n.property.name}` : null; }
  return null;
}
const num = (n: any): number | null => n?.type === 'NumericLiteral' ? n.value : n?.type === 'UnaryExpression' && n.operator === '-' && n.argument.type === 'NumericLiteral' ? -n.argument.value : null;
/**
 * True when a uniform slot gets something that is surely not a uniform ({ value }): a number, string, array, an object
 * without value, or new Vector3() and the like. A variable or a field (shared.uTime) may well hold a { value } object
 * shared by several materials, so it is never reported.
 */
function notAUniform(v: any): boolean {
  if (!v) return false;
  if (/^(NumericLiteral|StringLiteral|BooleanLiteral|NullLiteral|TemplateLiteral|ArrayExpression)$/.test(v.type)) return true;
  if (v.type === 'UnaryExpression') return v.argument?.type === 'NumericLiteral';
  if (v.type === 'ObjectExpression') return !v.properties.some((q: any) => (q.key?.name ?? q.key?.value) === 'value' || q.type === 'SpreadElement');
  if (v.type === 'NewExpression') return !/Uniform$/.test(v.callee?.type === 'Identifier' ? v.callee.name : v.callee?.property?.name ?? 'Uniform');
  return false;
}
const isFn = (n: any) => /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ClassMethod|ObjectMethod)$/.test(n?.type);

const CAMERA_PROPS = new Set(['fov', 'aspect', 'near', 'far', 'zoom', 'left', 'right', 'top', 'bottom', 'filmGauge', 'filmOffset']);
const LIT = new Set(['MeshStandardMaterial', 'MeshPhysicalMaterial', 'MeshPhongMaterial', 'MeshLambertMaterial', 'MeshToonMaterial', 'MeshStandardNodeMaterial', 'MeshPhysicalNodeMaterial', 'MeshPhongNodeMaterial', 'MeshLambertNodeMaterial', 'MeshToonNodeMaterial']);
const PER_FRAME_HINT = new Set(['Vector2', 'Vector3', 'Vector4', 'Quaternion', 'Matrix3', 'Matrix4', 'Euler', 'Color', 'Box3', 'Sphere', 'Ray', 'Raycaster', 'Plane']);

interface Project {
  lit: { f: Finding } | null; lights: boolean; env: boolean; bareThree: Map<string, number>; cdnThree: Map<string, string>;
  /** Where WebGPURenderer is created: an HTML file (its own page) or '*' (JS files, one app). */
  webgpu: Set<string>;
  /** GLSL that WebGPURenderer cannot run, reported when the same page or app creates a WebGPURenderer. */
  glsl: { scope: string; f: Finding }[];
  /** HTML files whose page-level checks already ran. */
  pages: Set<string>;
}

function threeEntry(src: string): 'three' | 'webgpu' | 'tsl' | null {
  if (src === 'three') return 'three';
  if (src === 'three/webgpu') return 'webgpu';
  if (src === 'three/tsl') return 'tsl';
  // CDN or local build files, e.g. https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.webgpu.js or ../build/three.webgpu.js
  const b = src.match(/(?:^|\/)build\/three\.(module|core|webgpu(?:\.nodes)?|tsl)(?:\.min)?\.js$/);
  if (b) return b[1] === 'module' || b[1] === 'core' ? 'three' : b[1] === 'tsl' ? 'tsl' : 'webgpu';
  return null;
}
const cdnVersion = (src: string) => (src.match(/\/three@([\d.]+)\//) || [])[1] ?? null;

/** The page's import map ("three" -> URL), or null. */
const importMaps = new Map<string, Record<string, string> | null>();
function importMapOf(html: string): Record<string, string> | null {
  if (!importMaps.has(html)) {
    const m = html.match(/<script\s+type=["']importmap["'][^>]*>([\s\S]*?)<\/script>/i);
    let imports: Record<string, string> | null = null;
    try { imports = m ? JSON.parse(m[1]!).imports ?? null : null; } catch { /* reported as importmap-json */ }
    importMaps.set(html, imports);
  }
  return importMaps.get(html)!;
}

/** Classic (non-module) <script src> tags that load the old global three.js build or examples/js addons. */
function legacyScripts(html: string): { line: number; src: string; kind: 'build' | 'addon' }[] {
  const out: { line: number; src: string; kind: 'build' | 'addon' }[] = [];
  for (const m of html.matchAll(/<script\b([^>]*)>/gi)) {
    const src = (m[1]!.match(/\bsrc\s*=\s*["']([^"']+)["']/i) || [])[1];
    if (!src || /\btype\s*=\s*["']module["']/i.test(m[1]!)) continue;
    const clean = src.replace(/[?#].*$/, '');
    const line = html.slice(0, m.index).split('\n').length;
    if (/(?:^|\/)examples\/js\//.test(clean)) out.push({ line, src, kind: 'addon' });
    else if (/(?:^|\/)three(?:\.min)?\.js$/i.test(clean)) out.push({ line, src, kind: 'build' });
  }
  return out;
}
/** "r128" from a cdnjs (three.js/r128/) or npm CDN (three@0.128.0) URL. */
const scriptRelease = (src: string) => { const m = src.match(/three\.js\/r(\d+)\//) || src.match(/three@0\.(\d+)\./); return m ? `r${m[1]}` : null; };

function lintSource(s: Source, idx: ApiIndex, proj: Project, out: Finding[]) {
  const exportsOf = { three: new Set(idx.exports.three), webgpu: new Set(idx.exports.webgpu), tsl: new Set(idx.exports.tsl) };
  const rev = Number(idx.version.split('.')[1]);
  const add = (node: any, severity: Severity, rule: string, message: string, fix?: string) => {
    const loc = node?.loc?.start ?? { line: 1, column: 0 };
    out.push({ file: s.file, line: s.line0 + loc.line, col: (loc.line === 1 ? s.col0 : 0) + loc.column + 1, severity, rule, message, fix });
  };
  const html = s.html;

  // HTML-level checks (once per file)
  if (html && !proj.pages.has(s.file)) {
    proj.pages.add(s.file);
    const map = html.match(/<script\s+type=["']importmap["'][^>]*>([\s\S]*?)<\/script>/i);
    if (map) {
      try {
        const imports = JSON.parse(map[1]!).imports ?? {};
        for (const [k, v] of Object.entries<string>(imports)) {
          const ver = cdnVersion(v);
          if (ver && /^three(\/|$)/.test(k)) proj.cdnThree.set(`${s.file} import map "${k}"`, ver);
        }
        const versions = new Set(Object.entries<string>(imports).filter(([k]) => /^three(\/|$)/.test(k)).map(([, v]) => cdnVersion(v)).filter(Boolean));
        const mapLine = html.slice(0, map.index).split('\n').length;
        if (versions.size > 1) out.push({ file: s.file, line: mapLine, col: 1, severity: 'error', rule: 'mixed-versions', message: `The import map loads three from ${versions.size} different versions (${[...versions].join(', ')}): two copies of three.js run side by side and objects from one do not work with the other.`, fix: 'Use the same version for "three" and "three/addons/".' });
      } catch {
        add(null, 'error', 'importmap-json', 'The import map is not valid JSON, so the browser ignores it and "three" cannot be found.');
      }
    }
    for (const c of html.matchAll(/<canvas\b[^>]*>/gi)) {
      if (!/aria-(label|hidden|labelledby)|role=/.test(c[0])) {
        const line = html.slice(0, c.index).split('\n').length;
        out.push({ file: s.file, line, col: 1, severity: 'hint', rule: 'canvas-a11y', message: 'The <canvas> has no text for screen readers.', fix: 'Add aria-hidden="true" if it is decoration, or aria-label="what the scene shows".' });
      }
    }
    if ((html.match(/<section\b/gi) ?? []).length >= 2 && /setAnimationLoop|requestAnimationFrame/.test(html) && !/prefers-reduced-motion/.test(html)) {
      out.push({ file: s.file, line: 1, col: 1, severity: 'hint', rule: 'reduced-motion', message: 'This page animates but ignores the "reduce motion" setting some visitors turn on.', fix: "const reduce = matchMedia('(prefers-reduced-motion: reduce)'); then slow or stop the motion when reduce.matches." });
    }
    // the old global build (<script src=".../three.min.js">) and examples/js addons
    const importMapFix = `<script type="importmap">{ "imports": { "three": "https://cdn.jsdelivr.net/npm/three@${idx.version}/build/three.module.js", "three/addons/": "https://cdn.jsdelivr.net/npm/three@${idx.version}/examples/jsm/" } }</script> then <script type="module"> import * as THREE from 'three'; </script>`;
    for (const l of legacyScripts(html)) {
      if (l.kind === 'build') {
        const rel = scriptRelease(l.src);
        out.push({ file: s.file, line: l.line, col: 1, severity: 'warning', rule: 'legacy-script', message: `three.js${rel ? ` ${rel}` : ''} is loaded as an old global script. build/three.js and three.min.js were removed in r161, so this page cannot move to a current release this way; the code is checked against three ${idx.version}.`, fix: importMapFix });
      } else {
        const rel = l.src.replace(/[?#].*$/, '').split('/examples/js/')[1] ?? l.src.split('examples/js/')[1] ?? '';
        out.push({ file: s.file, line: l.line, col: 1, severity: 'error', rule: 'legacy-addon', message: `"${rel}" comes from examples/js, which was removed in r148: addons are ES modules only now.`, fix: `import { ${path.basename(rel, '.js')} } from 'three/addons/${rel}'` });
      }
    }
  }
  if (!s.code.trim()) return;

  let ast: any;
  try {
    const plugins: any[] = [];
    if (s.kind === 'jsx' || s.kind === 'tsx') plugins.push('jsx');
    if (s.kind === 'ts' || s.kind === 'tsx') plugins.push('typescript');
    ast = parse(s.code, { sourceType: 'module', errorRecovery: true, plugins });
  } catch (e) {
    const m = (e as Error).message;
    const loc = (e as any).loc ?? { line: 1, column: 0 };
    out.push({ file: s.file, line: s.line0 + loc.line, col: loc.column + 1, severity: 'error', rule: 'syntax', message: `The code does not parse: ${m.replace(/\s*\(\d+:\d+\)$/, '')}` });
    return;
  }
  for (const e of ast.errors ?? []) add({ loc: e.loc ? { start: e.loc } : undefined }, 'error', 'syntax', `Syntax: ${String(e.message ?? e.reasonCode).replace(/\s*\(\d+:\d+\)$/, '')}`);

  // ---- imports: which names are three.js ----
  const ns = new Map<string, 'three' | 'webgpu' | 'tsl'>(); // THREE -> entry
  const named = new Map<string, { name: string; entry: string }>(); // local -> three class name
  const fns = new Map<string, any>(); // function name -> node, for handlers passed by name
  for (const st of ast.program.body) {
    if (st.type === 'ImportDeclaration') {
      const src: string = st.source.value;
      // the page's import map decides what a bare name loads: official WebGPU examples map "three" to three.webgpu.js
      const mapped = html ? importMapOf(html)?.[src] : undefined;
      const entry = (mapped ? threeEntry(mapped) : null) ?? threeEntry(src);
      const ver = cdnVersion(src);
      if (ver) proj.cdnThree.set(`${s.file}:${s.line0 + st.loc.start.line}`, ver);
      if (src === 'three' && !proj.bareThree.has(s.file)) proj.bareThree.set(s.file, s.line0 + st.loc.start.line);
      if (entry) {
        for (const sp of st.specifiers) {
          if (sp.type === 'ImportNamespaceSpecifier') ns.set(sp.local.name, entry);
          else if (sp.type === 'ImportSpecifier') {
            const imported = sp.imported.name ?? sp.imported.value;
            named.set(sp.local.name, { name: imported, entry });
            if (!exportsOf[entry].has(imported)) apiProblem(sp, imported, entry);
          }
        }
      }
      // addons
      const rel = src.startsWith('three/addons/') ? src.slice('three/addons/'.length) : src.startsWith('three/examples/jsm/') ? src.slice('three/examples/jsm/'.length) : (src.match(/\/three(?:@[^/]+)?\/examples\/jsm\/(.+)$/) || [])[1];
      if (rel) {
        if (src.startsWith('three/examples/jsm/')) add(st, 'hint', 'addons-path', `"${src}" works, but the documented path is "three/addons/${rel}".`, `import ... from 'three/addons/${rel}'`);
        if (rel && !fs.existsSync(path.join(idx.root, 'examples', 'jsm', rel))) {
          const dir = path.join(idx.root, 'examples', 'jsm', path.dirname(rel));
          const near = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.toLowerCase().startsWith(path.basename(rel).slice(0, 5).toLowerCase())).slice(0, 3) : [];
          add(st, 'error', 'addon-missing', `three ${idx.version} has no addon "${rel}".${near.length ? ` Did you mean ${near.map(n => `${path.dirname(rel)}/${n}`).join(' or ')}?` : ''}`);
        }
        for (const sp of st.specifiers) if (sp.type === 'ImportSpecifier') named.set(sp.local.name, { name: sp.imported.name ?? sp.imported.value, entry: 'addon' });
      }
    }
    if (st.type === 'FunctionDeclaration' && st.id) fns.set(st.id.name, st);
    if (st.type === 'VariableDeclaration') for (const d of st.declarations) if (d.id?.type === 'Identifier' && isFn(d.init)) fns.set(d.id.name, d.init);
  }
  // a page that loads the old global build uses window.THREE: check it like an import of 'three'
  if (html && !ns.has('THREE') && !/\b(?:const|let|var|function|class)\s+THREE\b/.test(s.code) && legacyScripts(html).some(l => l.kind === 'build')) ns.set('THREE', 'three');
  const scope = html ? s.file : '*';

  function apiProblem(node: any, name: string, entry: 'three' | 'webgpu' | 'tsl') {
    const where = entry === 'three' ? "'three'" : `'three/${entry}'`;
    const other = (['three', 'webgpu', 'tsl'] as const).find(e => e !== entry && exportsOf[e].has(name));
    const addonCls = idx.classes[name]?.importFrom.startsWith('three/addons/') ? idx.classes[name] : null;
    const change = migration().changes.find(c => c.name === name && c.release <= rev);
    if (other) add(node, 'error', 'wrong-entry', `${name} is not exported from ${where}; it comes from '${other === 'three' ? 'three' : `three/${other}`}'.`, `import { ${name} } from '${other === 'three' ? 'three' : `three/${other}`}'`);
    else if (addonCls) add(node, 'error', 'addon-import', `${name} is an addon, not part of ${where}.`, `import { ${name} } from '${addonCls.importFrom}'`);
    else if (change) add(node, 'error', 'api-removed', `${name} ${change.kind === 'renamed' ? `was renamed to ${change.to}` : change.kind === 'removed' ? 'was removed' : 'is deprecated'} (r${change.release}); three ${idx.version} does not have it.`, change.to ? `use ${change.to}` : undefined);
    else if (/BufferGeometry$/.test(name) && exportsOf.three.has(name.replace('Buffer', ''))) add(node, 'error', 'api-removed', `${name} is the old name of ${name.replace('Buffer', '')} (the *BufferGeometry aliases were deprecated in r145 and are gone).`, `new THREE.${name.replace('Buffer', '')}(...) with the same parameters`);
    else add(node, 'error', 'api-unknown', `${name} is not exported from ${where} in three ${idx.version}.`);
  }

  /** The three class a `new X()` / `new THREE.X()` makes, or null. */
  const classOf = (callee: any): string | null => {
    if (callee?.type === 'Identifier' && named.has(callee.name)) return named.get(callee.name)!.name;
    if (callee?.type === 'MemberExpression' && callee.object.type === 'Identifier' && ns.has(callee.object.name) && !callee.computed) return callee.property.name;
    return null;
  };

  // ---- first pass: variable types, light targets, function bodies ----
  const types = new Map<string, string>(); // variable -> three class
  const loops: any[] = []; // animation loop callbacks
  const keyHandlers: any[] = [];
  const resizeHandlers: any[] = [];
  const fnOf = (arg: any) => (isFn(arg) ? arg : arg?.type === 'Identifier' ? fns.get(arg.name) : null);
  walk(ast.program, n => {
    if (n.type === 'CallExpression') {
      const m = propName(n.callee) ?? (n.callee.type === 'Identifier' ? n.callee.name : null); // window.addEventListener or addEventListener
      if (m === 'setAnimationLoop' || (n.callee.type === 'Identifier' && n.callee.name === 'requestAnimationFrame')) { const f = fnOf(n.arguments[0]); if (f) loops.push(f); }
      if (m === 'addEventListener' && n.arguments[0]?.type === 'StringLiteral') {
        const f = fnOf(n.arguments[1]);
        if (f && /^key(down|press)$/.test(n.arguments[0].value)) keyHandlers.push(f);
        if (f && n.arguments[0].value === 'resize') resizeHandlers.push(f);
      }
    }
    if (n.type === 'NewExpression' && n.callee.type === 'Identifier' && n.callee.name === 'ResizeObserver') { const f = fnOf(n.arguments[0]); if (f) resizeHandlers.push(f); }
    if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.init?.type === 'NewExpression') {
      const c = classOf(n.init.callee);
      if (c) types.set(n.id.name, c);
    }
    if (n.type === 'AssignmentExpression' && n.left.type === 'Identifier' && n.right?.type === 'NewExpression') {
      const c = classOf(n.right.callee);
      if (c) types.set(n.left.name, c);
    }
  });
  const code = s.code;
  const isA = (cls: string | undefined, base: string) => !!cls && (cls === base || ancestors(idx, cls).some(a => a.name === base));

  const reported = new Set<string>();
  const once = (key: string) => (reported.has(key) ? false : (reported.add(key), true));

  walk(ast.program, (n, parents) => {
    // THREE.X that does not exist
    if (n.type === 'MemberExpression' && !n.computed && n.object.type === 'Identifier' && ns.has(n.object.name)) {
      const name = n.property.name;
      const entry = ns.get(n.object.name)!;
      if (!exportsOf[entry].has(name) && once(`api:${name}:${n.loc.start.line}`)) apiProblem(n, name, entry);
    }

    if (n.type === 'NewExpression') {
      const cls = classOf(n.callee);
      if (cls) {
        const c = idx.classes[cls];
        if (c?.deprecated && once(`dep:${cls}`)) {
          add(n, 'warning', 'deprecated', `${cls} is deprecated (${c.deprecated.replace(/\.$/, '')}).${cls === 'Clock' ? ' Use THREE.Timer: timer.update(time) in the loop, then timer.getDelta() / getElapsed().' : ''}`);
        }
        if (/Material$/.test(cls) && (n.arguments[0]?.type === 'NumericLiteral' || n.arguments[0]?.type === 'StringLiteral')) {
          add(n, 'error', 'material-params', `${cls} takes one options object, not a colour value: the colour is ignored.`, `new ${dotted(n.callee)}({ color: ${code.slice(n.arguments[0].start, n.arguments[0].end)} })`);
        }
        if (cls === 'Color' && n.arguments.length === 3) {
          const vals = n.arguments.map(num);
          if (vals.some((v: number | null) => v !== null && v > 1)) add(n, 'warning', 'color-255', `Color(r, g, b) takes 0 to 1 per channel, not 0 to 255: values above 1 are over-bright.`, `new ${dotted(n.callee)}(${vals.map((v: number | null, i: number) => (v !== null ? +(v / 255).toFixed(3) : code.slice(n.arguments[i].start, n.arguments[i].end))).join(', ')})  or  new Color('rgb(${vals.join(', ')})')`);
        }
        if (LIT.has(cls) && !proj.lit) proj.lit = { f: { file: s.file, line: s.line0 + n.loc.start.line, col: n.loc.start.column + 1, severity: 'warning', rule: 'no-light', message: `${cls} needs light, but no light or environment map is created anywhere: it renders black.`, fix: 'Add a light (new THREE.HemisphereLight(0xffffff, 0x444444, 2)) or set scene.environment (RoomEnvironment or an HDR).' } };
        if (/Light$/.test(cls) && cls !== 'LightProbe') proj.lights = true;
        if (cls === 'WebGPURenderer') proj.webgpu.add(scope);
        if (/^(Raw)?ShaderMaterial$/.test(cls)) proj.glsl.push({ scope, f: { file: s.file, line: s.line0 + n.loc.start.line, col: n.loc.start.column + 1, severity: 'error', rule: 'webgpu-glsl', message: `${cls} is GLSL, which WebGPURenderer cannot run: it logs 'Material "${cls}" is not compatible' and the mesh draws without your shader.`, fix: "Write it with TSL: a node material (MeshBasicNodeMaterial, MeshStandardNodeMaterial) with colorNode / positionNode from 'three/tsl'. Or keep GLSL and use WebGLRenderer." } });
        if (/RoomEnvironment|HDRLoader|RGBELoader|EXRLoader|PMREMGenerator|UltraHDRLoader/.test(cls)) proj.env = true;
        // allocations inside the animation loop
        const loop = parents.find(p => loops.includes(p));
        if (loop) {
          if (/Geometry$/.test(cls) && once(`leak:${cls}`)) add(n, 'warning', 'loop-leak', `new ${cls} runs every frame: GPU memory grows (a leak) unless the old one is disposed.`, 'Create it once outside the loop and change its values, or call oldGeometry.dispose().');
          else if (/(Material|Texture|RenderTarget)$/.test(cls) && once(`leak:${cls}`)) add(n, 'warning', 'loop-leak', `new ${cls} runs every frame: it is uploaded to the GPU again and again.`, 'Create it once outside the loop.');
          else if (PER_FRAME_HINT.has(cls) && once(`alloc:${cls}`)) add(n, 'hint', 'loop-alloc', `new ${cls} runs every frame: garbage collection can cause stutter.`, `const tmp = new THREE.${cls}(); outside the loop, then reuse it (tmp.set(...)).`);
        }
      }
    }
    if (n.type === 'AssignmentExpression' && /environment$/.test(dotted(n.left) ?? '')) proj.env = true;
    if (n.type === 'AssignmentExpression' && n.left.type === 'MemberExpression' && propName(n.left) === 'onBeforeCompile') {
      proj.glsl.push({ scope, f: { file: s.file, line: s.line0 + n.loc.start.line, col: n.loc.start.column + 1, severity: 'warning', rule: 'webgpu-glsl', message: 'WebGPURenderer never calls onBeforeCompile: this shader change is skipped without any error.', fix: "Use a node material and change it with TSL (colorNode, positionNode, ... from 'three/tsl')." } });
    }

    if (n.type === 'CallExpression' && (n.callee.type === 'MemberExpression' || n.callee.type === 'OptionalMemberExpression')) {
      const m = propName(n.callee);
      const recv = n.callee.object;
      const recvText = code.slice(recv.start, recv.end);
      if (m && /^getWorld(Position|Quaternion|Scale|Direction)$/.test(m) && n.arguments.length === 0) {
        add(n, 'error', 'missing-target', `${m}() needs a target to write into; without one it throws.`, `${recvText}.${m}(new THREE.${m === 'getWorldQuaternion' ? 'Quaternion' : 'Vector3'}())`);
      }
      if ((m === 'getSize' || m === 'getCenter') && n.arguments.length === 0 && (/box|bounds|renderer/i.test(recvText) || isA(types.get(recvText), 'Box3') || isA(types.get(recvText), 'WebGLRenderer'))) {
        add(n, 'error', 'missing-target', `${m}() needs a target vector in three.js; without one it throws.`, `${recvText}.${m}(new THREE.${/renderer/i.test(recvText) ? 'Vector2' : 'Vector3'}())`);
      }
      if (m === 'setRGB' && n.arguments.map(num).some((v: number | null) => v !== null && v > 1)) add(n, 'warning', 'color-255', 'setRGB takes 0 to 1 per channel, not 0 to 255.', `${recvText}.setRGB(${n.arguments.map((a: any) => { const v = num(a); return v !== null ? +(v / 255).toFixed(3) : code.slice(a.start, a.end); }).join(', ')})`);
      if (m && /^rotate[XYZ]$/.test(m) && Math.abs(num(n.arguments[0]) ?? 0) > 6.3) add(n, 'warning', 'degrees', `${m}(${num(n.arguments[0])}) is in radians: ${num(n.arguments[0])} radians is many full turns. For degrees use THREE.MathUtils.degToRad(${num(n.arguments[0])}).`);
      if (m === 'set' && propName(recv) === 'rotation' && n.arguments.some((a: any) => Math.abs(num(a) ?? 0) > 6.3)) add(n, 'warning', 'degrees', `rotation.set(${n.arguments.map((a: any) => code.slice(a.start, a.end)).join(', ')}) is in radians, not degrees: 90° is Math.PI / 2.`, `rotation.set(${n.arguments.map((a: any) => { const v = num(a); return v !== null && Math.abs(v) > 6.3 ? `THREE.MathUtils.degToRad(${v})` : code.slice(a.start, a.end); }).join(', ')})`);
      if (m === 'setPixelRatio' && n.arguments[0] && /^(window\.)?devicePixelRatio$/.test(code.slice(n.arguments[0].start, n.arguments[0].end))) add(n, 'hint', 'pixel-ratio', 'Phones report 3x pixels: drawing 9 times the pixels of 1x for little visible gain.', `${recvText}.setPixelRatio(Math.min(devicePixelRatio, 2))`);
      if (m === 'setFromCamera') {
        const arg = n.arguments[0];
        const fnScope = parents.slice().reverse().find(isFn) ?? ast.program;
        const name = dotted(arg);
        const pixels = (x: any) => !!x && /\b(clientX|clientY|offsetX|offsetY|pageX|pageY)\b/.test(code.slice(x.start, x.end)) && !/[/]/.test(code.slice(x.start, x.end));
        let bad = arg?.type === 'NewExpression' && arg.arguments.some(pixels);
        if (!bad && name) {
          walk(fnScope, k => {
            if (k.type === 'CallExpression' && dotted(k.callee) === `${name}.set` && k.arguments.some(pixels)) bad = true;
            if (k.type === 'AssignmentExpression' && /\.(x|y)$/.test(dotted(k.left) ?? '') && dotted(k.left)!.startsWith(`${name}.`) && pixels(k.right)) bad = true;
          });
        }
        if (bad) add(n, 'error', 'raycast-pixels', 'setFromCamera expects the pointer in -1 to 1 (normalized device coordinates), not pixels: the ray misses.', 'pointer.set((e.clientX - rect.left) / rect.width * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1) with rect = canvas.getBoundingClientRect()');
      }
    }

    if (n.type === 'AssignmentExpression' && n.operator === '=' && n.left.type === 'MemberExpression') {
      const p = propName(n.left);
      const objText = code.slice(n.left.object.start, n.left.object.end);
      // mesh.position = new Vector3(...)
      if (p && /^(position|rotation|scale|quaternion)$/.test(p)) {
        const rightCls = n.right.type === 'NewExpression' ? classOf(n.right.callee) : null;
        if (rightCls || isA(types.get(objText), 'Object3D')) add(n, 'error', 'readonly-transform', `${objText}.${p} cannot be replaced (it is read-only on Object3D, this throws or is ignored).`, `${objText}.${p}.copy(${code.slice(n.right.start, n.right.end)})  or  ${objText}.${p}.set(...)`);
      }
      // rotation.y = 90
      if (p && /^[xyz]$/.test(p) && propName(n.left.object) === 'rotation' && Math.abs(num(n.right) ?? 0) > 6.3) {
        add(n, 'warning', 'degrees', `${code.slice(n.left.start, n.left.end)} = ${num(n.right)} is in radians: that is ${(Math.abs(num(n.right)!) / (Math.PI * 2)).toFixed(1)} full turns. For ${num(n.right)}° use THREE.MathUtils.degToRad(${num(n.right)}).`, `${code.slice(n.left.start, n.left.end)} = THREE.MathUtils.degToRad(${num(n.right)})`);
      }
      // material.uniforms.time = 1
      if (propName(n.left.object) === 'uniforms' && notAUniform(n.right)) {
        add(n, 'error', 'uniform-value', `${code.slice(n.left.start, n.left.end)} replaces the uniform object; the shader keeps the old value.`, `${code.slice(n.left.start, n.left.end)}.value = ${code.slice(n.right.start, n.right.end)}`);
      }
    }
    // new ShaderMaterial({ uniforms: { time: 0 } })
    if (n.type === 'ObjectProperty' && (n.key?.name === 'uniforms' || n.key?.value === 'uniforms') && n.value.type === 'ObjectExpression') {
      const owner = parents[parents.length - 2];
      if (owner?.type === 'NewExpression' && /ShaderMaterial$/.test(classOf(owner.callee) ?? '')) {
        for (const u of n.value.properties) {
          if (u.type === 'ObjectProperty' && notAUniform(u.value)) {
            add(u, 'error', 'uniform-value', `Uniform "${u.key.name ?? u.key.value}" must be written as { value: ... }.`, `${u.key.name ?? u.key.value}: { value: ${code.slice(u.value.start, u.value.end)} }`);
          }
        }
      }
    }
  });

  // ---- per-function checks ----
  walk(ast.program, n => {
    if (!(isFn(n) || n.type === 'Program')) return;
    const assigned: { obj: string; prop: string; node: any }[] = [];
    const updated = new Set<string>();
    walk(n.body ?? n, (k, parents) => {
      if (k !== n && isFn(k)) return; // nested functions are checked on their own
      if (parents.some(p => p !== n && isFn(p))) return;
      if (k.type === 'AssignmentExpression' && k.left.type === 'MemberExpression') {
        const p = propName(k.left);
        const o = dotted(k.left.object);
        if (p && o && CAMERA_PROPS.has(p) && (/camera/i.test(o) || isA(types.get(o), 'Camera'))) assigned.push({ obj: o, prop: p, node: k });
      }
      if (k.type === 'CallExpression' && propName(k.callee) === 'updateProjectionMatrix') updated.add(dotted(k.callee.object) ?? '');
    });
    for (const a of assigned) {
      if (!updated.has(a.obj) && once(`upm:${a.obj}:${n.start}`)) add(a.node, 'warning', 'projection-update', `${a.obj}.${a.prop} changed without ${a.obj}.updateProjectionMatrix(): the change does not show.`, `${a.obj}.updateProjectionMatrix()`);
    }
  });

  for (const h of resizeHandlers) {
    const body = code.slice(h.start, h.end);
    if (/\.aspect\s*=/.test(body) && !/setSize\s*\(|setViewport\s*\(/.test(body)) add(h, 'warning', 'resize', 'The resize handler updates the camera but not the canvas: call renderer.setSize(width, height).');
    if (/setSize\s*\([^)]*(innerWidth|clientWidth|offsetWidth|\bw\b|width)/.test(body) && !/\.aspect\s*=|left\s*=|zoom/.test(body) && /PerspectiveCamera/.test(code)) add(h, 'warning', 'resize', 'The resize handler resizes the canvas but not the camera: the picture stretches.', 'camera.aspect = width / height; camera.updateProjectionMatrix();');
  }
  const sized = /setSize\s*\(\s*(window\.)?innerWidth/.exec(code);
  if (/WebGL(?:GPU)?Renderer|WebGPURenderer/.test(code) && sized && !/['"]resize['"]|onresize|ResizeObserver/.test(code)) {
    add({ loc: { start: { line: code.slice(0, sized.index).split('\n').length, column: 0 } } }, 'hint', 'resize', 'The canvas is sized to the window once and never follows it when the window or phone rotates.', "addEventListener('resize', () => { camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); renderer.setSize(innerWidth, innerHeight); });");
  }
  for (const h of keyHandlers) {
    const body = code.slice(h.start, h.end);
    if (/['"](?: |Space|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|PageDown|PageUp)['"]/.test(body) && !/preventDefault/.test(body)) add(h, 'hint', 'key-scroll', 'This key handler uses Space or the arrow keys without event.preventDefault(): on a page that scrolls, the page moves too.', 'if (gameKeys.includes(e.code)) e.preventDefault();');
  }
  // instanced and attribute changes inside the loop that never reach the GPU
  for (const f of loops) {
    const body = code.slice(f.start, f.end);
    if (/\.setMatrixAt\s*\(/.test(body) && !/instanceMatrix\.needsUpdate\s*=\s*true/.test(code)) add(f, 'warning', 'needs-update', 'setMatrixAt runs in the loop, but instanceMatrix.needsUpdate = true is never set: the instances do not move.', 'mesh.instanceMatrix.needsUpdate = true; after the loop over instances');
    if (/\.setColorAt\s*\(/.test(body) && !/instanceColor\.needsUpdate\s*=\s*true/.test(code)) add(f, 'warning', 'needs-update', 'setColorAt runs in the loop, but instanceColor.needsUpdate = true is never set: colours do not change.', 'mesh.instanceColor.needsUpdate = true;');
    if (/\.(setXYZ|setXY|setX|setY|setZ)\s*\(|attributes\.\w+\.array\[/.test(body) && !/\.needsUpdate\s*=\s*true/.test(body)) add(f, 'warning', 'needs-update', 'Geometry attributes change in the loop without attribute.needsUpdate = true: the shape does not change on screen.', 'geometry.attributes.position.needsUpdate = true;');
  }
  // light.target moved but never added to the scene
  for (const [v, cls] of types) {
    if (!/^(DirectionalLight|SpotLight)$/.test(cls)) continue;
    const moved = new RegExp(`\\b${v}\\.target\\.position`).exec(code);
    if (moved && !new RegExp(`\\.add\\([^)]*\\b${v}\\.target\\b`).test(code) && !new RegExp(`\\b${v}\\.target\\s*=`).test(code)) {
      add({ loc: { start: { line: code.slice(0, moved.index).split('\n').length, column: 0 } } }, 'warning', 'light-target', `${v}.target is moved but never added to the scene, so the ${cls} keeps pointing at the old spot.`, `scene.add(${v}.target);`);
    }
  }
  // colour textures without sRGB
  for (const m of code.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*[\w.]*(?:new\s+(?:THREE\.)?TextureLoader\(\)|textureLoader|loader)\.load\(/gi)) {
    const v = m[1]!;
    if (new RegExp(`\\b(map|emissiveMap)\\s*[:=]\\s*${v}\\b`).test(code) && !new RegExp(`\\b${v}\\.colorSpace\\s*=`).test(code)) {
      const line = code.slice(0, m.index).split('\n').length;
      out.push({ file: s.file, line: s.line0 + line, col: 1, severity: 'hint', rule: 'color-space', message: `Texture "${v}" is a colour map without colorSpace = SRGBColorSpace: it looks washed out.`, fix: `${v}.colorSpace = THREE.SRGBColorSpace;` });
    }
  }
}

export const lintInput = {
  path: z.string().optional().describe('A file (.js, .ts, .jsx, .tsx, .html) or a folder (default: the working folder; node_modules, dist and build are skipped).'),
  code: z.string().max(200000).optional().describe('Check this code instead of files (JavaScript; HTML if it starts with <).'),
  limit: z.number().int().min(1).max(500).optional().describe('Most findings to list (default 40).'),
};

export const lintTool = defineTool({
  name: 'lint',
  title: 'Check three.js code for mistakes',
  description: 'Checks code against the three.js version the project really uses: names that do not exist or were renamed or removed (with the replacement), imports from the wrong place, deprecated APIs, and the mistakes agents often make (colour 0-255, degrees instead of radians, raycast with pixels, fov without updateProjectionMatrix, resize without setSize, getWorldPosition without a target, replacing position or a uniform, needsUpdate, light.target, per-frame allocations, missing lights), the old global three.min.js and examples/js scripts, and GLSL (ShaderMaterial, onBeforeCompile) on WebGPURenderer. Returns fixes as suggestions; never changes files.',
  input: lintInput,
  positional: 'path',
  readOnly: true,
  async run(args) {
    if (args.path && args.code) throw new Error('Give path or code, not both.');
    const idx = await apiIndex();
    const findings: Finding[] = [];
    const proj: Project = { lit: null, lights: false, env: false, bareThree: new Map(), cdnThree: new Map(), webgpu: new Set(), glsl: [], pages: new Set() };
    let files: string[] = [];
    if (args.code) {
      const isHtml = args.code.trimStart().startsWith('<');
      const s: Source = { file: isHtml ? 'code.html' : 'code.js', code: args.code, line0: 0, col0: 0, kind: 'js' };
      if (isHtml) {
        const parts: Source[] = [];
        for (const m of blankComments(args.code).matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
          if (/\bsrc\s*=|importmap/.test(m[1]!)) continue;
          const startIdx = m.index! + m[0].indexOf('>') + 1;
          parts.push({ file: 'code.html', code: m[2]!, line0: args.code.slice(0, startIdx).split('\n').length - 1, col0: 0, kind: 'js', html: args.code });
        }
        for (const p of parts.length ? parts : [{ ...s, code: '', html: args.code }]) lintSource(p, idx, proj, findings);
      } else lintSource(s, idx, proj, findings);
    } else {
      const target = path.resolve(args.path ?? '.');
      if (!fs.existsSync(target)) throw new Error(`Not found: ${args.path}`);
      files = collect(target);
      if (!files.length) throw new Error(`No .js, .ts, .jsx, .tsx or .html files in ${args.path ?? 'the working folder'}.`);
      for (const f of files) for (const s of sources(f)) lintSource(s, idx, proj, findings);
    }
    if (proj.lit && !proj.lights && !proj.env) findings.push(proj.lit.f);
    for (const g of proj.glsl) if (proj.webgpu.has(g.scope)) findings.push(g.f);
    // per page: two versions, or a bare "three" next to a CDN URL, load two copies of three.js
    const byFile = new Map<string, Set<string>>();
    for (const [k, v] of proj.cdnThree) { const f = k.replace(/(:\d+| import map .*)$/, ''); if (!byFile.has(f)) byFile.set(f, new Set()); byFile.get(f)!.add(v); }
    for (const [f, vs] of byFile) {
      if (vs.size > 1 && !findings.some(x => x.file === f && x.rule === 'mixed-versions')) findings.push({ file: f, line: 1, col: 1, severity: 'error', rule: 'mixed-versions', message: `This page loads three.js from a CDN in ${vs.size} versions (${[...vs].join(', ')}): two copies run side by side.` });
    }
    for (const [f, line] of proj.bareThree) {
      if ([...proj.cdnThree.keys()].some(k => k.startsWith(`${f}:`))) findings.push({ file: f, line, col: 1, severity: 'warning', rule: 'mixed-sources', message: 'three is imported both as "three" and from a CDN URL in this file: two copies of three.js load ("Multiple instances of Three.js being imported").' });
    }
    const versions = new Set(proj.cdnThree.values());
    if (idx.own && versions.size && ![...versions].includes(idx.version)) findings.push({ file: [...byFile.keys()][0]!, line: 1, col: 1, severity: 'warning', rule: 'cdn-version', message: `A CDN loads three@${[...versions].join(', ')} but the project has three ${idx.version} installed: the code is checked against ${idx.version}.` });

    const order: Record<Severity, number> = { error: 0, warning: 1, hint: 2 };
    findings.sort((a, b) => order[a.severity] - order[b.severity] || a.file.localeCompare(b.file) || a.line - b.line);
    const counts = { error: 0, warning: 0, hint: 0 };
    for (const f of findings) counts[f.severity]++;
    const rel = (f: string) => { const r = path.relative(process.cwd(), f); return !r || r.startsWith('..') ? f : r; };
    const lines = [`lint  ${args.code ? 'code' : `${files.length} file(s)`} · three ${idx.version}${idx.own ? '' : ' (bundled; the project has no three installed)'} · ${counts.error} error(s), ${counts.warning} warning(s), ${counts.hint} hint(s)`];
    const limit = args.limit ?? 40;
    for (const f of findings.slice(0, limit)) {
      lines.push(`${rel(f.file)}:${f.line}:${f.col} ${f.severity} ${f.rule}  ${f.message}`);
      if (f.fix) lines.push(`  fix: ${f.fix}`);
    }
    if (findings.length > limit) lines.push(`...${findings.length - limit} more (raise limit)`);
    if (!findings.length) lines.push('No problems found. lint reads the code only: use open to see it run.');
    return { text: lines.join('\n'), ok: counts.error === 0, json: { findings, counts } };
  },
});
