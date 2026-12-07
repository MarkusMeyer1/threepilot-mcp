import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from '@babel/parser';
import { projectThree, ownRoot } from './paths.js';

/** One parameter, as written in the JSDoc. */
export interface Param { name: string; type: string; optional: boolean; default?: string; desc: string }
export interface Member {
  name: string;
  kind: 'method' | 'property' | 'getter' | 'setter';
  static?: boolean;
  params?: Param[];
  returns?: string;
  type?: string;
  default?: string;
  desc: string;
  deprecated?: string;
}
export interface ApiClass {
  name: string;
  extends: string | null;
  file: string;
  importFrom: string;
  desc: string;
  deprecated?: string;
  ctor: Param[] | null;
  members: Member[];
}
export interface ApiFunction { name: string; file: string; importFrom: string; params: Param[]; returns?: string; desc: string; deprecated?: string }
export interface ApiIndex {
  version: string; root: string; own: boolean;
  classes: Record<string, ApiClass>; functions: Record<string, ApiFunction>;
  /** Names each entry point exports. */
  exports: { three: string[]; webgpu: string[]; tsl: string[] };
}

// ---- JSDoc ----

interface Doc { desc: string; tags: { tag: string; text: string }[] }

function parseDoc(raw: string): Doc {
  const lines = raw.replace(/^\*/, '').split('\n').map(l => l.replace(/^\s*\* ?/, ''));
  const desc: string[] = [];
  const tags: { tag: string; text: string }[] = [];
  for (const l of lines) {
    const m = l.match(/^@(\w+)\s*(.*)$/);
    if (m) tags.push({ tag: m[1]!, text: m[2]! });
    else if (tags.length) tags[tags.length - 1]!.text += `\n${l}`;
    else desc.push(l);
  }
  return { desc: clean(desc.join('\n')), tags };
}

/** {@link Foo#bar} → Foo.bar, collapse whitespace, keep paragraphs short. */
function clean(s: string): string {
  return s.replace(/\{@link\s+([^}\s|]+)(?:[\s|]+([^}]+))?\}/g, (_, target: string, text?: string) => text ?? target.replace('#', '.'))
    .replace(/```[\s\S]*?```/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n\n').replace(/(?<!\n)\n(?!\n)/g, ' ').trim();
}

/** "{Type} [name=default] - text" or "{Type} name - text". */
function braced(text: string): { type: string; rest: string } {
  const t = text.trim();
  if (!t.startsWith('{')) return { type: '', rest: t };
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '{') depth++;
    else if (t[i] === '}' && --depth === 0) return { type: t.slice(1, i).trim(), rest: t.slice(i + 1).trim() };
  }
  return { type: '', rest: t };
}

function params(doc: Doc): Param[] {
  return doc.tags.filter(t => t.tag === 'param').map(t => {
    const { type, rest } = braced(t.text);
    const m = rest.match(/^(\[([^\]=]+)(?:=([^\]]*))?\]|[\w$.]+)\s*-?\s*([\s\S]*)$/);
    if (!m) return { name: rest.split(/\s/)[0] || '?', type, optional: false, desc: '' };
    const optional = !!m[2];
    return { name: optional ? m[2]!.trim() : m[1]!, type, optional, default: m[3]?.trim(), desc: clean(m[4] ?? '') };
  }).filter(p => !p.name.includes('.')); // nested option fields stay in the description
}

const tag = (doc: Doc, name: string) => doc.tags.find(t => t.tag === name);
const returns = (doc: Doc) => { const t = tag(doc, 'returns') ?? tag(doc, 'return'); return t ? braced(t.text).type || undefined : undefined; };
const deprecated = (doc: Doc) => { const t = tag(doc, 'deprecated'); return t ? clean(t.text) || 'deprecated' : undefined; };

function leadingDoc(node: any): Doc | null {
  const c = node.leadingComments?.filter((x: any) => x.type === 'CommentBlock' && x.value.startsWith('*')).pop();
  return c ? parseDoc(c.value) : null;
}

