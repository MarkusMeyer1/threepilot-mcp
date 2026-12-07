import { ensureServer } from './devserver.js';
import fs from 'node:fs';
import path from 'node:path';
import { openSession, dropSession, settleLog, stepTo, slowNote, type OpenOptions, type PageLog, type Device, type Session } from './session.js';

export interface SceneSummary {
  revision: string | null;
  renderer: string | null;
  renderers: number;
  scenes: number;
  drawCalls: number | null;
  triangles: number | null;
  geometries: number | null;
  textures: number | null;
  objects: number;
  meshes: number;
  visibleMeshes: number;
  litMeshes: number;
  lights: number;
  environment: boolean;
  counts: Record<string, number>;
}

export interface Pixels {
  dominantShare: number;
  colours: number;
  brightness: number;
  contrast: number;
  hash: number;
}

export interface Shot {
  at: number;
  png: Buffer;
  file: string | null;
  drawsLastFrame: number;
  pixels: Pixels;
}

export interface OpenResult {
  target: string;
  verdict: 'OK' | 'FAIL';
  issues: string[];
  hints: string[];
  animated: boolean;
  loop: boolean;
  scene: SceneSummary;
  canvas: { width: number; height: number; count: number } | null;
  webglContexts: number;
  shots: Shot[];
  log: PageLog;
  browser: { name: string; version: string };
  viewport: { width: number; height: number };
  device: Device;
  stillLoading: string[];
  ms: number;
}

export interface RunOpenOptions extends OpenOptions {
  /** Command that starts the dev server (npm run dev), run when target does not answer yet. */
  start?: string;
  /** Seconds of (virtual) time at which to take screenshots. */
  at?: number[];
  /** Write the screenshots to a temp folder (outside the project) and list their paths. */
  save?: boolean;
}

const FPS = 60;

