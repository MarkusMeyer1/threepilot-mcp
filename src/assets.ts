import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { defineTool } from './tool.js';
import { ownVersion, projectThree, isInside } from './paths.js';
import { unzip } from './zip.js';
import { browserJob, FILES } from './browserjob.js';
import { findBlender, blenderToGlb, BLENDER_FORMATS } from './blender.js';
import { objectCapture, PHOTO_EXT } from './objectcapture.js';
import { gltfIO, inspectModel, formatStats, loadsInThree, optimizeModel, type Stats } from './gltf.js';

const BROWSER_FORMATS = ['.fbx', '.obj', '.stl', '.ply', '.dae', '.3ds', '.wrl', '.3mf', '.usdz', '.usd', '.usda', '.usdc', '.svg', '.png', '.jpg', '.jpeg', '.webp'];
const PICTURES = ['.png', '.jpg', '.jpeg', '.webp'];
const TYPES = { model: { ph: 'models', acg: '3DModel' }, hdri: { ph: 'hdris', acg: 'HDRI' }, texture: { ph: 'textures', acg: 'Material' } } as const;
type AssetType = keyof typeof TYPES;

export const assetsInput = {
  action: z.enum(['search', 'download', 'inspect', 'convert', 'optimize'])
    .describe('search: find free CC0 models, HDRIs and textures (Poly Haven, ambientCG). download: fetch one by id and add it to CREDITS.md. inspect: size, triangles, textures, animations, colliders of a .glb/.gltf and whether three.js loads it. convert: FBX, OBJ, STL, PLY, USD/USDZ, Collada, 3DS, VRML, 3MF, Blender files, an SVG logo, a PNG/JPG picture (traced logo or relief), or a folder of photos around an object (macOS) to .glb. optimize: smaller .glb (Draco geometry, WebP textures, size limit).'),
  query: z.string().max(200).optional().describe('search: words, e.g. "wooden chair", "studio", "brick wall".'),
  type: z.enum(['model', 'hdri', 'texture']).optional().describe('search: only this kind (default all three).'),
  source: z.enum(['polyhaven', 'ambientcg', 'all']).optional().describe('search: where to look (default all). Both are CC0 only.'),
  id: z.string().max(120).optional().describe('download: an id from search, e.g. "polyhaven:arm_chair_01" or "ambientcg:Wood049".'),
  resolution: z.enum(['1k', '2k', '4k']).optional().describe('download: texture resolution (default 1k, best for the web).'),
  dir: z.string().optional().describe('download: folder to save into (default "assets"). CREDITS.md is kept there.'),
  file: z.string().optional().describe('inspect, convert, optimize: the model, SVG or picture file; for convert also a folder of photos taken around an object (macOS: Apple Object Capture).'),
  out: z.string().optional().describe('convert, optimize: output .glb (default next to the input: name.glb or name-optimized.glb). Never overwritten.'),
  quality: z.enum(['preview', 'reduced', 'medium', 'full']).optional().describe('convert a folder of photos (macOS, Apple Object Capture): model detail (default reduced, made for the web).'),
  engine: z.enum(['auto', 'blender', 'browser']).optional().describe('convert: Blender if installed (best for FBX, USD, .blend), else three.js loaders in the browser (default auto).'),
  picture: z.enum(['logo', 'relief']).optional().describe('convert a PNG, JPG or WebP: logo (default) traces its flat colour areas and extrudes them like an SVG; relief turns brightness into height (embossed picture, lithophane, terrain from a height map).'),
  colors: z.number().int().min(1).max(12).optional().describe('convert picture logo: number of colours to keep (default: found automatically, background left out).'),
  detail: z.number().int().min(16).max(1024).optional().describe('convert picture relief: grid steps along the longer side (default 200, about 80k triangles).'),
  width: z.number().positive().max(1000).optional().describe('convert SVG or picture: width in meters (default 1).'),
  depth: z.number().positive().max(1000).optional().describe('convert SVG or picture: thickness, or relief height, in meters (default 0.1).'),
  textureSize: z.number().int().min(64).max(16384).optional().describe('optimize: largest texture side in pixels (default 2048; 1024 for phones).'),
  textures: z.enum(['webp', 'keep']).optional().describe('optimize: re-encode textures as WebP (default) or keep their format (still resized).'),
  geometry: z.enum(['draco', 'none']).optional().describe('optimize: Draco-compress geometry (default) or leave it.'),
  limit: z.number().int().min(1).max(50).optional().describe('search: how many results (default 8).'),
  maxMB: z.number().positive().max(10000).optional().describe('download: refuse downloads larger than this (default 300).'),
};

const rel = (f: string) => { const r = path.relative(process.cwd(), f); return !r || r.startsWith('..') ? f : r; };
const posix = (f: string) => f.split(path.sep).join('/');
const mb = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const cacheDir = () => path.join(os.tmpdir(), 'threepilot-mcp', 'assets');

