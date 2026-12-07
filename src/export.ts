import fs from 'node:fs';
import path from 'node:path';
import { openPage, settleLog, stepFrames, type OpenOptions, type Session } from './session.js';
import { mediabunnyBundle, packageRoot, isInside } from './paths.js';
import { singleFile, checkSingleFile, buildVite } from './bundle.js';
import { zip } from './zip.js';

export type ExportFormat = 'png' | 'mp4' | 'webm' | 'gif' | 'frames' | 'sheet' | 'html' | 'embed' | 'itch';
export type Aspect = '16:9' | '9:16' | '1:1' | '4:5';
export type Resolution = '720p' | '1080p' | '1440p' | '4k';

export interface ExportOptions extends OpenOptions {
  format: ExportFormat;
  /** Output file (a folder for frames and embed). Defaults to threepilot-out/<name>.<ext>. */
  out?: string;
  /** png and embed poster: the moment in seconds; sheet: where it starts; html: how long to record files. */
  at?: number;
  /** Video, gif, frames, sheet: length in seconds. */
  seconds?: number;
  fps?: number;
  /** Transparent background (png, webm, frames, sheet). */
  transparent?: boolean;
  aspect?: Aspect;
  resolution?: Resolution;
  /** sheet: number of frames. */
  count?: number;
  /** html, embed, itch: page title. */
  title?: string;
}

export interface ExportResult {
  file: string;
  format: ExportFormat;
  bytes: number;
  width?: number;
  height?: number;
  details: string[];
  warnings: string[];
  files?: string[];
  /** Video exports: a strip of four moments of the recording, as PNG. */
  preview?: Buffer;
  browser?: { name: string; version: string };
  ms: number;
}

const even = (n: number) => Math.max(16, Math.floor(n / 2) * 2);
const SHORT: Record<Resolution, number> = { '720p': 720, '1080p': 1080, '1440p': 1440, '4k': 2160 };
const EXT: Record<ExportFormat, string> = { png: 'png', mp4: 'mp4', webm: 'webm', gif: 'gif', frames: '', sheet: 'png', html: 'html', embed: '', itch: 'zip' };
const kb = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Width and height from aspect + resolution (social and video sizes), unless given exactly. */
export function frameSize(o: { width?: number; height?: number; aspect?: Aspect; resolution?: Resolution }): { width?: number; height?: number } {
  if (o.width || o.height || (!o.aspect && !o.resolution)) return { width: o.width, height: o.height };
  const [a, b] = (o.aspect ?? '16:9').split(':').map(Number) as [number, number];
  const short = SHORT[o.resolution ?? '1080p'];
  return a >= b ? { width: even(short * a / b), height: short } : { width: short, height: even(short * b / a) };
}

/** Helpers put into the page for frame capture: main canvas, snapshots, loop check, transparency. */
const CAPTURE_HELPERS = `window.__tpx = {
  canvas() { return [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0] || null; },
  clearBackgrounds() {
    const tp = window.__tp;
    for (const s of tp.scenes()) s.background = null;
    for (const r of tp.renderers()) { try { r.setClearAlpha(0); } catch (e) {} }
  },
  snap(w, h) {
    const c = this.canvas(); if (!c) return null;
    const o = new OffscreenCanvas(w || c.width, h || c.height);
    const g = o.getContext('2d', { willReadFrequently: true });
    g.drawImage(c, 0, 0, o.width, o.height);
    return { canvas: o, data: g.getImageData(0, 0, o.width, o.height).data };
  },
  diff(a, b) {
    let t = 0;
    for (let i = 0; i < a.length; i += 4) t += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) + Math.abs(a[i + 3] - b[i + 3]);
    return t / (a.length * 255) * 100;
  },
  async b64(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  },
  // a strip of a few moments of a video, for agents to see what was recorded
  stripStart(times) {
    const c = this.canvas(), h = 240, w = Math.max(1, Math.round(c.width * h / c.height)), gap = 8;
    this._s = { o: new OffscreenCanvas(w * times.length + gap * (times.length - 1), h + 26), w, h, gap, times };
    const g = this._s.o.getContext('2d'); g.fillStyle = '#16161c'; g.fillRect(0, 0, this._s.o.width, this._s.o.height);
  },
  stripAdd(k) {
    const s = this._s, g = s.o.getContext('2d'), x = k * (s.w + s.gap);
    g.drawImage(this.canvas(), x, 0, s.w, s.h);
    g.fillStyle = '#d8d8e0'; g.font = '15px system-ui, sans-serif'; g.fillText(s.times[k], x + 4, s.h + 19);
  },
  async stripB64() { return this._s ? this.b64(await this._s.o.convertToBlob({ type: 'image/png' })) : null; },
  async alphaShare(b64) {
    const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
    const c = new OffscreenCanvas(160, 90); const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0, 160, 90);
    const d = g.getImageData(0, 0, 160, 90).data; let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] < 250) n++;
    return n / (d.length / 4);
  },
};`;