// ---- index ----

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'libs') walk(p, out); } else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

async function exportNames(root: string, file: string): Promise<Set<string>> {
  const p = path.join(root, 'build', file);
  if (!fs.existsSync(p)) return new Set();
  const noisy = console.warn;
  console.warn = () => {}; // three may warn when imported twice
  try { return new Set(Object.keys(await import(pathToFileURL(p).href))); } catch { return new Set(); } finally { console.warn = noisy; }
}

function indexFile(file: string, rel: string, importFrom: (name: string) => string, idx: ApiIndex) {
  let ast: any;
  try {
    ast = parse(fs.readFileSync(file, 'utf8'), { sourceType: 'module', errorRecovery: true, plugins: ['classProperties', 'classPrivateProperties', 'classPrivateMethods'] });
  } catch { return; }
  for (const top of ast.program.body) {
    const node = top.type === 'ExportNamedDeclaration' || top.type === 'ExportDefaultDeclaration' ? top.declaration ?? top : top;
    const doc = leadingDoc(top) ?? leadingDoc(node);
    if (node?.type === 'ClassDeclaration' && node.id) {
      const name: string = node.id.name;
      if (!doc || tag(doc, 'private')) continue;
      const cls: ApiClass = {
        name, extends: node.superClass?.name ?? null, file: rel, importFrom: importFrom(name), desc: doc.desc, deprecated: deprecated(doc), ctor: null, members: [],
      };
      for (const el of node.body.body) {
        const keyName = el.key?.name ?? el.key?.value;
        if (!keyName) continue;
        const d = leadingDoc(el);
        if (el.type === 'ClassMethod' && el.kind === 'constructor') {
          if (d) cls.ctor = params(d);
          // properties: `this.x = ...` with a JSDoc block in the constructor
          for (const st of el.body.body) {
            const ex = st.type === 'ExpressionStatement' ? st.expression : null;
            if (!ex || ex.type !== 'AssignmentExpression' || ex.left.type !== 'MemberExpression' || ex.left.object.type !== 'ThisExpression') continue;
            const pname = ex.left.property.name;
            const pd = leadingDoc(st);
            if (!pname || pname.startsWith('_') || !pd || tag(pd, 'private')) continue;
            cls.members.push({ name: pname, kind: 'property', type: braced(tag(pd, 'type')?.text ?? '').type || undefined, default: tag(pd, 'default')?.text.trim().split('\n')[0], desc: pd.desc, deprecated: deprecated(pd) });
          }
          continue;
        }
        if (!d || keyName.startsWith('_') || tag(d, 'private') || el.key.type === 'PrivateName') continue;
        if (el.type === 'ClassMethod') {
          cls.members.push({
            name: keyName, kind: el.kind === 'get' ? 'getter' : el.kind === 'set' ? 'setter' : 'method', static: el.static || undefined,
            params: el.kind === 'method' ? params(d) : undefined, returns: el.kind === 'method' ? returns(d) : undefined,
            type: el.kind !== 'method' ? braced(tag(d, 'type')?.text ?? '').type || undefined : undefined, desc: d.desc, deprecated: deprecated(d),
          });
        } else if (el.type === 'ClassProperty') {
          cls.members.push({ name: keyName, kind: 'property', static: el.static || undefined, type: braced(tag(d, 'type')?.text ?? '').type || undefined, default: tag(d, 'default')?.text.trim(), desc: d.desc, deprecated: deprecated(d) });
        }
      }
      // a setter documented next to its getter: keep one entry
      const seen = new Set<string>();
      cls.members = cls.members.filter(m => { const k = `${m.static ? 's' : ''}${m.name}`; if (seen.has(k)) return false; seen.add(k); return true; });
      if (!idx.classes[name] || rel.startsWith('src/')) idx.classes[name] = cls;
    } else if (doc && !tag(doc, 'private') && top.type === 'ExportNamedDeclaration') {
      // exported functions and TSL nodes: `export function f()` or `export const f = ...`
      const decls = node?.type === 'FunctionDeclaration' ? [{ id: node.id }] : node?.type === 'VariableDeclaration' ? node.declarations : [];
      for (const dcl of decls) {
        const name = dcl.id?.name;
        if (!name || idx.functions[name]) continue;
        idx.functions[name] = { name, file: rel, importFrom: importFrom(name), params: params(doc), returns: returns(doc), desc: doc.desc, deprecated: deprecated(doc) };
      }
    }
  }
}