async function get(url: string, timeoutMs = 60000): Promise<Response> {
  let r: Response;
  try {
    r = await fetch(url, { headers: { 'user-agent': `threepilot-mcp/${ownVersion()}` }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(`Could not reach ${new URL(url).host} (${(e as Error).message}). assets search and download need the internet; inspect, convert and optimize work offline.`);
  }
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status} for ${url}`);
  return r;
}
const getJSON = async (url: string): Promise<any> => (await get(url)).json();

/** Poly Haven's full list of one kind, cached for a day. */
async function polyhavenList(kind: string): Promise<Record<string, any>> {
  const f = path.join(cacheDir(), `polyhaven-${kind}.json`);
  if (fs.existsSync(f) && Date.now() - fs.statSync(f).mtimeMs < 86400000) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const list = await getJSON(`https://api.polyhaven.com/assets?t=${kind}`);
  fs.mkdirSync(cacheDir(), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(list));
  return list;
}

interface Hit { id: string; name: string; type: AssetType; by: string; detail: string; page: string; score: number }

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

async function searchPolyhaven(q: string[], types: AssetType[]): Promise<Hit[]> {
  const hits: Hit[] = [];
  for (const type of types) {
    const list = await polyhavenList(TYPES[type].ph);
    for (const [id, a] of Object.entries(list)) {
      const name = words(`${a.name} ${id}`), tags = words([...(a.tags ?? []), ...(a.categories ?? [])].join(' '));
      let score = 0;
      for (const w of q) {
        if (name.includes(w)) score += 3;
        else if (tags.includes(w)) score += 2;
        else if (name.some(n => n.startsWith(w) || (n.length > 3 && w.startsWith(n))) || tags.some(t => t.startsWith(w))) score += 1;
        else { score = 0; break; }
      }
      if (!q.length) score = 1;
      if (!score) continue;
      score += Math.min(1, Math.log10(1 + (a.download_count ?? 0)) / 6);
      const detail = [
        type === 'model' && a.polycount ? `${a.polycount >= 1000 ? Math.round(a.polycount / 1000) + 'k' : a.polycount} polygons` : '',
        Array.isArray(a.max_resolution) ? `up to ${Math.round(a.max_resolution[0] / 1024)}k` : '',
      ].filter(Boolean).join(' · ');
      hits.push({ id: `polyhaven:${id}`, name: a.name, type, by: Object.keys(a.authors ?? {}).join(', ') || 'Poly Haven', detail, page: `https://polyhaven.com/a/${id}`, score });
    }
  }
  return hits;
}

async function searchAmbientcg(q: string[], types: AssetType[]): Promise<Hit[]> {
  const hits: Hit[] = [];
  for (const type of types) {
    const j = await getJSON(`https://ambientcg.com/api/v2/full_json?type=${TYPES[type].acg}&q=${encodeURIComponent(q.join(' '))}&sort=Popular&limit=20`);
    (j.foundAssets ?? []).forEach((a: any, i: number) => {
      hits.push({ id: `ambientcg:${a.assetId}`, name: a.displayName ?? a.assetId, type, by: 'ambientCG (Lennart Demes)', detail: (a.tags ?? []).slice(0, 4).join(', '), page: `https://ambientcg.com/view?id=${a.assetId}`, score: 2.5 - i * 0.05 });
    });
  }
  return hits;
}

// ---------- download ----------

interface Job { url: string; to: string; size?: number; md5?: string }
interface Downloaded { name: string; source: string; id: string; type: AssetType; by: string; page: string; files: string[]; main: string; maps?: Record<string, string> }

const md5 = (b: Buffer) => crypto.createHash('md5').update(b).digest('hex');

function safeJoin(dir: string, relPath: string): string {
  const p = path.resolve(dir, relPath);
  if (!isInside(dir, p)) throw new Error(`Refusing a file path that leaves the folder: ${relPath}`);
  return p;
}

async function runJobs(jobs: Job[], maxMB: number): Promise<{ written: string[]; skipped: string[] }> {
  const total = jobs.reduce((t, j) => t + (j.size ?? 0), 0);
  if (total > maxMB * 1048576) throw new Error(`Nothing was downloaded: ${mb(total)} is over maxMB ${maxMB}. Pick a lower resolution or raise maxMB.`);
  // never overwrite a different file
  const skipped: string[] = [];
  const todo: Job[] = [];
  for (const j of jobs) {
    if (fs.existsSync(j.to)) {
      if (j.md5 && md5(fs.readFileSync(j.to)) === j.md5) { skipped.push(j.to); continue; }
      throw new Error(`Nothing was downloaded: ${rel(j.to)} already exists and is a different file. Pass another dir.`);
    }
    todo.push(j);
  }
  const written: string[] = [];
  for (let i = 0; i < todo.length; i += 4) {
    await Promise.all(todo.slice(i, i + 4).map(async j => {
      const buf = Buffer.from(await (await get(j.url, 300000)).arrayBuffer());
      if (j.md5 && md5(buf) !== j.md5) throw new Error(`Download of ${path.basename(j.to)} was damaged (checksum differs). Try again.`);
      fs.mkdirSync(path.dirname(j.to), { recursive: true });
      fs.writeFileSync(j.to, buf);
      written.push(j.to);
    }));
  }
  return { written, skipped };
}

function pickRes(available: Record<string, any> | undefined, want: string, what: string): string {
  if (!available) throw new Error(`No ${what} files for this asset.`);
  if (available[want]) return want;
  const order = ['1k', '2k', '4k', '8k', '16k'];
  const have = order.filter(r => available[r]);
  if (!have.length) throw new Error(`No ${what} files for this asset.`);
  return have.find(r => order.indexOf(r) > order.indexOf(want)) ?? have[have.length - 1]!;
}

async function downloadPolyhaven(id: string, res: string, dir: string, maxMB: number): Promise<Downloaded & { notes: string[] }> {
  if (!/^[\w-]+$/.test(id)) throw new Error(`Not a Poly Haven id: ${id}`);
  let info: any;
  try { info = await getJSON(`https://api.polyhaven.com/info/${id}`); } catch { throw new Error(`Poly Haven has no asset "${id}". Use assets search to find ids.`); }
  const files = await getJSON(`https://api.polyhaven.com/files/${id}`);
  const type: AssetType = info.type === 0 ? 'hdri' : info.type === 1 ? 'texture' : 'model';
  const notes: string[] = [];
  const jobs: Job[] = [];
  let main = '';
  const maps: Record<string, string> = {};
  if (type === 'model') {
    const r = pickRes(files.gltf, res, 'glTF');
    if (r !== res) notes.push(`${res} is not offered; downloaded ${r}.`);
    const g = files.gltf[r].gltf;
    const base = path.join(dir, id);
    main = safeJoin(base, path.basename(new URL(g.url).pathname));
    jobs.push({ url: g.url, to: main, size: g.size, md5: g.md5 });
    for (const [p, f] of Object.entries<any>(g.include ?? {})) jobs.push({ url: f.url, to: safeJoin(base, p), size: f.size, md5: f.md5 });
  } else if (type === 'hdri') {
    const r = pickRes(files.hdri, res, 'HDRI');
    if (r !== res) notes.push(`${res} is not offered; downloaded ${r}.`);
    const f = files.hdri[r].hdr;
    main = safeJoin(dir, path.basename(new URL(f.url).pathname));
    jobs.push({ url: f.url, to: main, size: f.size, md5: f.md5 });
  } else {
    const wanted: [string, string][] = [['Diffuse', 'map'], ['nor_gl', 'normalMap'], ['Rough', 'roughnessMap'], ['AO', 'aoMap'], ['arm', 'arm'], ['Displacement', 'displacementMap']];
    for (const [key, role] of wanted) {
      const byRes = files[key];
      if (!byRes) continue;
      const r = pickRes(byRes, res, key);
      const f = byRes[r].jpg ?? byRes[r].png;
      if (!f) continue;
      const to = safeJoin(path.join(dir, id), path.basename(new URL(f.url).pathname));
      jobs.push({ url: f.url, to, size: f.size, md5: f.md5 });
      maps[role] = to;
    }
    main = maps['map'] ?? jobs[0]?.to ?? '';
  }
  const { written, skipped } = await runJobs(jobs, maxMB);
  if (skipped.length && !written.length) notes.push('Already downloaded; nothing changed.');
  return { name: info.name, source: 'polyhaven', id, type, by: Object.keys(info.authors ?? {}).join(', ') || 'Poly Haven', page: `https://polyhaven.com/a/${id}`, files: jobs.map(j => j.to), main, maps, notes };
}

async function downloadAmbientcg(id: string, res: string, dir: string, maxMB: number): Promise<Downloaded & { notes: string[] }> {
  if (!/^[\w-]+$/.test(id)) throw new Error(`Not an ambientCG id: ${id}`);
  const j = await getJSON(`https://ambientcg.com/api/v2/full_json?id=${encodeURIComponent(id)}&include=downloadData`);
  const a = (j.foundAssets ?? [])[0];
  if (!a) throw new Error(`ambientCG has no asset "${id}". Use assets search to find ids.`);
  const downloads: any[] = Object.values<any>(a.downloadFolders ?? {}).flatMap(f => Object.values<any>(f.downloadFiletypeCategories ?? {}).flatMap(c => c.downloads ?? []));
  const want = `${res.toUpperCase()}-JPG`;
  const d = downloads.find(x => x.attribute === want) ?? downloads.find(x => /JPG|HDR|EXR/i.test(x.attribute ?? '')) ?? downloads[0];
  if (!d) throw new Error(`ambientCG lists no downloads for ${id}.`);
  const notes: string[] = [];
  if (d.attribute !== want) notes.push(`${want} is not offered; downloaded ${d.attribute}.`);
  if ((d.size ?? 0) > maxMB * 1048576) throw new Error(`Nothing was downloaded: ${mb(d.size)} is over maxMB ${maxMB}.`);
  const base = path.join(dir, id);
  const buf = Buffer.from(await (await get(d.downloadLink, 300000)).arrayBuffer());
  const type: AssetType = a.dataType === 'HDRI' ? 'hdri' : a.dataType === '3DModel' ? 'model' : 'texture';
  let entries = d.filetype === 'zip' || /\.zip$/i.test(d.fileName ?? '') ? unzip(buf) : [{ name: d.fileName ?? `${id}.bin`, data: buf }];
  if (type !== 'model') {
    // keep what three.js uses: images and HDRs, OpenGL normals, no preview or files for other apps
    const all = entries.length;
    entries = entries.filter(e => /\.(jpe?g|png|hdr|exr)$/i.test(e.name) && !/_NormalDX\./i.test(e.name) && path.basename(e.name) !== `${id}.png`);
    if (entries.length < all) notes.push(`${all - entries.length} file(s) for other apps left out (Blender, Godot, USD, MaterialX, DirectX normals, preview).`);
  }
  const files: string[] = [];
  const conflicts: string[] = [];
  for (const e of entries) {
    const to = safeJoin(base, path.basename(e.name));
    if (fs.existsSync(to) && !fs.readFileSync(to).equals(e.data)) conflicts.push(rel(to));
    files.push(to);
  }
  if (conflicts.length) throw new Error(`Nothing was written: ${conflicts.join(', ')} already exist and differ. Pass another dir.`);
  entries.forEach((e, i) => { fs.mkdirSync(base, { recursive: true }); fs.writeFileSync(files[i]!, e.data); });
  const roles: [RegExp, string][] = [[/_Color\./i, 'map'], [/_NormalGL\./i, 'normalMap'], [/_Roughness\./i, 'roughnessMap'], [/_Metalness\./i, 'metalnessMap'], [/_AmbientOcclusion\./i, 'aoMap'], [/_Displacement\./i, 'displacementMap']];
  const maps: Record<string, string> = {};
  for (const f of files) for (const [re, role] of roles) if (re.test(f) && /\.(jpe?g|png)$/i.test(f)) maps[role] = f;
  const main = type === 'model' ? files.find(f => /\.(glb|gltf)$/i.test(f)) ?? files.find(f => /\.(obj|fbx)$/i.test(f)) ?? files[0]!
    : type === 'hdri' ? files.find(f => /\.(hdr|exr)$/i.test(f)) ?? files[0]! : maps['map'] ?? files[0]!;
  return { name: a.displayName ?? id, source: 'ambientcg', id, type, by: 'ambientCG (Lennart Demes)', page: `https://ambientcg.com/view?id=${id}`, files, main, maps, notes };
}

function addCredit(dir: string, d: Downloaded): boolean {
  const f = path.join(dir, 'CREDITS.md');
  const tag = `${d.source}:${d.id}`;
  const text = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').replace(/\n*$/, '\n') : '# Asset credits\n\nEvery asset below is CC0 1.0 (public domain): free for any use, credit not required but appreciated.\n\n';
  if (text.includes(`(${tag})`)) return false;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(f, `${text}- ${d.name} (${tag}) by ${d.by} · ${d.source === 'polyhaven' ? 'Poly Haven' : 'ambientCG'} · CC0 1.0 · ${d.page}\n`);
  return true;
}

function usage(d: Downloaded): string[] {
  const p = (f: string) => posix(rel(f));
  if (d.type === 'hdri' && /\.hdr$/i.test(d.main)) return [
    `use (path relative to the working folder; adjust it to the page's location):`,
    `  import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';`,
    `  new HDRLoader().load('${p(d.main)}', t => { t.mapping = THREE.EquirectangularReflectionMapping; scene.environment = t; scene.background = t; });`,
  ];
  if (d.type === 'texture' && d.maps?.['map']) {
    const m = d.maps;
    const extra = [m['normalMap'] ? `normalMap: tl.load('${p(m['normalMap'])}')` : '', m['roughnessMap'] ? `roughnessMap: tl.load('${p(m['roughnessMap'])}')` : '', m['aoMap'] ? `aoMap: tl.load('${p(m['aoMap'])}')` : ''].filter(Boolean);
    return [
      `use (path relative to the working folder; adjust it to the page's location):`,
      `  const tl = new THREE.TextureLoader();`,
      `  const map = tl.load('${p(m['map'])}'); map.colorSpace = THREE.SRGBColorSpace; // only the colour map is sRGB`,
      `  const material = new THREE.MeshStandardMaterial({ map${extra.length ? ', ' + extra.join(', ') : ''} });`,
      `  // to tile: for each map, t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(4, 4);`,
    ];
  }
  if (d.type === 'model' && /\.(glb|gltf)$/i.test(d.main)) return [
    `use (path relative to the working folder; adjust it to the page's location):`,
    `  import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';`,
    `  new GLTFLoader().load('${p(d.main)}', gltf => scene.add(gltf.scene));`,
  ];
  return [];
}

// ---------- convert ----------

/** Files under the model's folder that a loader may ask for (textures, .mtl, .bin). */
function siblingFiles(file: string): Record<string, string> {
  const root = path.dirname(file);
  const out: Record<string, string> = {};
  let count = 0;
  const walk = (dir: string, depth: number) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (count > 600 || e.name.startsWith('.') || e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 3) walk(p, depth + 1); continue; }
      out[posix(path.relative(root, p))] = p;
      count++;
    }
  };
  walk(root, 0);
  out[path.basename(file)] = file;
  return out;
}

