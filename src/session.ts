import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright-core';
import { getBrowser } from './browser.js';
import { pageRuntime } from './runtime.js';
import { isInside, threeRoot, threeVersion, urlPath } from './paths.js';
import { createLocator } from './sourcemap.js';

export type Device = 'desktop' | 'phone' | 'tablet';

export interface OpenOptions {
  /** HTML file path or http(s) URL (for example a running dev server). */
  target: string;
  width?: number;
  height?: number;
  device?: Device;
  /** Device pixel ratio; 2 gives a 2x sharper screenshot. */
  scale?: number;
  /** Let the page reach the internet. Off by default: three.js from a CDN is served locally. */
  allowNetwork?: boolean;
  /** Folder served as the site root for a file target. Defaults to the working folder when the file is inside it. */
  root?: string;
  seed?: number;
  /** Give WebGL canvases an alpha channel and let the page background through (transparent exports). */
  transparent?: boolean;
  /** Called with the page before it loads, to listen to its requests (single-file export, checks). */
  onPage?: (page: Page) => void;
}

export interface PageLog {
  errors: { kind: 'exception' | 'console'; text: string; count: number; /** The user's file:line:col, from the stack and source maps. */ at?: string }[];
  /** Locations still being looked up; await settleLog before reporting. */
  locating: Promise<unknown>[];
  warnings: string[];
  failedRequests: { url: string; reason: string }[];
  blocked: string[];
  notes: string[];
  /** Main-frame navigations after the first load (a dev server reload, for example). */
  reloads: number;
}

export interface Session {
  key: string;
  target: string;
  /** The options the page was opened with, to open it again for a repeatable run. */
  opts: OpenOptions;
  page: Page;
  context: BrowserContext;
  log: PageLog;
  browser: { name: string; version: string };
  device: Device;
  /** Folder for deliverables (export). Screenshots of checks go to tempDir instead. */
  outDir: string;
  /** Scratch folder outside the project, so a dev server never sees our files. */
  tempDir: string;
  name: string;
  /** Wall-clock milliseconds per virtual frame, measured while stepping. */
  msPerFrame: number | null;
  inflight: Set<string>;
  lastShot: Buffer | null;
  lastUsed: number;
  close(): Promise<void>;
}

const DEVICES: Record<Device, { width: number; height: number; scale: number; mobile: boolean }> = {
  desktop: { width: 1280, height: 720, scale: 1, mobile: false },
  phone: { width: 390, height: 844, scale: 3, mobile: true },
  tablet: { width: 820, height: 1180, scale: 2, mobile: true },
};

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.cjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.ktx2': 'image/ktx2', '.hdr': 'application/octet-stream', '.exr': 'application/octet-stream',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
};

/** One static server per root folder, bound to 127.0.0.1 only, serving nothing outside the root. */
const servers = new Map<string, Promise<string>>();
function serve(root: string): Promise<string> {
  let s = servers.get(root);
  if (!s) {
    s = new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        let file: string;
        try {
          file = path.join(root, decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname));
        } catch {
          res.writeHead(400).end();
          return;
        }
        if (!isInside(root, file)) { res.writeHead(403).end(); return; }
        if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
        if (!fs.existsSync(file)) { res.writeHead(404).end(); return; }
        res.writeHead(200, { 'content-type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-store' });
        fs.createReadStream(file).pipe(res);
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') resolve(`http://127.0.0.1:${addr.port}`);
      });
      server.unref();
    });
    servers.set(root, s);
  }
  return s;
}

const CDN_THREE = /^https?:\/\/(?:unpkg\.com|cdn\.jsdelivr\.net\/npm|esm\.sh|cdn\.skypack\.dev|ga\.jspm\.io\/npm:)\/?three(?:@([^/]+))?\/(.+)$/;
const isLocalHost = (u: URL) => u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';

function pushError(log: PageLog, kind: 'exception' | 'console', text: string, locate?: () => Promise<string | null>) {
  const same = log.errors.find(e => e.kind === kind && e.text === text);
  if (same) same.count++;
  else if (log.errors.length < 50) {
    const entry: PageLog['errors'][number] = { kind, text, count: 1 };
    log.errors.push(entry);
    if (locate) log.locating.push(locate().then(at => { if (at) entry.at = at; }, () => {}));
  }
}

