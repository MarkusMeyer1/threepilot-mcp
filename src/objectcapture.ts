import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ownRoot } from './paths.js';

export const PHOTO_EXT = /\.(jpe?g|png|heic|heif|tiff?)$/i;

/** Apple's Object Capture helper, compiled once with swiftc (Xcode or the Command Line Tools). macOS only, never required. */
function helper(): { path: string } | { error: string } {
  if (process.platform !== 'darwin') return { error: 'Photos to 3D uses Apple Object Capture, which is macOS only. On Windows or Linux, make the model with a photogrammetry app (Meshroom is free) and run assets convert on its OBJ.' };
  const src = path.join(ownRoot(), 'native', 'objectcapture.swift');
  const code = fs.readFileSync(src);
  const bin = path.join(os.tmpdir(), 'threepilot-mcp', 'native', `objectcapture-${crypto.createHash('sha1').update(code).digest('hex').slice(0, 10)}`);
  if (fs.existsSync(bin)) return { path: bin };
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const r = spawnSync('xcrun', ['swiftc', '-O', '-swift-version', '5', src, '-o', bin], { encoding: 'utf8', timeout: 300000 });
  if (r.status === 0 && fs.existsSync(bin)) return { path: bin };
  if (r.error || /unable to find utility|not a developer tool|xcode-select/i.test(`${r.stderr}`)) return { error: 'Photos to 3D needs the Swift compiler once: run "xcode-select --install" (Apple Command Line Tools, free), then try again.' };
  return { error: `The Object Capture helper did not compile: ${(r.stderr || '').split('\n').filter(l => /error/.test(l)).slice(0, 2).join(' ') || 'unknown error'}` };
}

export interface CaptureResult { ok: boolean; usdz?: string; message: string; skipped: number; seconds: number }

/** Folder of photos around an object -> .usdz, with Object Capture. */
export function objectCapture(folder: string, quality: string, timeoutMs = 3600000): Promise<CaptureResult> {
  const h = helper();
  if ('error' in h) return Promise.resolve({ ok: false, message: h.error, skipped: 0, seconds: 0 });
  const out = path.join(os.tmpdir(), 'threepilot-mcp', 'capture', `${Date.now()}-${process.pid}.usdz`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const t0 = Date.now();
  return new Promise(resolve => {
    const p = spawn(h.path, [folder, out, quality], { stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    let skipped = 0;
    p.stdout.on('data', d => { text += d; skipped = (text.match(/THREEPILOT_SKIP/g) ?? []).length; });
    p.stderr.on('data', () => { /* USD library warnings */ });
    const timer = setTimeout(() => { p.kill(); resolve({ ok: false, message: `Object Capture did not finish in ${timeoutMs / 60000} minutes.`, skipped, seconds: (Date.now() - t0) / 1000 }); }, timeoutMs);
    p.on('close', () => {
      clearTimeout(timer);
      const err = text.match(/THREEPILOT_ERROR (.*)/);
      const seconds = Math.round((Date.now() - t0) / 1000);
      if (/THREEPILOT_OK/.test(text) && fs.existsSync(out)) resolve({ ok: true, usdz: out, message: '', skipped, seconds });
      else resolve({ ok: false, message: err ? err[1]! : 'Object Capture stopped without a model.', skipped, seconds });
    });
  });
}