interface BrowserConvert { b64?: string; error?: string; notes: string[] }

interface Flat { width: number; depth: number; picture: 'logo' | 'relief'; colors: number | null; detail: number }

async function convertInBrowser(file: string, ext: string, svg: Flat): Promise<BrowserConvert> {
  const files = siblingFiles(file);
  const name = path.basename(file);
  const base = name.slice(0, -ext.length);
  const mtl = Object.keys(files).find(k => k.toLowerCase() === `${base.toLowerCase()}.mtl`);
  return browserJob(files, page => page.evaluate(async ([url, ext, mtl, svg, title]) => {
    const notes: string[] = [];
    const pictures = ['.png', '.jpg', '.jpeg', '.webp'];
    /** Flat-colour picture -> SVG text: colours grouped (k-means), background left out, each colour's outline traced and simplified. */
    async function traceLogo(src: string, wanted: number | null): Promise<{ svg: string; note: string }> {
      const bmp = await createImageBitmap(await (await fetch(src)).blob());
      const big = Math.max(bmp.width, bmp.height);
      const sc = 1024 / big; // trace at 1024 px: smooth curves for small logos, bounded work for large ones
      const W = Math.max(1, Math.round(bmp.width * sc)), H = Math.max(1, Math.round(bmp.height * sc));
      const cv = new OffscreenCanvas(W, H);
      const cx = cv.getContext('2d', { willReadFrequently: true })!;
      cx.drawImage(bmp, 0, 0, W, H);
      const d = cx.getImageData(0, 0, W, H).data;
      const N = W * H;
      const fg = new Uint8Array(N);
      let transparent = false;
      for (let i = 0; i < N; i++) if (d[i * 4 + 3]! < 250) { transparent = true; break; }
      const dist2 = (i: number, c: number[]) => (d[i * 4]! - c[0]!) ** 2 + (d[i * 4 + 1]! - c[1]!) ** 2 + (d[i * 4 + 2]! - c[2]!) ** 2;
      let bg: number[] | null = null;
      if (transparent) { for (let i = 0; i < N; i++) fg[i] = d[i * 4 + 3]! >= 128 ? 1 : 0; }
      else {
        // background: the commonest colour on the border
        const counts = new Map<number, number[]>();
        const add = (i: number) => { const k = (d[i * 4]! >> 4) << 8 | (d[i * 4 + 1]! >> 4) << 4 | d[i * 4 + 2]! >> 4; const e = counts.get(k) ?? [0, 0, 0, 0]; e[0]! += 1; e[1]! += d[i * 4]!; e[2]! += d[i * 4 + 1]!; e[3]! += d[i * 4 + 2]!; counts.set(k, e); };
        for (let x = 0; x < W; x++) { add(x); add((H - 1) * W + x); }
        for (let y = 0; y < H; y++) { add(y * W); add(y * W + W - 1); }
        const top = [...counts.values()].sort((a, b) => b[0]! - a[0]!)[0]!;
        bg = [top[1]! / top[0]!, top[2]! / top[0]!, top[3]! / top[0]!];
        for (let i = 0; i < N; i++) fg[i] = dist2(i, bg) > 45 * 45 ? 1 : 0;
      }
      const fgIdx: number[] = [];
      for (let i = 0; i < N; i++) if (fg[i]) fgIdx.push(i);
      if (fgIdx.length < 16) throw new Error('The picture has no shapes apart from its background.');
      // k-means on a sample of the foreground
      const step = Math.max(1, Math.floor(fgIdx.length / 20000));
      const sample = fgIdx.filter((_, k) => k % step === 0);
      const K = wanted ?? 8;
      const cents: number[][] = [[d[sample[0]! * 4]!, d[sample[0]! * 4 + 1]!, d[sample[0]! * 4 + 2]!]];
      while (cents.length < K) {
        let best = -1, far = -1;
        for (const i of sample) { const m = Math.min(...cents.map(c => dist2(i, c))); if (m > far) { far = m; best = i; } }
        if (far < 1) break;
        cents.push([d[best * 4]!, d[best * 4 + 1]!, d[best * 4 + 2]!]);
      }
      const nearest = (i: number, cs: number[][]) => { let b = 0, bd = Infinity; cs.forEach((c, k) => { const v = dist2(i, c); if (v < bd) { bd = v; b = k; } }); return b; };
      for (let it = 0; it < 12; it++) {
        const acc = cents.map(() => [0, 0, 0, 0]);
        for (const i of sample) { const a = acc[nearest(i, cents)]!; a[0]! += d[i * 4]!; a[1]! += d[i * 4 + 1]!; a[2]! += d[i * 4 + 2]!; a[3]! += 1; }
        acc.forEach((a, k) => { if (a[3]) cents[k] = [a[0]! / a[3]!, a[1]! / a[3]!, a[2]! / a[3]!]; });
      }
      // drop tiny clusters (anti-aliased edges) and merge near-identical ones, unless a count was asked for
      let keep = cents.map((c, k) => ({ c, n: sample.filter(i => nearest(i, cents) === k).length }));
      if (wanted === null) {
        keep = keep.filter(k => k.n >= sample.length * 0.01).sort((a, b) => b.n - a.n);
        const merged: typeof keep = [];
        for (const k of keep) { const m = merged.find(x => Math.hypot(x.c[0]! - k.c[0]!, x.c[1]! - k.c[1]!, x.c[2]! - k.c[2]!) < 40); if (m) m.n += k.n; else merged.push(k); }
        keep = merged;
        // anti-aliased edges: a small colour lying between two others (or the background) is a blend, not a colour
        const total = keep.reduce((t, k) => t + k.n, 0);
        const near = (c: number[], a: number[], b: number[]) => {
          const ab = [b[0]! - a[0]!, b[1]! - a[1]!, b[2]! - a[2]!], ac = [c[0]! - a[0]!, c[1]! - a[1]!, c[2]! - a[2]!];
          const L = ab[0]! ** 2 + ab[1]! ** 2 + ab[2]! ** 2 || 1;
          const t = (ab[0]! * ac[0]! + ab[1]! * ac[1]! + ab[2]! * ac[2]!) / L;
          if (t < 0.1 || t > 0.9) return false;
          return Math.hypot(ac[0]! - t * ab[0]!, ac[1]! - t * ab[1]!, ac[2]! - t * ab[2]!) < 30;
        };
        keep = keep.filter(k => {
          if (k.n > total * 0.08) return true;
          const others = keep.filter(o => o !== k && o.n > k.n).map(o => o.c);
          if (bg) others.push(bg);
          for (let i = 0; i < others.length; i++) for (let j = i + 1; j < others.length; j++) if (near(k.c, others[i]!, others[j]!)) return false;
          return true;
        });
      }
      const cs = keep.map(k => k.c);
      const label = new Int16Array(N).fill(-1);
      for (const i of fgIdx) label[i] = nearest(i, cs);
      const hex = (c: number[]) => '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
      let loopsTotal = 0;
      const paths: string[] = [];
      cs.forEach((c, k) => {
        // directed boundary edges (inside on the right in y-down), linked into loops
        const out = new Map<number, number[]>();
        const key = (x: number, y: number) => y * (W + 1) + x;
        const edge = (a: number, b: number) => { const l = out.get(a); if (l) l.push(b); else out.set(a, [b]); };
        const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < W && y < H && label[y * W + x] === k;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          if (!inside(x, y)) continue;
          if (!inside(x, y - 1)) edge(key(x, y), key(x + 1, y));
          if (!inside(x + 1, y)) edge(key(x + 1, y), key(x + 1, y + 1));
          if (!inside(x, y + 1)) edge(key(x + 1, y + 1), key(x, y + 1));
          if (!inside(x - 1, y)) edge(key(x, y + 1), key(x, y));
        }
        let dstr = '';
        for (const startKey of [...out.keys()]) {
          while (out.get(startKey)?.length) {
            const pts: number[][] = [];
            let cur = startKey;
            do {
              pts.push([cur % (W + 1), Math.floor(cur / (W + 1))]);
              const l = out.get(cur)!;
              const nx = l.pop()!;
              if (!l.length) out.delete(cur);
              cur = nx;
            } while (cur !== startKey && out.has(cur));
            // area filter, then Douglas-Peucker (1 px)
            let area = 0;
            for (let i = 0; i < pts.length; i++) { const a = pts[i]!, b = pts[(i + 1) % pts.length]!; area += a[0]! * b[1]! - b[0]! * a[1]!; }
            if (Math.abs(area / 2) < Math.max(6, N * 0.00004)) continue;
            const simp = (p: number[][]) => {
              const keepPt = new Uint8Array(p.length); keepPt[0] = 1; keepPt[p.length - 1] = 1;
              const stack: [number, number][] = [[0, p.length - 1]];
              while (stack.length) {
                const [a, b] = stack.pop()!;
                let far = 0, fi = -1;
                const [ax, ay] = p[a]!, [bx, by] = p[b]!;
                const len = Math.hypot(bx! - ax!, by! - ay!) || 1;
                for (let i = a + 1; i < b; i++) { const v = Math.abs((bx! - ax!) * (ay! - p[i]![1]!) - (ax! - p[i]![0]!) * (by! - ay!)) / len; if (v > far) { far = v; fi = i; } }
                if (far > 0.6 && fi > 0) { keepPt[fi] = 1; stack.push([a, fi], [fi, b]); }
              }
              return p.filter((_, i) => keepPt[i]);
            };
            // pixel steps -> smooth outline: moving average along the loop, wider when the picture was enlarged
            const R = Math.min(Math.floor((pts.length - 1) / 4), Math.max(2, Math.round(sc * 1.5)));
            const sm = R < 1 ? pts : pts.map((_, i) => {
              let tx = 0, ty = 0;
              for (let k = -R; k <= R; k++) { const q = pts[(i + k + pts.length) % pts.length]!; tx += q[0]!; ty += q[1]!; }
              return [Math.round(tx / (2 * R + 1) * 100) / 100, Math.round(ty / (2 * R + 1) * 100) / 100];
            });
            const half = Math.floor(sm.length / 2);
            const s2 = [...simp(sm.slice(0, half + 1)).slice(0, -1), ...simp([...sm.slice(half), sm[0]!]).slice(0, -1)];
            if (s2.length < 3) continue;
            dstr += 'M' + s2.map(q => `${q[0]} ${q[1]}`).join('L') + 'Z';
            loopsTotal++;
          }
        }
        if (dstr) paths.push(`<path id="colour ${k + 1} ${hex(c)}" fill="${hex(c)}" fill-rule="evenodd" d="${dstr}"/>`);
      });
      return {
        svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}">${paths.join('')}</svg>`,
        note: `picture traced: ${cs.length} colour(s) (${cs.map(hex).join(', ')}), ${loopsTotal} outline(s), background ${transparent ? 'transparent pixels' : hex(bg!)} left out${loopsTotal > 400 ? '; many outlines: this looks like a photo or a detailed picture, which logo tracing does not suit (try picture relief)' : ''}`,
      };
    }
    try {
      const THREE: any = await import('three' as string);
      const imp = (p: string) => import(`three/addons/${p}` as string);
      const missing = new Set<string>();
      THREE.DefaultLoadingManager.onError = (u: string) => missing.add(decodeURIComponent(u.split('/').pop() || u));
      const { TGALoader } = await imp('loaders/TGALoader.js');
      THREE.DefaultLoadingManager.addHandler(/\.tga$/i, new TGALoader());
      const std = (o: any = {}) => new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.6, ...o });
      let root: any;
      let animations: any[] = [];
      if (ext === '.fbx') {
        const { FBXLoader } = await imp('loaders/FBXLoader.js');
        root = await new FBXLoader().loadAsync(url);
        animations = root.animations ?? [];
      } else if (ext === '.obj') {
        const { OBJLoader } = await imp('loaders/OBJLoader.js');
        const loader = new OBJLoader();
        if (mtl) {
          const { MTLLoader } = await imp('loaders/MTLLoader.js');
          const m = await new MTLLoader().loadAsync(url.replace(/[^/]*$/, encodeURIComponent(mtl)));
          m.preload();
          loader.setMaterials(m);
          notes.push(`materials from ${mtl}`);
        }
        root = await loader.loadAsync(url);
      } else if (ext === '.stl' || ext === '.ply') {
        const { STLLoader } = await imp('loaders/STLLoader.js');
        const { PLYLoader } = await imp('loaders/PLYLoader.js');
        const g = await (ext === '.stl' ? new STLLoader() : new PLYLoader()).loadAsync(url);
        const colors = !!g.attributes.color;
        const faces = g.index ? g.index.count : g.attributes.position.count;
        if (!g.index && ext === '.ply' && faces % 3 !== 0) {
          root = new THREE.Points(g, new THREE.PointsMaterial({ size: 0.01, vertexColors: colors }));
          notes.push('point cloud (no faces)');
        } else {
          if (!g.attributes.normal) g.computeVertexNormals();
          root = new THREE.Mesh(g, std(colors ? { color: 0xffffff, vertexColors: true } : {}));
        }
        root.name = title;
      } else if (ext === '.dae') {
        const { ColladaLoader } = await imp('loaders/ColladaLoader.js');
        const c = await new ColladaLoader().loadAsync(url);
        root = c.scene;
        animations = c.scene.animations ?? c.animations ?? [];
      } else if (ext === '.3ds') {
        const { TDSLoader } = await imp('loaders/TDSLoader.js');
        root = await new TDSLoader().loadAsync(url);
      } else if (ext === '.wrl') {
        const { VRMLLoader } = await imp('loaders/VRMLLoader.js');
        root = await new VRMLLoader().loadAsync(url);
      } else if (ext === '.3mf') {
        const { ThreeMFLoader } = await imp('loaders/3MFLoader.js');
        root = await new ThreeMFLoader().loadAsync(url);
      } else if (ext === '.usdz' || ext === '.usd' || ext === '.usda' || ext === '.usdc') {
        const { USDLoader } = await imp('loaders/USDLoader.js');
        root = await new USDLoader().loadAsync(url);
        notes.push('three.js reads part of USD (meshes, basic materials); Blender reads all of it');
      } else if (pictures.includes(ext) && svg.picture === 'relief') {
        const bmp = await createImageBitmap(await (await fetch(url)).blob());
        const steps = svg.detail;
        const sx = bmp.width >= bmp.height ? steps : Math.max(2, Math.round(steps * bmp.width / bmp.height));
        const sy = bmp.width >= bmp.height ? Math.max(2, Math.round(steps * bmp.height / bmp.width)) : steps;
        const c = new OffscreenCanvas(sx + 1, sy + 1);
        const g = c.getContext('2d', { willReadFrequently: true })!;
        g.drawImage(bmp, 0, 0, sx + 1, sy + 1);
        const px = g.getImageData(0, 0, sx + 1, sy + 1).data;
        const w = svg.width, h = svg.width * bmp.height / bmp.width;
        const geo = new THREE.PlaneGeometry(w, h, sx, sy);
        const pos = geo.attributes.position;
        let lo = 1, hi = 0;
        const cols = sx + 1, rows = sy + 1;
        const lum = new Float32Array(cols * rows);
        for (let i = 0; i < lum.length; i++) { const k = i * 4; lum[i] = ((0.2126 * px[k]! + 0.7152 * px[k + 1]! + 0.0722 * px[k + 2]!) / 255) * (px[k + 3]! / 255); }
        // light 3x3 smoothing: removes the terraces of 8-bit greys
        for (let i = 0; i < pos.count; i++) {
          const x = i % cols, y = Math.floor(i / cols);
          let t = 0, n = 0;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < cols && yy < rows) { t += lum[yy * cols + xx]!; n++; } }
          const v = t / n;
          lo = Math.min(lo, v); hi = Math.max(hi, v);
          pos.setZ(i, v * svg.depth);
        }
        geo.translate(0, h / 2, 0);
        geo.computeVertexNormals();
        const tc = new OffscreenCanvas(Math.min(2048, bmp.width), Math.min(2048, bmp.height) * Math.min(1, 2048 / bmp.width) | 0 || 1);
        tc.getContext('2d')!.drawImage(bmp, 0, 0, tc.width, tc.height);
        const tex = new THREE.CanvasTexture(tc as any);
        tex.colorSpace = THREE.SRGBColorSpace;
        root = new THREE.Mesh(geo, std({ color: 0xffffff, map: tex, roughness: 0.7, name: 'relief' }));
        root.name = title;
        notes.push(`relief ${sx} x ${sy} steps (${2 * sx * sy} triangles), ${svg.width} m wide, up to ${svg.depth} m high: bright = high, dark = low${hi - lo < 0.05 ? '; the picture is almost flat in brightness, so the relief is too' : ''}; the picture is kept as its colour texture`);
      } else if (ext === '.svg' || pictures.includes(ext)) {
        const { SVGLoader } = await imp('loaders/SVGLoader.js');
        let svgText: string;
        if (ext === '.svg') svgText = await (await fetch(url)).text();
        else {
          const t = await traceLogo(url, svg.colors);
          svgText = t.svg;
          notes.push(t.note);
        }
        const data = new SVGLoader().parse(svgText);
        const items: { shapes: any[]; color: any; opacity: number; name: string }[] = [];
        let strokes = 0;
        data.paths.forEach((p: any, i: number) => {
          const style = p.userData?.style ?? {};
          if (style.fill === 'none' || style.fill === 'transparent') { if (style.stroke && style.stroke !== 'none') strokes++; return; }
          const shapes = SVGLoader.createShapes(p);
          const area = shapes.reduce((t: number, sh: any) => t + Math.abs(THREE.ShapeUtils.area(sh.getPoints())), 0);
          if (!shapes.length || area < 1e-6) { if (style.stroke && style.stroke !== 'none') strokes++; return; }
          items.push({ shapes, color: p.color, opacity: style.fillOpacity ?? 1, name: p.userData?.node?.id || `shape ${i + 1}` });
        });
        if (!items.length) throw new Error(`The SVG has no filled shapes${strokes ? ` (${strokes} outline-only path(s): use "Outline stroke" in Figma or Illustrator first)` : ''}.`);
        const box = new THREE.Box2();
        for (const it of items) for (const s of it.shapes) for (const pt of s.getPoints()) box.expandByPoint(pt);
        const w = box.max.x - box.min.x || 1;
        const scale = svg.width / w;
        const group = new THREE.Group();
        group.name = title;
        const mats = new Map<string, any>();
        for (const it of items) {
          const key = `${it.color.getHexString()}-${it.opacity}`;
          if (!mats.has(key)) mats.set(key, std({ color: it.color, roughness: 0.45, transparent: it.opacity < 1, opacity: it.opacity, name: `#${it.color.getHexString()}` }));
          const geo = new THREE.ExtrudeGeometry(it.shapes, { depth: svg.depth / scale, bevelEnabled: false, curveSegments: 12 });
          const mesh = new THREE.Mesh(geo, mats.get(key));
          mesh.name = it.name;
          group.add(mesh);
        }
        // SVG y points down: turn it upright (rotation keeps faces outward), stand it on y=0, centre x and z
        group.scale.setScalar(scale);
        group.rotation.x = Math.PI;
        group.position.set(-(box.min.x + box.max.x) / 2 * scale, box.max.y * scale, svg.depth / 2);
        root = new THREE.Group();
        root.name = title;
        root.add(group);
        notes.push(`${items.length} filled shape(s) extruded, ${mats.size} colour(s), ${svg.width} m wide, ${svg.depth} m thick${strokes ? `; ${strokes} outline-only path(s) skipped (use "Outline stroke" in Figma or Illustrator to include them)` : ''}`);
      }
      // wait for textures the loader started
      const pending: Promise<void>[] = [];
      root.traverse((o: any) => {
        for (const m of [].concat(o.material ?? [])) {
          for (const v of Object.values<any>(m)) {
            const img = v && v.isTexture ? v.image : null;
            if (img && img instanceof HTMLImageElement && !img.complete) pending.push(new Promise(r => { img.addEventListener('load', () => r()); img.addEventListener('error', () => r()); }));
          }
        }
      });
      await Promise.race([Promise.all(pending), new Promise(r => setTimeout(r, 20000))]);
      if (missing.size) notes.push(`missing file(s), left out: ${[...missing].slice(0, 8).join(', ')}${missing.size > 8 ? ` and ${missing.size - 8} more` : ''}`);
      const { GLTFExporter } = await imp('exporters/GLTFExporter.js');
      const glb: ArrayBuffer = await new GLTFExporter().parseAsync(root, { binary: true, animations, onlyVisible: false });
      const buf = new Uint8Array(glb);
      let bin = '';
      for (let k = 0; k < buf.length; k += 0x8000) bin += String.fromCharCode(...buf.subarray(k, k + 0x8000));
      if (animations.length) notes.push(`${animations.length} animation(s) kept`);
      return { b64: btoa(bin), notes };
    } catch (e) {
      return { error: String((e as Error)?.message ?? e), notes };
    }
  }, [`${FILES}${encodeURIComponent(name)}`, ext, mtl ?? null, svg, base] as const));
}