/** Waits (up to 3 s) for error locations to be mapped to the user's files. */
export async function settleLog(log: PageLog): Promise<void> {
  const all = log.locating.splice(0);
  if (all.length) await Promise.race([Promise.all(all), new Promise(r => setTimeout(r, 3000))]);
}

/** Opens a fresh page. Prefer getSession / openSession, which keep pages between calls. */
export async function openPage(opts: OpenOptions): Promise<Session> {
  const isUrl = /^https?:\/\//i.test(opts.target);
  let pageUrl: string;
  let outBase: string;
  let name: string;
  let localOrigin: string | null = null;
  let localRoot: string | undefined;

  if (isUrl) {
    pageUrl = opts.target;
    outBase = process.cwd();
    name = new URL(opts.target).hostname.replace(/[^a-z0-9.-]/gi, '_') || 'page';
  } else {
    const file = path.resolve(opts.target);
    if (!fs.existsSync(file)) throw new Error(`File not found: ${opts.target}`);
    if (fs.statSync(file).isDirectory()) throw new Error(`${opts.target} is a folder; give the HTML file inside it.`);
    const cwd = process.cwd();
    const root = path.resolve(opts.root ?? (isInside(cwd, file) ? cwd : path.dirname(file)));
    if (!isInside(root, file)) throw new Error(`The file is outside root: ${root}`);
    localOrigin = await serve(root);
    localRoot = root;
    pageUrl = `${localOrigin}/${urlPath(root, file)}`;
    outBase = root;
    name = path.basename(file).replace(/\.[^.]+$/, '');
  }

  const device: Device = opts.device ?? 'desktop';
  const preset = DEVICES[device];
  const width = Math.max(16, Math.round(opts.width ?? preset.width));
  const height = Math.max(16, Math.round(opts.height ?? preset.height));
  const handle = await getBrowser();
  const context = await handle.browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: opts.scale ?? preset.scale,
    isMobile: preset.mobile,
    hasTouch: preset.mobile,
  });
  const page = await context.newPage();
  const log: PageLog = { errors: [], warnings: [], failedRequests: [], blocked: [], notes: [], reloads: 0, locating: [] };
  const locator = createLocator({ origin: localOrigin, root: localRoot });
  const inflight = new Set<string>();

  page.on('pageerror', e => pushError(log, 'exception', String(e.message ?? e).split('\n')[0]!.slice(0, 500), () => locator.stack(e.stack)));
  page.on('console', m => {
    const text = m.text();
    if (m.type() === 'error') {
      if (/^Failed to load resource/.test(text)) return; // reported once, with its URL, as a failed request
      pushError(log, 'console', text.slice(0, 1500), () => locator.location(m.location()));
    } else if (m.type() === 'warning' && log.warnings.length < 50) {
      log.warnings.push(text.slice(0, 300));
    }
  });
  page.on('request', r => inflight.add(r.url()));
  page.on('requestfinished', r => inflight.delete(r.url()));
  page.on('requestfailed', r => {
    inflight.delete(r.url());
    const reason = r.failure()?.errorText ?? 'failed';
    if (reason.includes('ERR_BLOCKED_BY_CLIENT')) return; // our own offline block, listed in log.blocked
    log.failedRequests.push({ url: r.url(), reason });
  });
  page.on('response', r => {
    if (r.status() >= 400 && !r.url().endsWith('/favicon.ico') && !log.failedRequests.some(f => f.url === r.url())) log.failedRequests.push({ url: r.url(), reason: `HTTP ${r.status()}` });
  });

  const bundled = threeVersion();
  const tRoot = threeRoot();
  const mismatched = new Set<string>();
  await context.route(/^https?:\/\//, async route => {
    const url = route.request().url();
    const u = new URL(url);
    if (localOrigin && url.startsWith(localOrigin)) return route.continue();
    if (isUrl && (isLocalHost(u) || url.startsWith(new URL(pageUrl).origin))) return route.continue();
    if (u.pathname === '/favicon.ico') return route.fulfill({ status: 204 });
    const m = url.match(CDN_THREE);
    if (m) {
      const wanted = m[1];
      const sameVersion = !wanted || wanted === bundled || wanted === `^${bundled}` || wanted === 'latest';
      if (sameVersion || !opts.allowNetwork) {
        const local = path.join(tRoot, m[2]!.split('?')[0]!);
        if (isInside(tRoot, local) && fs.existsSync(local) && fs.statSync(local).isFile()) {
          if (!sameVersion && wanted) mismatched.add(wanted);
          return route.fulfill({ path: local, contentType: 'text/javascript' });
        }
        if (sameVersion) {
          // the bundled copy is that exact version: the file does not exist there, online either
          const file = m[2]!.split('?')[0]!;
          const fix = /\.min\.js$/.test(file) && fs.existsSync(path.join(tRoot, file.replace(/\.min\.js$/, '.js'))) ? ` Use ${file.replace(/\.min\.js$/, '.js')} (this version publishes no .min.js builds).` : '';
          log.failedRequests.push({ url, reason: `three ${bundled} has no file ${file}, so it fails online too.${fix}` });
          return route.fulfill({ status: 404, contentType: 'text/plain', body: 'not in this three.js version' });
        }
      }
    }
    if (opts.allowNetwork) return route.continue();
    log.blocked.push(url);
    return route.abort('blockedbyclient');
  });

  await page.addInitScript({ content: `(${pageRuntime.toString()})(${(opts.seed ?? 1) >>> 0});` });
  if (opts.transparent) {
    await page.addInitScript({ content: `(() => {
      const get = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, attrs) {
        if (/webgl/.test(String(type))) attrs = Object.assign({}, attrs, { alpha: true });
        return get.call(this, type, attrs);
      };
      addEventListener('DOMContentLoaded', () => {
        const st = document.createElement('style');
        st.textContent = 'html, body { background: transparent !important; }';
        document.head.appendChild(st);
      });
    })();` });
  }
  opts.onPage?.(page);
  let loaded = false;
  page.on('framenavigated', f => {
    if (f === page.mainFrame() && loaded) log.reloads++;
  });
  try {
    await page.goto(pageUrl, { waitUntil: 'load', timeout: 30000 });
  } catch (e) {
    pushError(log, 'exception', `Page did not load in 30 s: ${(e as Error).message.split('\n')[0]}`);
  }
  loaded = true;
  await waitForQuiet(page, inflight);
  for (const v of mismatched) log.notes.push(`The page asks for three@${v}; served the bundled three ${bundled} (offline). Pass allowNetwork: true to load ${v}.`);

  const tempDir = path.join(os.tmpdir(), 'threepilot-mcp', name);
  const session: Session = {
    key: '', target: opts.target, opts, page, context, log,
    browser: { name: handle.name, version: handle.version },
    device,
    outDir: path.join(outBase, 'threepilot-out'),
    tempDir,
    name,
    msPerFrame: null,
    inflight,
    lastShot: null,
    lastUsed: Date.now(),
    close: () => context.close().catch(() => {}),
  };
  return session;
}