/** Four moments of a recording for the preview strip: start, a third, two thirds, end. */
const picksOf = (frames: number) => [...new Set([0, Math.round(frames / 3), Math.round(frames * 2 / 3), frames - 1])].filter(i => i >= 0 && i < frames);

function loopLine(diff: number | null, seconds: number): string | null {
  if (diff === null) return null;
  return diff < 1.5
    ? `loop: seamless (the frame after the end differs ${diff.toFixed(1)}% from the first)`
    : `loop: not seamless: the frame after the end differs ${diff.toFixed(1)}% from the first. For a loop, make the animation repeat every ${seconds} s.`;
}

function pageWarnings(s: Session, warnings: string[]) {
  for (const e of s.log.errors) warnings.push(`page ${e.kind === 'exception' ? 'error' : 'console error'}${e.count > 1 ? ` (x${e.count})` : ''}: ${e.text.split('\n')[0]!.slice(0, 200)}${e.at ? ` (at ${e.at})` : ''}`);
  for (const r of s.log.failedRequests) warnings.push(`failed to load ${r.url} (${r.reason})`);
  for (const n of s.log.notes) warnings.push(n);
  if (s.log.blocked.length) warnings.push(`${s.log.blocked.length} internet request(s) blocked (offline by default); pass allowNetwork: true to allow them.`);
}

function embedFiles(out: string, name: string, title: string, ratio: string): string[] {
  const snippet = `<!-- 3D scene: upload ${name}.html and poster.png next to the page that shows it -->
<div class="tp-embed" style="position:relative;width:100%;aspect-ratio:${ratio};overflow:hidden">
  <img src="poster.png" alt="${title}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover">
  <iframe src="${name}.html" title="${title}" loading="lazy" style="position:absolute;inset:0;width:100%;height:100%;border:0;background:transparent" allow="fullscreen; xr-spatial-tracking"></iframe>
</div>
<style>@media (prefers-reduced-motion: reduce) { .tp-embed iframe { display: none; } }</style>
`;
  const react = `// React: <Scene3D /> shows the 3D page, with the poster while it loads and for visitors who ask for reduced motion.
// Put ${name}.html and poster.png in your public folder.
import { useEffect, useState } from 'react';

export default function Scene3D({ src = '/${name}.html', poster = '/poster.png', title = '${title}' }) {
  const [still, setStill] = useState(false);
  useEffect(() => {
    const q = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setStill(q.matches);
    update();
    q.addEventListener('change', update);
    return () => q.removeEventListener('change', update);
  }, []);
  return (
    <div style={{ position: 'relative', width: '100%', aspectRatio: '${ratio}', overflow: 'hidden' }}>
      <img src={poster} alt={title} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />
      {!still && <iframe src={src} title={title} loading="lazy" allow="fullscreen; xr-spatial-tracking" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', border: 0, background: 'transparent' }} />}
    </div>
  );
}
`;
  const component = `// Web component: <script type="module" src="scene-3d.js"></script>, then <scene-3d src="${name}.html" poster="poster.png"></scene-3d>
class Scene3D extends HTMLElement {
  connectedCallback() {
    const src = this.getAttribute('src') || '${name}.html', poster = this.getAttribute('poster') || 'poster.png', title = this.getAttribute('title') || '${title}';
    this.style.cssText += ';display:block;position:relative;width:100%;aspect-ratio:${ratio};overflow:hidden';
    const img = Object.assign(document.createElement('img'), { src: poster, alt: title });
    img.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover';
    this.append(img);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const frame = Object.assign(document.createElement('iframe'), { src, title, loading: 'lazy' });
    frame.allow = 'fullscreen; xr-spatial-tracking';
    frame.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;border:0;background:transparent';
    this.append(frame);
  }
}
customElements.define('scene-3d', Scene3D);
`;
  const files: [string, string][] = [['embed.html', snippet], ['Scene3D.jsx', react], ['scene-3d.js', component]];
  for (const [f, text] of files) fs.writeFileSync(path.join(out, f), text);
  return files.map(([f]) => path.join(out, f));
}