export async function runOpen(opts: RunOpenOptions): Promise<OpenResult> {
  const t0 = Date.now();
  const at = [...(opts.at?.length ? opts.at : [0.5, 2])].filter(n => Number.isFinite(n) && n >= 0).sort((a, b) => a - b).slice(0, 6);
  if (!at.length) at.push(0.5, 2);
  let started: string | null = null;
  if (opts.start) {
    if (!/^https?:\/\//i.test(opts.target)) throw new Error('start needs the dev server address as target, e.g. target "http://localhost:5173" with start "npm run dev".');
    started = await ensureServer(opts.start, opts.target);
  }
  const opened = await openSession(opts);
  try {
    return await checkOpened(opts, opened, started, at, t0);
  } catch (e) {
    // a page that did not finish drawing keeps the browser busy: close it so the next calls are not slowed down
    if (/Timeout \d+ms exceeded/.test(String((e as Error)?.message))) await dropSession(opened);
    throw e;
  }
}

async function checkOpened(opts: RunOpenOptions, opened: Session, started: string | null, at: number[], t0: number): Promise<OpenResult> {
  const { page, log } = opened;
  if (started) log.notes.unshift(started);
  {
    const shots: Shot[] = [];
    for (const t of at) {
      const { draws: drawsLastFrame } = await stepTo(opened, t, FPS);
      const png = await page.screenshot({ type: 'png' });
      const pixels: Pixels = await page.evaluate(b64 => (window as any).__tp.analyze(b64), png.toString('base64'));
      let file: string | null = null;
      if (opts.save) {
        fs.mkdirSync(opened.tempDir, { recursive: true });
        file = path.join(opened.tempDir, `${opened.name}-${t}s.png`);
        fs.writeFileSync(file, png);
      }
      shots.push({ at: t, png, file, drawsLastFrame, pixels });
      opened.lastShot = png;
    }
    const scene: SceneSummary = await page.evaluate(() => (window as any).__tp.summary());
    const canvas = await page.evaluate(() => (window as any).__tp.canvas());
    const runtime = await page.evaluate(() => ({ ...(window as any).__tp.stats, pending: (window as any).__tp.pending() }));
    const layoutWidth: number = await page.evaluate(() => innerWidth);
    await page.waitForTimeout(50); // errors thrown from frame callbacks arrive asynchronously

    const last = shots[shots.length - 1]!;
    const animated = new Set(shots.map(s => s.pixels.hash)).size > 1;
    const loop = runtime.pending > 0;
    const issues: string[] = [];
    const hints: string[] = [];

    const framesRun = Math.round(at[at.length - 1]! * FPS);
    await settleLog(log);
    for (const e of log.errors) {
      const times = e.count > 1 ? (e.count >= framesRun * 0.5 && framesRun >= 10 ? ` (x${e.count}, thrown on every frame)` : ` (x${e.count})`) : '';
      issues.push(`${e.kind === 'exception' ? 'error' : 'console error'}${times}: ${firstLine(e.text)}${e.at ? ` (at ${e.at})` : ''}`);
    }
    const stillLoading = [...opened.inflight].map(shortUrl);
    for (const r of log.failedRequests) issues.push(`failed to load ${shortUrl(r.url)} (${r.reason})`);
    const blank = last.pixels.dominantShare > 0.995 || last.pixels.contrast < 1;
    if (!canvas) issues.push('no <canvas> on the page');
    else if (runtime.contexts === 0 && !log.errors.some(e => e.kind === 'exception')) issues.push('no WebGL/WebGPU context was created'); // after an exception, the error is the cause
    else if (blank && stillLoading.length) issues.push(`blank frame while ${stillLoading.length} file(s) are still loading after 15 s (e.g. ${stillLoading[0]}). Large files or a stalled request: the page may just need more time.`);
    else if (blank) issues.push(`blank frame: ${(last.pixels.dominantShare * 100).toFixed(1)}% of the picture is one colour`);
    if (runtime.contextLost) issues.push('the WebGL context was lost');

    const shaderError = log.errors.find(e => /Shader Error|not compiled|WGSL|ShaderModule/i.test(e.text));
    if (shaderError) {
      const m = shaderError.text.match(/ERROR: \d+:\d+: [^\n]*/);
      hints.push(`Shader does not compile${m ? `: ${m[0].trim()}` : ''}. Line numbers include the prefix three.js adds to your shader.`);
    }
    if (blank && !log.errors.length) {
      if (scene.renderers === 0 && runtime.contexts === 0) hints.push('No three.js renderer was created. Check that the script runs (type="module", import paths).');
      else if (scene.meshes === 0 && scene.scenes > 0) hints.push('The scene has no meshes. Did you call scene.add(mesh)?');
      else if (scene.litMeshes > 0 && scene.lights === 0 && !scene.environment) hints.push(`${scene.litMeshes} mesh(es) use a lit material (e.g. MeshStandardMaterial) but the scene has no lights and no environment map. Add lights or set scene.environment.`);
      else if (scene.meshes > 0 && scene.visibleMeshes === 0) hints.push('Every mesh is hidden (visible = false on it or a parent).');
      else if (last.drawsLastFrame > 0 || (scene.drawCalls ?? 0) > 0) hints.push('Objects are drawn but nothing shows: check the camera position and direction, object scale, and material colour against the background.');
      else if (!loop && runtime.draws === 0) hints.push('Nothing was drawn. Is renderer.render(scene, camera) called?');
    }
    if (scene.renderer === 'WebGPURenderer (WebGL 2 fallback)') hints.push(`${opened.browser.name} has no WebGPU here, so WebGPURenderer drew with WebGL 2: the page works for visitors without WebGPU, but WebGPU itself was not checked.${/headless shell/i.test(opened.browser.name) ? ' Install Google Chrome (or Edge) to check WebGPU.' : ''}`);
    if (!blank && !animated && !loop && !log.errors.length) hints.push('The page draws one frame and has no animation loop (renderer.setAnimationLoop or requestAnimationFrame). Fine for a still image.');
    if (!blank && stillLoading.length) hints.push(`${stillLoading.length} file(s) were still loading when the picture was taken (e.g. ${stillLoading[0]}).`);
    if (opened.device !== 'desktop' && layoutWidth > (page.viewportSize()?.width ?? 0) + 1) {
      hints.push(`The page has no <meta name="viewport" content="width=device-width, initial-scale=1">, so a ${opened.device} shows it as a ${layoutWidth} px wide desktop page, zoomed out: text and controls look tiny. Add that tag to <head>.`);
    }
    if (log.reloads) hints.push(`The page reloaded ${log.reloads} time(s) after it opened (a dev server reload?). The picture shows the page after the reload.`);
    const slow = slowNote(opened);
    if (slow) hints.push(slow);
    if (log.blocked.length) hints.push(`${log.blocked.length} request(s) to the internet were blocked (offline by default), e.g. ${shortUrl(log.blocked[0]!)}. Pass allowNetwork: true to allow them.`);

    return {
      target: opts.target,
      verdict: issues.length ? 'FAIL' : 'OK',
      issues, hints, animated, loop, scene, canvas,
      webglContexts: runtime.contexts,
      shots, log,
      browser: opened.browser,
      viewport: page.viewportSize() ?? { width: 0, height: 0 },
      device: opened.device,
      stillLoading,
      ms: Date.now() - t0,
    };
  }
}

function firstLine(s: string): string {
  const shaderLine = s.match(/ERROR: \d+:\d+: [^\n]*/);
  if (shaderLine && /Shader Error/i.test(s)) return `${s.split('\n')[0]!.slice(0, 120)} — ${shaderLine[0].trim()}`;
  return s.split('\n')[0]!.slice(0, 300);
}

function shortUrl(u: string): string {
  try {
    const url = new URL(u);
    return url.hostname === '127.0.0.1' ? url.pathname.replace(/^\//, '') : `${url.host}${url.pathname}`;
  } catch {
    return u;
  }
}

/** Plain-text report: everything a model without vision needs. */
export function formatOpen(r: OpenResult, cwd = process.cwd()): string {
  const s = r.scene;
  const lines: string[] = [];
  lines.push(`${r.verdict}  ${r.target}`);
  lines.push(`browser: ${r.browser.name} ${r.browser.version} · ${r.device === 'desktop' ? '' : r.device + ' '}viewport ${r.viewport.width}x${r.viewport.height} · ${r.ms} ms`);
  if (s.renderers || s.scenes) {
    const parts = Object.entries(s.counts).map(([k, v]) => `${v} ${k}`).join(', ') || 'no objects';
    lines.push(`scene: three r${s.revision ?? '?'} · ${s.renderer ?? 'no renderer'} · ${parts} · ${s.drawCalls ?? '?'} draw call(s) · ${s.triangles ?? '?'} triangles`);
  } else {
    lines.push(`scene: no three.js scene detected (${r.webglContexts} WebGL context(s))`);
  }
  const last = r.shots[r.shots.length - 1]!;
  lines.push(`picture: ${r.animated ? 'animated' : r.loop ? 'running loop, no visible change' : 'still'} · ${(last.pixels.dominantShare * 100).toFixed(0)}% one colour · brightness ${last.pixels.brightness}/255 · contrast ${last.pixels.contrast}`);
  lines.push(r.issues.length ? 'issues:' : 'issues: none');
  for (const i of r.issues) lines.push(`- ${i}`);
  if (r.hints.length) { lines.push('hints:'); for (const h of r.hints) lines.push(`- ${h}`); }
  if (r.log.notes.length) { lines.push('notes:'); for (const n of r.log.notes) lines.push(`- ${n}`); }
  const warn = [...new Set(r.log.warnings)].slice(0, 5);
  if (warn.length) { lines.push('console warnings:'); for (const w of warn) lines.push(`- ${w}`); }
  const files = r.shots.filter(x => x.file).map(x => x.file!);
  if (files.length) lines.push(`screenshots: ${files.join(', ')}`);
  if (process.env['THREEPILOT_CLI'] !== '1') lines.push('The page stays open: use look, interact, eval or perf on it. To share it: export (png, mp4, gif; html = one file that works offline, to send to anyone; embed = code for a website; itch = game zip).');
  return lines.join('\n');
}