/**
 * Waits until the page has scheduled a frame (or drawn a canvas) and no file is still loading
 * for 300 ms, up to 15 s. Models and textures load in real time, outside the virtual clock.
 */
export async function waitForQuiet(page: Page, inflight: Set<string>, timeoutMs = 15000): Promise<void> {
  await page.waitForFunction(() => (window as any).__tp.pending() > 0 || document.querySelector('canvas'), null, { timeout: Math.min(5000, timeoutMs) }).catch(() => {});
  const end = Date.now() + timeoutMs;
  let quietSince = Date.now();
  while (Date.now() < end) {
    if (inflight.size > 0) quietSince = Date.now();
    else if (Date.now() - quietSince >= 300) return;
    await page.waitForTimeout(50);
  }
}

/** Seconds of virtual time the page has run. */
export async function pageTime(s: Session): Promise<number> {
  return (await s.page.evaluate(() => (window as any).__tp.time())) / 1000;
}

const CHUNK_BUDGET_MS = 1500;
const FRAME_TIMEOUT_MS = 60000;

/**
 * Steps the virtual clock in chunks, so a slow machine never blocks one long call and an endless
 * loop inside a frame is reported instead of hanging. Returns draw calls of the last frame.
 */
export async function stepFrames(s: Session, frames: number, fps = 60): Promise<number> {
  let left = Math.max(0, Math.round(frames));
  let draws = 0;
  let chunk = 4;
  while (left > 0) {
    const n = Math.min(left, chunk);
    const t0 = Date.now();
    const result = await Promise.race([
      // while interact records a video, each frame is also added to it (window.__tprec)
      s.page.evaluate(([f, dt]) => { const w = window as any; return w.__tprec ? w.__tprec.step(f, dt) : w.__tp.step(f, dt); }, [n, 1000 / fps] as const),
      new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), FRAME_TIMEOUT_MS).unref()),
    ]);
    if (result === 'timeout') {
      await dropSession(s);
      throw new Error(`The page did not finish ${n} frame(s) in ${FRAME_TIMEOUT_MS / 1000} s: an endless loop in a frame callback, or a very slow machine. The page was closed; call open again after fixing it.`);
    }
    draws = result as number;
    const ms = (Date.now() - t0) / n;
    s.msPerFrame = s.msPerFrame === null ? ms : s.msPerFrame * 0.7 + ms * 0.3;
    left -= n;
    chunk = Math.max(1, Math.min(120, Math.floor(CHUNK_BUDGET_MS / Math.max(ms, 1))));
  }
  return draws;
}

