import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

let found: { path: string; version: string } | null | undefined;

/** Blender if this machine has it (THREEPILOT_BLENDER, the usual install places, or PATH). Never required. */
export function findBlender(): { path: string; version: string } | null {
  if (found !== undefined) return found;
  const candidates: string[] = [];
  if (process.env['THREEPILOT_BLENDER']) candidates.push(process.env['THREEPILOT_BLENDER']);
  if (process.platform === 'darwin') candidates.push('/Applications/Blender.app/Contents/MacOS/Blender');
  if (process.platform === 'win32') {
    for (const base of [process.env['ProgramFiles'], process.env['ProgramFiles(x86)']].filter(Boolean) as string[]) {
      const root = path.join(base, 'Blender Foundation');
      if (fs.existsSync(root)) for (const d of fs.readdirSync(root).sort().reverse()) candidates.push(path.join(root, d, 'blender.exe'));
    }
  }
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['blender'], { encoding: 'utf8' });
  if (which.status === 0) candidates.push(...which.stdout.split(/\r?\n/).filter(Boolean));
  for (const c of candidates) {
    if (!fs.existsSync(c)) continue;
    const v = spawnSync(c, ['-b', '--factory-startup', '-v'], { encoding: 'utf8', timeout: 30000 });
    const m = (v.stdout || '').match(/Blender\s+(\d+\.\d+(?:\.\d+)?)/);
    if (m) { found = { path: c, version: m[1]! }; return found; }
  }
  found = null;
  return null;
}

const SCRIPT = `
import bpy, sys, os
argv = sys.argv[sys.argv.index('--') + 1:]
src, out = argv[0], argv[1]
ext = os.path.splitext(src)[1].lower()
try:
    if ext == '.blend':
        bpy.ops.wm.open_mainfile(filepath=src)
    else:
        bpy.ops.wm.read_factory_settings(use_empty=True)
        ops = {'.fbx': 'import_scene.fbx', '.obj': 'wm.obj_import', '.stl': 'wm.stl_import', '.ply': 'wm.ply_import',
               '.usd': 'wm.usd_import', '.usda': 'wm.usd_import', '.usdc': 'wm.usd_import', '.usdz': 'wm.usd_import',
               '.abc': 'wm.alembic_import', '.gltf': 'import_scene.gltf', '.glb': 'import_scene.gltf'}
        mod, name = ops[ext].split('.')
        getattr(getattr(bpy.ops, mod), name)(filepath=src)
    bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', export_animations=True, export_yup=True)
    print('THREEPILOT_OK')
except Exception as e:
    print('THREEPILOT_ERROR ' + str(e).replace('\\n', ' '))
`;
export const BLENDER_FORMATS = ['.fbx', '.obj', '.stl', '.ply', '.usd', '.usda', '.usdc', '.usdz', '.abc', '.blend'];

/** Converts a file to .glb in Blender, without a window. */
export function blenderToGlb(blender: string, src: string, out: string, timeoutMs = 300000): Promise<{ ok: boolean; message: string }> {
  return new Promise(resolve => {
    const p = spawn(blender, ['-b', '--factory-startup', '--python-expr', SCRIPT, '--', src, out], { stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    p.stdout.on('data', d => { text += d; });
    p.stderr.on('data', d => { text += d; });
    const timer = setTimeout(() => { p.kill(); resolve({ ok: false, message: `Blender did not finish in ${timeoutMs / 1000} s.` }); }, timeoutMs);
    p.on('close', () => {
      clearTimeout(timer);
      const err = text.match(/THREEPILOT_ERROR (.*)/);
      if (/THREEPILOT_OK/.test(text) && fs.existsSync(out)) resolve({ ok: true, message: '' });
      else resolve({ ok: false, message: err ? err[1]! : text.split('\n').filter(l => /error/i.test(l)).slice(-3).join(' ') || 'Blender stopped without output.' });
    });
  });
}