const memo = new Map<string, Promise<ApiIndex>>();

/** API of the three.js the project uses, from the JSDoc in its own source. Cached on disk per version. */
export function apiIndex(dir: string = process.cwd()): Promise<ApiIndex> {
  const pt = projectThree(dir);
  let p = memo.get(pt.root);
  if (!p) {
    p = build(pt.root, pt.version, pt.own);
    memo.set(pt.root, p);
  }
  return p;
}

async function build(root: string, version: string, own: boolean): Promise<ApiIndex> {
  const ownVer = JSON.parse(fs.readFileSync(path.join(ownRoot(), 'package.json'), 'utf8')).version;
  const key = crypto.createHash('sha1').update(`${root}|${version}|${ownVer}|2`).digest('hex').slice(0, 12);
  const cache = path.join(os.tmpdir(), 'threepilot-mcp', 'api', `three-${version}-${key}.json`);
  if (fs.existsSync(cache)) {
    try { return JSON.parse(fs.readFileSync(cache, 'utf8')); } catch { /* rebuild */ }
  }
  const core = await exportNames(root, 'three.module.js');
  const gpu = await exportNames(root, 'three.webgpu.js');
  const tsl = await exportNames(root, 'three.tsl.js');
  const idx: ApiIndex = { version, root, own, classes: {}, functions: {}, exports: { three: [...core], webgpu: [...gpu], tsl: [...tsl] } };
  const src = path.join(root, 'src');
  if (fs.existsSync(src)) {
    for (const f of walk(src)) {
      const rel = path.relative(root, f).split(path.sep).join('/');
      indexFile(f, rel, n => (core.has(n) ? 'three' : gpu.has(n) ? 'three/webgpu' : tsl.has(n) ? 'three/tsl' : 'three (internal)'), idx);
    }
  }
  const jsm = path.join(root, 'examples', 'jsm');
  if (fs.existsSync(jsm)) {
    for (const f of walk(jsm)) {
      const rel = path.relative(root, f).split(path.sep).join('/');
      const spec = `three/addons/${path.relative(jsm, f).split(path.sep).join('/')}`;
      indexFile(f, rel, () => spec, idx);
    }
  }
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, JSON.stringify(idx));
  return idx;
}

// ---- bundled data: official examples and the migration guide ----

export interface Example { name: string; category: string; title: string; info: string; tags: string[]; addons: string[]; uses: string[] }
export interface Release { from: number; to: number; notes: string[]; anchor?: string }
export interface Change { name: string; kind: 'renamed' | 'removed' | 'deprecated'; to?: string; release: number }

let examplesData: { three: string; examples: Example[] } | null = null;
let migrationData: { three: string; releases: Release[]; changes: Change[] } | null = null;
export function examples() {
  examplesData ??= JSON.parse(fs.readFileSync(path.join(ownRoot(), 'data', 'examples.json'), 'utf8'));
  return examplesData!;
}
export function migration() {
  migrationData ??= JSON.parse(fs.readFileSync(path.join(ownRoot(), 'data', 'migration.json'), 'utf8'));
  return migrationData!;
}

/** Inheritance chain, nearest first, e.g. InstancedMesh → [Mesh, Object3D, EventDispatcher]. */
export function ancestors(idx: ApiIndex, name: string): ApiClass[] {
  const out: ApiClass[] = [];
  let c = idx.classes[name];
  while (c?.extends && idx.classes[c.extends] && out.length < 12) {
    c = idx.classes[c.extends]!;
    out.push(c);
  }
  return out;
}