function outPath(file: string, out: string | undefined, suffix: string): string {
  const o = path.resolve(out ?? path.join(path.dirname(file), `${path.basename(file, path.extname(file))}${suffix}.glb`));
  if (!/\.glb$/i.test(o)) throw new Error('out must end in .glb');
  if (fs.existsSync(o)) throw new Error(`Nothing was written: ${rel(o)} already exists. Pass another out.`);
  return o;
}

function needFile(file: string | undefined, action: string): string {
  if (!file) throw new Error(`${action} needs file.`);
  const f = path.resolve(file);
  if (!fs.existsSync(f)) throw new Error(`File not found: ${file}`);
  return f;
}

async function checkLine(file: string): Promise<{ line: string; ok: boolean }> {
  const r = await loadsInThree(file);
  return r.ok
    ? { ok: true, line: `three.js: loads with GLTFLoader (${r.meshes} mesh(es), ${r.triangles} triangles, ${r.animations} animation(s))` }
    : { ok: false, line: `three.js: FAILED to load: ${r.error}` };
}

const dracoSnippet = (v: string) => [
  'load it with the Draco decoder (offline: copy node_modules/three/examples/jsm/libs/draco/gltf/ into your public folder and use that path):',
  `  import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';`,
  `  import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';`,
  `  const loader = new GLTFLoader().setDRACOLoader(new DRACOLoader().setDecoderPath('https://unpkg.com/three@${v}/examples/jsm/libs/draco/gltf/'));`,
];