/**
 * Inside a threepilot-out folder an export replaces the earlier one of the same name, so exporting again
 * after an edit just updates it. Anywhere else an existing file (or a folder with files) is the user's:
 * it is kept and the export gets the next free name, name-2.png, name-3.png...
 */
export function freePath(file: string, isFolder: boolean): string {
  if (file.split(path.sep).includes('threepilot-out')) return file;
  const taken = (f: string) => fs.existsSync(f) && (!isFolder || !fs.statSync(f).isDirectory() || fs.readdirSync(f).length > 0);
  if (!taken(file)) return file;
  const ext = isFolder ? '' : path.extname(file);
  const stem = file.slice(0, file.length - ext.length);
  for (let i = 2; ; i++) if (!taken(`${stem}-${i}${ext}`)) return `${stem}-${i}${ext}`;
}

export async function runExport(opts: ExportOptions): Promise<ExportResult> {
  const t0 = Date.now();
  const details: string[] = [];
  const warnings: string[] = [];
  const fmt = opts.format;
  const transparent = !!opts.transparent;
  if (transparent && !['png', 'webm', 'frames', 'sheet'].includes(fmt)) {
    throw new Error(`transparent works with png, webm, frames and sheet${fmt === 'mp4' || fmt === 'gif' ? ` (${fmt.toUpperCase()} has no real transparency; use webm or frames)` : ''}.`);
  }
  const isUrl = /^https?:/i.test(opts.target);
  let target = opts.target, root = opts.root, built = false;
  if (!isUrl && fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    const b = buildVite(path.resolve(target));
    target = b.index; root = b.root; built = true;
    details.push(b.note);
  }
  const name = (isUrl ? new URL(opts.target).hostname : path.basename(path.resolve(opts.target)).replace(/\.[^.]+$/, '')).replace(/[^\w.-]+/g, '_') || 'page';
  let outBase = process.cwd();
  if (!isUrl && !built) { const f = path.resolve(opts.target); outBase = path.resolve(opts.root ?? (isInside(process.cwd(), f) ? process.cwd() : path.dirname(f))); }
  const fileName = EXT[fmt] ? `${name}${fmt === 'sheet' ? '-sheet' : ''}${transparent && fmt !== 'webm' ? '-transparent' : ''}.${EXT[fmt]}` : `${name}-${fmt}`;
  const wanted = path.resolve(opts.out ?? path.join(outBase, 'threepilot-out', fileName));
  const out = freePath(wanted, fmt === 'frames' || fmt === 'embed');
  if (out !== wanted) details.push(`${path.basename(wanted)} already exists and was left as it is: saved as ${path.basename(out)} (exports replace earlier ones only inside a threepilot-out folder)`);
  const size = frameSize(opts);

  // ---- the page as files: one offline HTML, a site embed, an itch.io zip ----
  if (fmt === 'html' || fmt === 'embed' || fmt === 'itch') {
    const sf = await singleFile({ ...opts, target, root, ...size, seconds: opts.at ?? 2 });
    let html = sf.html;
    if (opts.title && /<title>[\s\S]*?<\/title>/i.test(html)) html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${opts.title.replace(/[<>&]/g, '')}</title>`);
    const check = await checkSingleFile(html);
    details.push(`${sf.modules} JavaScript module(s) and ${sf.assets} file(s) (models, textures, decoders) inside`);
    if (sf.js.bundled) details.push(`JavaScript bundled and minified with esbuild: ${kb(sf.js.bytes)} (was ${kb(sf.js.before)} as loaded)`);
    if (sf.js.bundled && sf.js.note) warnings.push(sf.js.note);
    else if (sf.js.note) warnings.push(`JavaScript kept as loaded, ${kb(sf.js.before)} (${sf.js.note})`);
    if (check.requests.length) warnings.push(`still loads ${check.requests.length} file(s) from outside: ${check.requests.slice(0, 3).join(', ')}.${sf.js.bundled && sf.js.note ? '' : ` They were not loaded in the first ${sf.seconds} s of recording; pass a larger at.`}`);
    else details.push('checked: runs alone from an empty folder, with no internet requests');
    for (const e of check.errors) warnings.push(`error when run alone: ${e.slice(0, 200)}`);
    for (const sk of sf.skipped) warnings.push(`not included (not loaded while recording): ${sk}`);
    if (sf.bytes > 25 * 1048576) warnings.push(`${kb(sf.bytes)} is large for one web page; run assets optimize on the models first.`);
    const files: string[] = [];
    if (fmt === 'html') {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, html);
      files.push(out);
      details.push('opens with a double-click, works offline, can be sent as one file or uploaded to any web host');
    } else if (fmt === 'itch') {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, zip([{ name: 'index.html', data: Buffer.from(html) }]));
      files.push(out);
      details.push('itch.io: new project, Kind of project "HTML", upload this zip, tick "This file will be played in the browser"');
    } else {
      fs.mkdirSync(out, { recursive: true });
      const page = path.join(out, `${name}.html`);
      fs.writeFileSync(page, html);
      const poster = await runExport({ ...opts, target, root, format: 'png', out: path.join(out, 'poster.png'), transparent: false });
      const title = (opts.title ?? name).replace(/["'<>&`$\\]/g, '');
      files.push(page, poster.file, ...embedFiles(out, name, title, `${poster.width ?? 16} / ${poster.height ?? 9}`));
      details.push('embed.html: paste into Webflow (Embed element), Framer (Embed), WordPress (Custom HTML block) or any page; Scene3D.jsx for React; scene-3d.js as a web component');
      details.push('the poster shows while the scene loads, and instead of it for visitors who ask for reduced motion');
    }
    const bytes = files.reduce((t, f) => t + fs.statSync(f).size, 0);
    return { file: out, format: fmt, bytes, details, warnings, files, ms: Date.now() - t0 };
  }

  // ---- pictures and video from the canvas ----
  const isVideo = fmt === 'mp4' || fmt === 'webm' || fmt === 'gif';
  const width = isVideo ? even(size.width ?? 1280) : size.width;
  const height = isVideo ? even(size.height ?? 720) : size.height;
  const s = await openPage({ ...opts, target, root, width, height, transparent, scale: fmt === 'png' ? opts.scale : 1 });
  const { page } = s;
  try {
    await page.addScriptTag({ content: CAPTURE_HELPERS });
    if (transparent) await page.evaluate(() => (window as any).__tpx.clearBackgrounds());
    const hasCanvas = await page.evaluate(() => !!(window as any).__tpx.canvas());
    fs.mkdirSync(fmt === 'frames' ? out : path.dirname(out), { recursive: true });
    let result: ExportResult;

    if (fmt === 'png') {
      const at = Math.max(0, opts.at ?? 1);
      await stepFrames(s, Math.max(1, Math.round(at * 60)));
      const png = await page.screenshot({ type: 'png', omitBackground: transparent });
      fs.writeFileSync(out, png);
      const vp = page.viewportSize()!;
      const scale = opts.scale ?? 1;
      if (transparent) {
        const share: number = await page.evaluate(b => (window as any).__tpx.alphaShare(b), png.toString('base64'));
        if (share > 0.01) details.push(`transparent: ${Math.round(share * 100)}% of the picture is see-through`);
        else warnings.push('No pixel is see-through: something paints a background (a full-screen plane, a sky dome, post-processing, or CSS on the canvas).');
      }
      result = { file: out, format: 'png', bytes: png.length, width: Math.round(vp.width * scale), height: Math.round(vp.height * scale), details, warnings, ms: 0 };
    } else {
      if (!hasCanvas) throw new Error('The page has no <canvas> to record.');
      const fps = Math.min(120, Math.max(1, Math.round(opts.fps ?? (fmt === 'gif' ? 15 : 30))));
      const seconds = Math.min(600, Math.max(0.1, opts.seconds ?? (fmt === 'gif' ? 3 : 5)));
      const frames = Math.round(seconds * fps);

      if (fmt === 'mp4' || fmt === 'webm') {
        await page.addScriptTag({ path: mediabunnyBundle() });
        const o = await page.evaluate(async ({ fps, frames, webm, alpha, picks }) => {
          const MB = (window as any).Mediabunny, X = (window as any).__tpx, tp = (window as any).__tp;
          const canvas = X.canvas();
          X.stripStart(picks.map((i: number) => `${((i + 1) / fps).toFixed(1)} s`));
          let codec: string | null = null;
          for (const c of webm ? ['vp9', 'av1', 'vp8'] : ['avc', 'vp9', 'av1']) {
            if (await MB.canEncodeVideo(c, { width: canvas.width, height: canvas.height })) { codec = c; break; }
          }
          if (!codec) return { error: `This browser cannot encode ${webm ? 'WebM' : 'MP4'} video.` };
          const output = new MB.Output({ format: webm ? new MB.WebMOutputFormat() : new MB.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new MB.BufferTarget() });
          const source = new MB.CanvasSource(canvas, { codec, quality: MB.QUALITY_HIGH, alpha: alpha ? 'keep' : 'discard' });
          output.addVideoTrack(source, { frameRate: fps });
          await output.start();
          let first: any = null;
          for (let i = 0; i < frames; i++) {
            tp.step(1, 1000 / fps);
            if (i === 0) first = X.snap(96, 54).data;
            if (picks.includes(i)) X.stripAdd(picks.indexOf(i));
            await source.add(i / fps, 1 / fps);
          }
          await output.finalize();
          tp.step(1, 1000 / fps);
          const animated = tp.pending() > 0;
          const loop = animated ? X.diff(first, X.snap(96, 54).data) : null;
          const bytes = new Uint8Array(output.target.buffer);
          let bin = '';
          for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          return { b64: btoa(bin), codec, width: canvas.width, height: canvas.height, loop, animated, strip: await X.stripB64() };
        }, { fps, frames, webm: fmt === 'webm', alpha: transparent, picks: picksOf(frames) });
        if ('error' in o && o.error) throw new Error(o.error);
        const v = o as { b64: string; codec: string; width: number; height: number; loop: number | null; animated: boolean; strip: string | null };
        const buf = Buffer.from(v.b64, 'base64');
        fs.writeFileSync(out, buf);
        const codecName = ({ avc: 'H.264', vp9: 'VP9', av1: 'AV1', vp8: 'VP8' } as Record<string, string>)[v.codec] ?? v.codec;
        details.push(`${codecName}${transparent ? ' with transparency' : ''} · ${frames} frames · ${seconds} s · ${fps} fps`);
        if (transparent) details.push('transparent WebM plays in Chrome, Edge and Firefox; for After Effects and other editors use format frames (PNG sequence)');
        const l = loopLine(v.loop, seconds);
        if (l) details.push(l);
        if (!v.animated) warnings.push('The page has no animation loop, so the video shows a still picture.');
        warnings.push('Video records the largest <canvas> only; HTML text or overlays on top of it are not in the video.');
        result = { file: out, format: fmt, bytes: buf.length, width: v.width, height: v.height, details, warnings, ms: 0, preview: v.strip ? Buffer.from(v.strip, 'base64') : undefined };
      } else if (fmt === 'gif') {
        const code = fs.readFileSync(path.join(packageRoot('gifenc'), 'dist', 'gifenc.js'), 'utf8');
        await page.addScriptTag({ content: `(function(){var exports={};${code};window.gifenc=exports;})();` });
        const o = await page.evaluate(async ({ fps, frames, maxW, picks }) => {
          const X = (window as any).__tpx, tp = (window as any).__tp, G = (window as any).gifenc;
          const c = X.canvas();
          X.stripStart(picks.map((i: number) => `${((i + 1) / fps).toFixed(1)} s`));
          const w = Math.min(maxW, c.width), h = Math.max(1, Math.round(c.height * w / c.width));
          const enc = G.GIFEncoder();
          let first: any = null;
          for (let i = 0; i < frames; i++) {
            tp.step(1, 1000 / fps);
            const snap = X.snap(w, h).data;
            if (i === 0) first = snap;
            if (picks.includes(i)) X.stripAdd(picks.indexOf(i));
            const palette = G.quantize(snap, 256);
            enc.writeFrame(G.applyPalette(snap, palette), w, h, { palette, delay: Math.round(1000 / fps), repeat: 0 });
          }
          enc.finish();
          tp.step(1, 1000 / fps);
          const animated = tp.pending() > 0;
          const loop = animated ? X.diff(first, X.snap(w, h).data) : null;
          const bytes = enc.bytes();
          let bin = '';
          for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          return { b64: btoa(bin), w, h, loop, strip: await X.stripB64() };
        }, { fps, frames, maxW: Math.min(width ?? 1280, opts.width ? opts.width : 640), picks: picksOf(frames) });
        const buf = Buffer.from(o.b64, 'base64');
        fs.writeFileSync(out, buf);
        details.push(`${frames} frames · ${seconds} s · ${fps} fps · repeats forever`);
        const l = loopLine(o.loop, seconds);
        if (l) details.push(l);
        if (buf.length > 10 * 1048576) warnings.push('Large GIF: use fewer seconds, a lower fps or a smaller width; MP4 is far smaller.');
        result = { file: out, format: 'gif', bytes: buf.length, width: o.w, height: o.h, details, warnings, ms: 0, preview: o.strip ? Buffer.from(o.strip, 'base64') : undefined };
      } else if (fmt === 'frames') {
        // PNG sequence, one file per frame (After Effects, Premiere, Resolve, Blender)
        for (const f of fs.readdirSync(out)) if (/^frame_\d+\.png$/.test(f)) fs.rmSync(path.join(out, f));
        const files: string[] = [];
        let bytes = 0, w = 0, h = 0;
        for (let i = 0; i < frames; i++) {
          const f = await page.evaluate(async ({ fps }) => {
            const X = (window as any).__tpx, tp = (window as any).__tp;
            tp.step(1, 1000 / fps);
            const snap = X.snap();
            return { b64: await X.b64(await snap.canvas.convertToBlob({ type: 'image/png' })), w: snap.canvas.width, h: snap.canvas.height };
          }, { fps });
          const file = path.join(out, `frame_${String(i).padStart(5, '0')}.png`);
          const buf = Buffer.from(f.b64, 'base64');
          fs.writeFileSync(file, buf);
          files.push(file); bytes += buf.length; w = f.w; h = f.h;
        }
        details.push(`PNG sequence · ${frames} frames · ${fps} fps${transparent ? ' · transparent' : ''} · import as an image sequence at ${fps} fps`);
        result = { file: out, format: 'frames', bytes, width: w, height: h, files, details, warnings, ms: 0 };
      } else {
        // sheet: frames across the time range in one picture, each with its time
        const count = Math.min(48, Math.max(2, opts.count ?? 12));
        const start = Math.max(0, opts.at ?? 0);
        const o = await page.evaluate(async ({ count, start, seconds, transparent }) => {
          const X = (window as any).__tpx, tp = (window as any).__tp;
          const c = X.canvas();
          const w = Math.min(480, c.width), h = Math.round(c.height * w / c.width), gap = 8, label = 22;
          const cols = Math.max(1, Math.round(Math.sqrt(count * (h + label) / w * 16 / 9))), rows = Math.ceil(count / cols);
          const sheet = new OffscreenCanvas(cols * w + (cols + 1) * gap, rows * (h + label) + (rows + 1) * gap);
          const g = sheet.getContext('2d')!;
          if (!transparent) { g.fillStyle = '#1b1b1f'; g.fillRect(0, 0, sheet.width, sheet.height); }
          const dt = 1000 / 60;
          for (let i = 0; i < count; i++) {
            const t = (start + (seconds * i) / count) * 1000;
            const steps = Math.max(i === 0 ? 1 : 0, Math.round((t - tp.time()) / dt));
            tp.step(steps, dt);
            const x = gap + (i % cols) * (w + gap), y = gap + Math.floor(i / cols) * (h + label + gap);
            g.drawImage(X.snap(w, h).canvas, x, y);
            g.fillStyle = transparent ? '#000' : '#ddd'; g.font = '14px sans-serif';
            g.fillText(`${(tp.time() / 1000).toFixed(2)} s`, x + 4, y + h + 16);
          }
          return { b64: await X.b64(await sheet.convertToBlob({ type: 'image/png' })), w: sheet.width, h: sheet.height };
        }, { count, start, seconds, transparent });
        const buf = Buffer.from(o.b64, 'base64');
        fs.writeFileSync(out, buf);
        details.push(`frame sheet · ${count} frames from ${start} s over ${seconds} s, the time under each`);
        result = { file: out, format: 'sheet', bytes: buf.length, width: o.w, height: o.h, details, warnings, ms: 0 };
      }
    }
    await settleLog(s.log);
    pageWarnings(s, warnings);
    result.browser = s.browser;
    result.ms = Date.now() - t0;
    return result;
  } finally {
    await s.close();
  }
}

export function formatExport(r: ExportResult, cwd = process.cwd()): string {
  const rel = (f: string) => { const x = path.relative(cwd, f); return !x || x.startsWith('..') ? f : x; };
  const lines = [`saved ${rel(r.file)}${r.files && r.files.length > 1 ? ` (${r.files.length} files)` : ''}`];
  lines.push(`${r.format.toUpperCase()} · ${r.width && r.height ? `${r.width}x${r.height} · ` : ''}${kb(r.bytes)} · ${r.ms} ms`);
  lines.push(...r.details);
  if (r.files && r.format === 'embed') for (const f of r.files) lines.push(`- ${rel(f)}`);
  if (r.preview) lines.push('preview: four moments of the recording, in one picture (start, a third, two thirds, end)');
  if (r.browser) lines.push(`browser: ${r.browser.name} ${r.browser.version}`);
  if (r.warnings.length) { lines.push('warnings:'); for (const w of r.warnings) lines.push(`- ${w}`); }
  return lines.join('\n');
}
