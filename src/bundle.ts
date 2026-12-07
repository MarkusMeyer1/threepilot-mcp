import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Response } from 'playwright-core';
import { openPage, stepFrames, waitForQuiet, type OpenOptions } from './session.js';

/**
 * One HTML file that runs offline: the page is opened once, every file it loads is recorded, then
 * the page's JavaScript modules are bundled and minified with esbuild into one inline module (or, when a
 * module cannot be bundled, put into an import map as data: URLs), and the other files (models, textures,
 * decoders) are answered from memory by a small fetch/img/XHR shim.
 */

interface Recorded { url: string; type: string; resource: string; body: Buffer }

const MODULE_SPEC = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])([^'"\n]+)\2/g;

function parseImportMap(html: string): Record<string, string> {
  const m = html.match(/<script[^>]*type=["']importmap["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return {};
  try { return JSON.parse(m[1]!).imports ?? {}; } catch { return {}; }
}

function resolver(docUrl: string, imports: Record<string, string>) {
  const keys = Object.keys(imports).sort((a, b) => b.length - a.length);
  return (spec: string, base: string): string | null => {
    if (/^(data|blob):/.test(spec)) return null;
    if (/^(\.{0,2}\/|https?:)/.test(spec)) { try { return new URL(spec, base).href; } catch { return null; } }
    for (const k of keys) {
      if (spec === k) return new URL(imports[k]!, docUrl).href;
      if (k.endsWith('/') && spec.startsWith(k)) return new URL(imports[k]! + spec.slice(k.length), docUrl).href;
    }
    return null;
  };
}

const dataUrl = (type: string, body: Buffer) => `data:${type || 'application/octet-stream'};base64,${body.toString('base64')}`;
const jsonForScript = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c');

/** Builds a Vite project into a temporary folder and returns its index.html (relative paths, so it also runs from a file). */
export function buildVite(dir: string): { index: string; root: string; note: string } {
  const pkgFile = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgFile)) throw new Error(`${dir} is a folder without package.json; give an HTML file, or a Vite project folder.`);
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  if (!deps.vite) throw new Error('This project does not use Vite. Build it yourself and give the built index.html.');
  const bin = path.join(dir, 'node_modules', '.bin', process.platform === 'win32' ? 'vite.cmd' : 'vite');
  if (!fs.existsSync(bin)) throw new Error('Vite is not installed in this project: run npm install in it first.');
  const out = path.join(os.tmpdir(), 'threepilot-mcp', 'build', `${path.basename(dir)}-${Date.now()}`);
  const r = spawnSync(bin, ['build', '--outDir', out, '--emptyOutDir', '--base', './', '--logLevel', 'error'], { cwd: dir, encoding: 'utf8', timeout: 300000, shell: process.platform === 'win32' });
  if (r.status !== 0 || !fs.existsSync(path.join(out, 'index.html'))) throw new Error(`vite build failed: ${(r.stderr || r.stdout || '').trim().split('\n').slice(-4).join(' ') || 'no output'}`);
  return { index: path.join(out, 'index.html'), root: out, note: `built with vite (${deps.vite}) into a temporary folder` };
}

export interface SingleFile {
  html: string; bytes: number; modules: number; assets: number; skipped: string[]; seconds: number;
  /** JavaScript size in the file, and before bundling (all modules as they were loaded). */
  js: { bytes: number; before: number; bundled: boolean; note?: string };
}

export async function singleFile(opts: OpenOptions & { seconds?: number }): Promise<SingleFile> {
  const recorded = new Map<string, Promise<Recorded | null>>();
  let docUrl = '';
  const s = await openPage({
    ...opts,
    onPage: page => {
      page.on('response', (r: Response) => {
        const url = r.url();
        if (!/^https?:/.test(url) || recorded.has(url) || r.status() >= 300) return;
        const req = r.request();
        if (req.frame() === page.mainFrame() && req.resourceType() === 'document' && !docUrl) docUrl = url;
        recorded.set(url, r.body().then(body => ({ url, type: (r.headers()['content-type'] ?? '').split(';')[0]!.trim(), resource: req.resourceType(), body })).catch(() => null));
      });
    },
  });
  try {
    // run a while so files loaded later (models after a click-free start, decoders) are recorded too
    const seconds = Math.max(0.5, opts.seconds ?? 2);
    await stepFrames(s, Math.round(seconds * 60));
    await waitForQuiet(s.page, s.inflight);
    const files = (await Promise.all(recorded.values())).filter((x): x is Recorded => !!x);
    const doc = files.find(f => f.url === docUrl);
    if (!doc) throw new Error('The page did not load, so there is nothing to put in one file.');
    let html = doc.body.toString('utf8');
    const resolve = resolver(docUrl, parseImportMap(html));
    const isJs = (f: Recorded) => f.resource === 'script' || /javascript|ecmascript/.test(f.type) || /\.m?js(\?|$)/.test(f.url);
    const scripts = files.filter(f => f !== doc && f.resource === 'script');
    const skipped: string[] = [];

    // imports become absolute URLs (keys of the import map); import.meta.url keeps the module's first address,
    // because a data: URL cannot be a base for new URL('../libs/x', import.meta.url)
    const rewrite = (code: string, base: string) => code
      .replace(MODULE_SPEC, (all, pre: string, q: string, spec: string) => {
        const abs = resolve(spec, base);
        return abs ? `${pre}${q}${abs}${q}` : all;
      })
      .replace(/\bimport\.meta\.url\b/g, JSON.stringify(base));
    const code = new Map<string, string>();
    for (const f of scripts) code.set(f.url, rewrite(f.body.toString('utf8'), f.url));
    const imports: Record<string, string> = {};
    for (const [u, c] of code) imports[u] = dataUrl('text/javascript', Buffer.from(c));
    const assets: Record<string, string> = {};
    for (const f of files) {
      if (f === doc || f.resource === 'script') continue;
      if (f.resource === 'stylesheet') continue;
      assets[f.url] = dataUrl(isJs(f) ? 'text/javascript' : f.type, f.body);
    }

    // the page itself: inline module scripts rewritten, external scripts and styles inlined
    html = html.replace(/<script[^>]*type=["']importmap["'][^>]*>[\s\S]*?<\/script>/gi, '');
    html = html.replace(/<script([^>]*)\bsrc=["']([^"']+)["']([^>]*)><\/script>/gi, (all, a: string, src: string, b: string) => {
      const abs = resolve(src, docUrl) ?? new URL(src, docUrl).href;
      const isModule = /type=["']module["']/i.test(a + b);
      if (isModule) return imports[abs] ? `<script type="module">import ${JSON.stringify(abs)};</script>` : (skipped.push(src), all);
      const f = scripts.find(x => x.url === abs);
      return f ? `<script>${f.body.toString('utf8').replace(/<\/script/gi, '<\\/script')}</script>` : (skipped.push(src), all);
    });
    html = html.replace(/<script([^>]*type=["']module["'][^>]*)>([\s\S]*?)<\/script>/gi, (all, attrs: string, src: string) => /\bsrc=/.test(attrs) ? all : `<script${attrs}>${rewrite(src, docUrl)}</script>`);

    // bundle every module script of the page into one minified module (they share one copy of three.js)
    const before = [...code.values()].reduce((t, c) => t + Buffer.byteLength(c), 0);
    let js: SingleFile['js'] = { bytes: before, before, bundled: false };
    const entries: string[] = [];
    html.replace(/<script[^>]*type=["']module["'][^>]*>([\s\S]*?)<\/script>/gi, (all, src: string) => { entries.push(src); return all; });
    if (entries.length) {
      const b = await bundleModules(entries, code);
      if (b.code !== null) {
        let first = true;
        html = html.replace(/<script[^>]*type=["']module["'][^>]*>[\s\S]*?<\/script>/gi, () => {
          if (!first) return '';
          first = false;
          return `<script type="module">${b.code!.replace(/<\/script/gi, '<\\/script')}</script>`;
        });
        js = { bytes: Buffer.byteLength(b.code), before, bundled: true, note: b.computed ? `${b.computed} uses import() with a computed path; the file it loads at run time is not inside. Use a fixed path, import('./file.js'), or a normal import` : undefined };
      } else js.note = b.reason;
    }
    html = html.replace(/<link([^>]*rel=["']stylesheet["'][^>]*)>/gi, (all, attrs: string) => {
      const href = attrs.match(/href=["']([^"']+)["']/i)?.[1];
      const f = href ? files.find(x => x.url === new URL(href, docUrl).href) : undefined;
      return f ? `<style>${f.body.toString('utf8')}</style>` : all;
    });

    const base = docUrl.replace(/[^/]*$/, '');
    const shim = `<script>(() => {
  const BASE = ${jsonForScript(base)}, FILES = ${jsonForScript(assets)};
  const here = location.href.replace(/[#?].*$/, '').replace(/[^/]*$/, '');
  const find = u => {
    if (typeof u !== 'string' || /^(data|blob):/.test(u)) return null;
    try {
      let a = new URL(u, here).href;
      if (a.startsWith(here)) a = BASE + a.slice(here.length);
      return FILES[a] || FILES[new URL(u, BASE).href] || null;
    } catch { return null; }
  };
  const f = window.fetch;
  window.fetch = function (input, init) { const d = find(typeof input === 'string' ? input : input && input.url); return f.call(this, d || input, init); };
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, u, ...rest) { return open.call(this, m, find(String(u)) || u, ...rest); };
  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  Object.defineProperty(HTMLImageElement.prototype, 'src', { get() { return src.get.call(this); }, set(v) { src.set.call(this, find(String(v)) || v); } });
})();</script>
${js.bundled ? '' : `<script type="importmap">${jsonForScript({ imports })}</script>`}`;
    html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, h => `${h}\n${shim}`) : shim + html;
    return { html, bytes: Buffer.byteLength(html), modules: Object.keys(imports).length, assets: Object.keys(assets).length, skipped, seconds, js };
  } finally {
    await s.close();
  }
}

/**
 * Bundles the page's module scripts (in page order) and the modules they import, all from the recorded
 * responses, into one minified ES module. Returns null code, with the reason, when something cannot be
 * bundled (a module that was not loaded while recording, import() with a computed path): the caller then
 * keeps every module as it was, in an import map.
 */
async function bundleModules(entries: string[], code: Map<string, string>): Promise<{ code: string | null; reason?: string; computed?: string }> {
  const { build } = await import('esbuild');
  const missing: string[] = [];
  try {
    const r = await build({
      stdin: { contents: entries.map((_, i) => `import "page-module:${i}";`).join('\n'), loader: 'js', resolveDir: '/' },
      bundle: true, minify: true, format: 'esm', target: 'es2020', charset: 'utf8', write: false, logLevel: 'silent',
      supported: { 'top-level-await': true },
      plugins: [{
        name: 'recorded',
        setup(b) {
          b.onResolve({ filter: /^page-module:/ }, a => ({ path: a.path, namespace: 'page' }));
          b.onResolve({ filter: /.*/ }, a => {
            let url: string;
            try { url = new URL(a.path, a.namespace === 'rec' ? a.importer : undefined).href; } catch { missing.push(a.path); return { path: a.path, external: true }; }
            if (!code.has(url)) { missing.push(url); return { path: url, external: true }; }
            return { path: url, namespace: 'rec' };
          });
          b.onLoad({ filter: /.*/, namespace: 'page' }, a => ({ contents: entries[Number(a.path.slice('page-module:'.length))]!, loader: 'js' }));
          b.onLoad({ filter: /.*/, namespace: 'rec' }, a => ({ contents: code.get(a.path)!, loader: 'js' }));
        },
      }],
    });
    const dynamic = r.warnings.find(w => /will not be bundled|cannot be bundled/i.test(w.text));
    if (missing.length) return { code: null, reason: `not bundled: ${missing[0]} was not loaded while recording` };
    if (dynamic) return { code: null, reason: `not bundled: ${dynamic.text}` };
    // import(someVariable) loads its file at run time, by address: neither a bundle nor an import map can hold it
    const COMPUTED = /\bimport\s*\(\s*(?!(['"`])[^'"`$]*\1\s*[,)])/;
    const computed = entries.some(e => COMPUTED.test(e)) ? 'the page' : [...code.keys()].find(u => COMPUTED.test(code.get(u)!));
    return { code: r.outputFiles[0]!.text, computed: computed ? computed.replace(/^https?:\/\/[^/]+\//, '') : undefined };
  } catch (e) {
    return { code: null, reason: `not bundled: ${String((e as Error).message).split('\n')[0]}` };
  }
}

/** Opens a single file alone in an empty folder and lists every request that still goes out (should be none). */
export async function checkSingleFile(html: string): Promise<{ requests: string[]; errors: string[] }> {
  const dir = path.join(os.tmpdir(), 'threepilot-mcp', 'verify', String(Date.now()));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'index.html');
  fs.writeFileSync(file, html);
  const requests: string[] = [];
  const s = await openPage({
    target: file, root: dir,
    onPage: page => page.on('request', r => { const u = r.url(); if (/^https?:/.test(u) && !u.endsWith('/index.html') && !u.endsWith('/favicon.ico')) requests.push(u); }),
  });
  try {
    await stepFrames(s, 60);
    await waitForQuiet(s.page, s.inflight);
    return { requests, errors: s.log.errors.map(e => e.text.split('\n')[0]!) };
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