export const assetsTool = defineTool({
  name: 'assets',
  title: 'Find, check, convert and shrink 3D assets',
  description: 'Your own files to .glb: FBX, OBJ, STL, PLY, USD, Collada and Blender files, SVG logos, PNG/JPG pictures (flat-colour logo tracing, or brightness relief) and, on macOS, a folder of photos around an object (Apple Object Capture); model reports (size, triangles, textures, animations, Rapier colliders, phone weight, whether three.js loads it); optimization (Draco, WebP, texture size). When code is not enough: free CC0 HDRIs, textures and models (Poly Haven, ambientCG) with CREDITS.md. Only search and download use the internet.',
  input: assetsInput,
  positional: 'action',
  readOnly: false,
  openWorld: true,
  async run(args) {
    const action = args.action;

    if (action === 'search') {
      const q = words(args.query ?? '');
      const types: AssetType[] = args.type ? [args.type] : ['model', 'hdri', 'texture'];
      const source = args.source ?? 'all';
      const limit = args.limit ?? 8;
      const notes: string[] = [];
      const parts = await Promise.all([
        source !== 'ambientcg' ? searchPolyhaven(q, types).catch(e => { notes.push(`Poly Haven: ${(e as Error).message}`); return [] as Hit[]; }) : [],
        source !== 'polyhaven' ? searchAmbientcg(q, types.filter(t => t !== 'model' || source === 'ambientcg')).catch(e => { notes.push(`ambientCG: ${(e as Error).message}`); return [] as Hit[]; }) : [],
      ]);
      // take the sources in turn, each in its own order of relevance
      const lists = parts.map(l => [...l].sort((a, b) => b.score - a.score)).filter(l => l.length);
      const hits = lists.flat();
      const top: Hit[] = [];
      for (let i = 0; top.length < limit && lists.some(l => i < l.length); i++) for (const l of lists) if (l[i] && top.length < limit) top.push(l[i]!);
      if (notes.length && !top.length) throw new Error(notes.join(' '));
      const lines = [`${hits.length} CC0 result(s) for "${args.query ?? ''}"${args.type ? ` (${args.type})` : ''}${hits.length > top.length ? `, best ${top.length}` : ''}:`];
      for (const h of top) lines.push(`- ${h.id}  "${h.name}"  ${h.type}${h.detail ? ` · ${h.detail}` : ''} · by ${h.by} · ${h.page}`);
      if (!top.length) lines.push('nothing found: try fewer or more general words (e.g. "chair", "wood", "sky").');
      else lines.push(`next: assets download with id "${top[0]!.id}" (resolution 1k is best for the web).`);
      lines.push(...notes);
      return { text: lines.join('\n'), json: { results: top } };
    }

    if (action === 'download') {
      if (!args.id) throw new Error('download needs id, e.g. "polyhaven:arm_chair_01" (from assets search).');
      const m = args.id.match(/^(polyhaven|ambientcg):(.+)$/i);
      if (!m) throw new Error('id must start with polyhaven: or ambientcg: (as assets search prints it).');
      const dir = path.resolve(args.dir ?? 'assets');
      const res = args.resolution ?? '1k';
      const maxMB = args.maxMB ?? 300;
      const d = m[1]!.toLowerCase() === 'polyhaven' ? await downloadPolyhaven(m[2]!, res, dir, maxMB) : await downloadAmbientcg(m[2]!, res, dir, maxMB);
      const credited = addCredit(dir, d);
      const size = d.files.reduce((t, f) => t + (fs.existsSync(f) ? fs.statSync(f).size : 0), 0);
      const lines = [`${d.notes.includes('Already downloaded; nothing changed.') ? 'already downloaded' : 'downloaded'} "${d.name}" (${d.type}, CC0 1.0, by ${d.by}) · ${d.files.length} file(s) · ${mb(size)}`];
      lines.push(`main file: ${rel(d.main)}`);
      if (d.files.length > 1) lines.push(`files: ${d.files.slice(0, 8).map(f => rel(f)).join(', ')}${d.files.length > 8 ? ` and ${d.files.length - 8} more` : ''}`);
      lines.push(`${credited ? 'added to' : 'already in'} ${rel(path.join(dir, 'CREDITS.md'))} · source ${d.page}`);
      lines.push(...d.notes);
      let stats: Stats | undefined;
      if (/\.(glb|gltf)$/i.test(d.main)) {
        stats = await inspectModel(d.main);
        lines.push(...formatStats(stats).slice(1));
      }
      lines.push(...usage(d));
      return { text: lines.join('\n'), json: { ...d, bytes: size, stats } };
    }

    if (action === 'inspect') {
      const file = needFile(args.file, 'inspect');
      const ext = path.extname(file).toLowerCase();
      if (ext !== '.glb' && ext !== '.gltf') throw new Error(`inspect reads .glb and .gltf. Run assets convert on this ${ext} file first.`);
      let s: Stats;
      try { s = await inspectModel(file); } catch (e) { return { ok: false, text: `model  ${rel(file)}\nFAIL: not a valid glTF file: ${(e as Error).message}` }; }
      const check = await checkLine(file);
      return { ok: check.ok, text: [...formatStats(s), check.line].join('\n'), json: { ...s, loads: check.ok } };
    }

    if (action === 'convert') {
      const file = needFile(args.file, 'convert');
      const folder = fs.statSync(file).isDirectory();
      let src = file;
      let ext = folder ? '.usdz' : path.extname(file).toLowerCase();
      if (ext === '.glb') throw new Error('This is already a .glb. Use assets inspect or optimize.');
      const out = outPath(file, args.out, '');
      const notes: string[] = [];
      let how = '';
      if (folder) {
        // photos around an object -> Object Capture (macOS) -> .usdz -> .glb below
        const photos = fs.readdirSync(file).filter(f => PHOTO_EXT.test(f));
        if (!photos.length) throw new Error(`${rel(file)} has no photos (.jpg, .png, .heic). For photos to 3D, give a folder of 20 to 200 photos taken all around one object.`);
        if (photos.length < 20) notes.push(`only ${photos.length} photo(s): Object Capture works best with 20 to 200, taken all around the object with plenty of overlap.`);
        const cap = await objectCapture(file, args.quality ?? 'reduced');
        if (!cap.ok) throw new Error(cap.message);
        src = cap.usdz!;
        how = `${photos.length} photos → 3D with Apple Object Capture (${args.quality ?? 'reduced'} detail, ${cap.seconds} s)${cap.skipped ? `, ${cap.skipped} photo(s) could not be used` : ''}`;
        notes.push('size: photos without depth data do not give the real size, so scale the model to the size you need.');
      }
      if (ext === '.gltf') {
        const io = await gltfIO();
        fs.writeFileSync(out, await io.writeBinary(await io.read(file)));
        how = 'packed into one .glb (buffers and textures inside)';
      } else {
        const engine = args.engine ?? 'auto';
        const blender = ext !== '.svg' && engine !== 'browser' && BLENDER_FORMATS.includes(ext) ? findBlender() : null;
        const named = folder ? 'the captured model' : path.basename(file);
        const step = (h: string) => { how = how ? `${how}; ${h}` : h; };
        if (engine === 'blender' && !blender) throw new Error(ext === '.svg' ? 'SVG is converted in the browser; leave engine out.' : `Blender was not found${BLENDER_FORMATS.includes(ext) ? '' : ` and it does not read ${ext} here`}. Leave engine out to use three.js loaders, or set THREEPILOT_BLENDER to blender's path.`);
        if (blender) {
          const r = await blenderToGlb(blender.path, src, out);
          if (!r.ok) throw new Error(`Blender ${blender.version} could not convert ${named}: ${r.message}`);
          step(`converted with Blender ${blender.version}`);
        } else {
          if (!BROWSER_FORMATS.includes(ext)) throw new Error(`${ext} needs Blender, which was not found. Install Blender (free), set THREEPILOT_BLENDER, or export .glb from your 3D app.`);
          const r = await convertInBrowser(src, ext, { width: args.width ?? 1, depth: args.depth ?? 0.1, picture: args.picture ?? 'logo', colors: args.colors ?? null, detail: args.detail ?? 200 });
          if (r.error || !r.b64) throw new Error(`three.js could not read ${named}: ${r.error}${BLENDER_FORMATS.includes(ext) ? ' (Blender, if installed, reads more files)' : ''}`);
          fs.writeFileSync(out, Buffer.from(r.b64, 'base64'));
          step(`converted with three.js loaders${BLENDER_FORMATS.includes(ext) && engine === 'auto' && !folder ? ' (Blender not found; it reads FBX and USD more completely)' : ''}`);
          if (!folder) notes.push(...r.notes);
        }
      }
      const s = await inspectModel(out);
      const check = await checkLine(out);
      if (folder) fs.rmSync(src, { force: true });
      const lines = [`converted ${rel(file)} → ${rel(out)} · ${how}`, ...notes, ...formatStats(s).slice(1), check.line];
      if (folder && s.textures.some(t => t.mime === 'PNG')) lines.push('next: assets optimize turns the PNG textures into WebP for a much smaller file.');
      return { ok: check.ok, text: lines.join('\n'), json: { out, stats: s, loads: check.ok } };
    }

    // optimize
    const file = needFile(args.file, 'optimize');
    if (!/\.(glb|gltf)$/i.test(file)) throw new Error('optimize works on .glb and .gltf. Run assets convert first.');
    const out = outPath(file, args.out, '-optimized');
    const r = await optimizeModel(file, out, { textureSize: args.textureSize ?? 2048, textures: args.textures ?? 'webp', geometry: args.geometry ?? 'draco' });
    const total = (s: Stats) => s.bytes + s.external.reduce((t, f) => t + f.bytes, 0);
    const b = total(r.before), a = total(r.after);
    const texB = r.before.textures.reduce((t, x) => t + x.bytes, 0), texA = r.after.textures.reduce((t, x) => t + x.bytes, 0);
    const gpuB = r.before.textures.reduce((t, x) => t + x.gpuBytes, 0), gpuA = r.after.textures.reduce((t, x) => t + x.gpuBytes, 0);
    const check = await checkLine(out);
    const lines = [`optimized ${rel(file)} → ${rel(out)}`];
    lines.push(`size: ${mb(b)} → ${mb(a)} (${a < b ? `${Math.round((1 - a / b) * 100)}% smaller` : 'not smaller: the model was already compact'})`);
    if (r.before.textures.length) lines.push(`textures: ${mb(texB)} → ${mb(texA)} in the file · GPU about ${mb(gpuB)} → ${mb(gpuA)} · largest now ${r.after.textures.map(t => t.size).sort((x, y) => Number(y.split('x')[0]) - Number(x.split('x')[0]))[0] ?? '-'}`);
    lines.push(`geometry: ${r.after.triangles} triangles (unchanged; compression does not remove detail)${args.geometry === 'none' ? '' : ' · Draco'}`);
    lines.push(...r.notes);
    if (r.after.triangles > 500000) lines.push('still many triangles for phones: simplify the model in Blender (Decimate modifier) to go further.');
    lines.push(check.line);
    if (r.after.required.includes('KHR_draco_mesh_compression')) lines.push(...dracoSnippet(projectThree().version));
    return { ok: check.ok, text: lines.join('\n'), json: { out, before: r.before, after: r.after, loads: check.ok } };
  },
});