/** Steps to an absolute time; never goes back (a page cannot be rewound). */
export async function stepTo(s: Session, seconds: number, fps = 60): Promise<{ draws: number; wentBack: boolean }> {
  const now = await pageTime(s);
  if (seconds < now - 1e-6) return { draws: 0, wentBack: true };
  const frames = Math.max(seconds > now ? 1 : 0, Math.round((seconds - now) * fps));
  return { draws: frames ? await stepFrames(s, frames, fps) : 0, wentBack: false };
}

export function slowNote(s: Session): string | null {
  if (s.msPerFrame !== null && s.msPerFrame > 60) {
    return `This machine renders slowly here (~${Math.round(s.msPerFrame)} ms per frame, likely software rendering). Results are still correct, calls just take longer.`;
  }
  return null;
}

// ---- Sessions kept between calls ----

const sessions = new Map<string, Session>();
let lastKey: string | null = null;
const IDLE_MS = 15 * 60 * 1000;

function keyOf(target: string): string {
  return /^https?:\/\//i.test(target) ? target : path.resolve(target);
}

setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) if (now - s.lastUsed > IDLE_MS) void dropSession(s);
}, 60000).unref();

export async function dropSession(s: Session): Promise<void> {
  if (sessions.get(s.key) === s) sessions.delete(s.key);
  if (lastKey === s.key && !sessions.has(s.key)) lastKey = null;
  await s.close();
}

/** Loads (or reloads) a page and keeps it open for look, interact, eval and perf. */
export async function openSession(opts: OpenOptions): Promise<Session> {
  const key = keyOf(opts.target);
  const old = sessions.get(key);
  if (old) await dropSession(old);
  const s = await openPage(opts);
  s.key = key;
  sessions.set(key, s);
  lastKey = key;
  return s;
}

/** The open page for target (or the last opened page). Opens it if it is not open yet. */
export async function getSession(target?: string): Promise<Session> {
  const key = target ? keyOf(target) : lastKey;
  if (!key) throw new Error('No page is open. Call open first, or pass target.');
  const s = sessions.get(key);
  if (s && !s.page.isClosed()) {
    s.lastUsed = Date.now();
    lastKey = key;
    return s;
  }
  if (!target) throw new Error('The last page was closed. Call open again.');
  return openSession({ target });
}

export async function closeAllSessions(): Promise<void> {
  await Promise.all([...sessions.values()].map(s => s.close()));
  sessions.clear();
  lastKey = null;
}

/** New errors and failed requests since a mark, for reporting what one action caused. */
export function logMark(s: Session) {
  return { errors: s.log.errors.map(e => ({ ...e })), failed: s.log.failedRequests.length, reloads: s.log.reloads };
}
export async function logSince(s: Session, mark: ReturnType<typeof logMark>): Promise<string[]> {
  await settleLog(s.log);
  const out: string[] = [];
  for (const e of s.log.errors) {
    const before = mark.errors.find(m => m.kind === e.kind && m.text === e.text)?.count ?? 0;
    if (e.count > before) out.push(`${e.kind === 'exception' ? 'error' : 'console error'}${e.count - before > 1 ? ` (x${e.count - before})` : ''}: ${e.text.split('\n')[0]!.slice(0, 300)}${e.at ? ` (at ${e.at})` : ''}`);
  }
  for (const r of s.log.failedRequests.slice(mark.failed)) out.push(`failed to load ${r.url} (${r.reason})`);
  if (s.log.reloads > mark.reloads) out.push('The page reloaded during this call (a dev server reload?). Its state was reset.');
  return out;
}
