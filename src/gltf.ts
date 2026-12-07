import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { NodeIO, ImageUtils, Logger, type Document } from '@gltf-transform/core';
import { ALL_EXTENSIONS, KHRDracoMeshCompression, EXTTextureWebP } from '@gltf-transform/extensions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import { browserJob, FILES } from './browserjob.js';
import { threeVersion } from './paths.js';
import { BUDGETS } from './perf.js';

const require = createRequire(import.meta.url);
let ioPromise: Promise<NodeIO> | null = null;

/** glTF reader/writer that knows every Khronos extension, Draco and Meshopt. */
export function gltfIO(): Promise<NodeIO> {
  ioPromise ??= (async () => {
    const draco3d = require('draco3dgltf');
    await MeshoptDecoder.ready;
    await MeshoptEncoder.ready;
    return new NodeIO().setLogger(new Logger(Logger.Verbosity.ERROR)).registerExtensions(ALL_EXTENSIONS).registerDependencies({
      'draco3d.decoder': await draco3d.createDecoderModule(),
      'draco3d.encoder': await draco3d.createEncoderModule(),
      'meshopt.decoder': MeshoptDecoder,
      'meshopt.encoder': MeshoptEncoder,
    });
  })();
  return ioPromise;
}

const mb = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(n >= 100 * 1048576 ? 0 : 1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const big = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} M` : n >= 1e4 ? `${Math.round(n / 1e3)} k` : String(n));
const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** Files a .gltf refers to (buffers and images next to it), with sizes. */
function externalFiles(file: string): { uri: string; bytes: number }[] {
  if (!/\.gltf$/i.test(file)) return [];
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    const uris = [...(json.buffers ?? []), ...(json.images ?? [])].map((x: any) => x.uri).filter((u: any) => typeof u === 'string' && !u.startsWith('data:'));
    return uris.map(u => { const p = path.join(path.dirname(file), decodeURIComponent(u)); return { uri: u, bytes: fs.existsSync(p) ? fs.statSync(p).size : 0 }; });
  } catch { return []; }
}

function mul(a: number[], b: number[]): number[] {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r]! * b[c * 4 + k]!;
  return o;
}
const apply = (m: number[], x: number, y: number, z: number) => [m[0]! * x + m[4]! * y + m[8]! * z + m[12]!, m[1]! * x + m[5]! * y + m[9]! * z + m[13]!, m[2]! * x + m[6]! * y + m[10]! * z + m[14]!];

export interface Stats {
  file: string; bytes: number; external: { uri: string; bytes: number }[];
  meshes: number; primitives: number; triangles: number; vertices: number;
  materials: { name: string; maps: string[] }[];
  textures: { name: string; mime: string; size: string; bytes: number; gpuBytes: number; normal: boolean }[];
  animations: { name: string; seconds: number; channels: number }[];
  skins: number; joints: number; morphTargets: number;
  extensions: string[]; required: string[];
  bounds: { min: number[]; max: number[] } | null;
  colliders: { name: string; shape: 'cuboid'; halfExtents: number[]; translation: number[] }[];
}

export function stats(doc: Document, file: string): Stats {
  const root = doc.getRoot();
  let triangles = 0, vertices = 0, primitives = 0, morphTargets = 0;
  for (const mesh of root.listMeshes()) {
    for (const p of mesh.listPrimitives()) {
      primitives++;
      const pos = p.getAttribute('POSITION');
      const n = p.getIndices()?.getCount() ?? pos?.getCount() ?? 0;
      vertices += pos?.getCount() ?? 0;
      const mode = p.getMode();
      triangles += mode === 4 ? Math.floor(n / 3) : mode === 5 || mode === 6 ? Math.max(0, n - 2) : 0;
      morphTargets = Math.max(morphTargets, p.listTargets().length);
    }
  }
  const normalTex = new Set(root.listMaterials().map(m => m.getNormalTexture()).filter(Boolean));
  const textures = root.listTextures().map(t => {
    const img = t.getImage();
    const mime = t.getMimeType();
    const size = img ? ImageUtils.getSize(img, mime) : null;
    return {
      name: t.getURI() || t.getName() || '(embedded)', mime: mime.replace('image/', '').toUpperCase(), size: size ? `${size[0]}x${size[1]}` : '?',
      bytes: img?.byteLength ?? 0, gpuBytes: img ? ImageUtils.getVRAMByteLength(img, mime) ?? 0 : 0, normal: normalTex.has(t),
    };
  });
  const materials = root.listMaterials().map(m => ({
    name: m.getName() || '(unnamed)',
    maps: [['baseColor', m.getBaseColorTexture()], ['normal', m.getNormalTexture()], ['metallicRoughness', m.getMetallicRoughnessTexture()], ['occlusion', m.getOcclusionTexture()], ['emissive', m.getEmissiveTexture()]]
      .filter(([, t]) => t).map(([n]) => n as string),
  }));
  const animations = root.listAnimations().map(a => {
    let seconds = 0;
    for (const s of a.listSamplers()) seconds = Math.max(seconds, s.getInput()?.getMax([])[0] ?? 0);
    return { name: a.getName() || '(unnamed)', seconds: r3(seconds), channels: a.listChannels().length };
  });
  // world-space boxes per mesh node: model size and physics colliders
  let bmin = [Infinity, Infinity, Infinity], bmax = [-Infinity, -Infinity, -Infinity];
  const colliders: Stats['colliders'] = [];
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  const visit = (node: any, parent: number[]) => {
    const world = mul(parent, node.getMatrix());
    const mesh = node.getMesh();
    if (mesh) {
      let nmin = [Infinity, Infinity, Infinity], nmax = [-Infinity, -Infinity, -Infinity];
      for (const p of mesh.listPrimitives()) {
        const pos = p.getAttribute('POSITION');
        if (!pos) continue;
        const lo = pos.getMinNormalized([]), hi = pos.getMaxNormalized([]);
        for (const x of [lo[0], hi[0]]) for (const y of [lo[1], hi[1]]) for (const z of [lo[2], hi[2]]) {
          const w = apply(world, x, y, z);
          for (let i = 0; i < 3; i++) { nmin[i] = Math.min(nmin[i]!, w[i]!); nmax[i] = Math.max(nmax[i]!, w[i]!); }
        }
      }
      if (Number.isFinite(nmin[0])) {
        for (let i = 0; i < 3; i++) { bmin[i] = Math.min(bmin[i]!, nmin[i]!); bmax[i] = Math.max(bmax[i]!, nmax[i]!); }
        colliders.push({ name: node.getName() || mesh.getName() || `mesh ${colliders.length + 1}`, shape: 'cuboid', halfExtents: [0, 1, 2].map(i => r3((nmax[i]! - nmin[i]!) / 2)), translation: [0, 1, 2].map(i => r3((nmax[i]! + nmin[i]!) / 2)) });
      }
    }
    for (const c of node.listChildren()) visit(c, world);
  };
  const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  if (scene) for (const n of scene.listChildren()) visit(n, I);
  const skins = root.listSkins();
  return {
    file, bytes: fs.existsSync(file) ? fs.statSync(file).size : 0, external: externalFiles(file),
    meshes: root.listMeshes().length, primitives, triangles, vertices, materials, textures, animations,
    skins: skins.length, joints: skins.reduce((t, s) => t + s.listJoints().length, 0), morphTargets,
    extensions: root.listExtensionsUsed().map(e => e.extensionName), required: root.listExtensionsRequired().map(e => e.extensionName),
    bounds: Number.isFinite(bmin[0]) ? { min: bmin.map(r3), max: bmax.map(r3) } : null, colliders,
  };
}

export function formatStats(s: Stats, cwd = process.cwd()): string[] {
  const rel = (f: string) => { const r = path.relative(cwd, f); return !r || r.startsWith('..') ? f : r; };
  const total = s.bytes + s.external.reduce((t, f) => t + f.bytes, 0);
  const lines = [`model  ${rel(s.file)} · ${mb(total)}${s.external.length ? ` (${mb(s.bytes)} + ${s.external.length} file(s))` : ''}`];
  lines.push(`geometry: ${s.meshes} mesh(es), ${s.primitives} part(s), ${big(s.triangles)} triangles, ${big(s.vertices)} vertices${s.morphTargets ? ` · ${s.morphTargets} morph target(s)` : ''}`);
  lines.push(`rig and motion: ${s.skins ? `rigged (${s.skins} skin(s), ${s.joints} bones)` : 'not rigged'} · ${s.animations.length ? s.animations.map(a => `"${a.name}" ${a.seconds} s`).slice(0, 8).join(', ') + (s.animations.length > 8 ? `, ...${s.animations.length - 8} more` : '') : 'no animations'}`);
  if (s.bounds) {
    const size = [0, 1, 2].map(i => r3(s.bounds!.max[i]! - s.bounds!.min[i]!));
    const center = [0, 1, 2].map(i => r3((s.bounds!.max[i]! + s.bounds!.min[i]!) / 2));
    const tall = Math.max(...size);
    const unit = tall > 50 ? ' · very large for meters: probably centimeters (scale 0.01) or millimeters (scale 0.001, usual for STL and CAD)' : tall < 0.05 ? ' · very small: check the units (glTF uses meters)' : '';
    lines.push(`size: ${size.join(' x ')} (glTF units are meters) · center (${center.join(', ')}) · lowest point y ${s.bounds.min[1]}${unit}`);
  }
  if (s.materials.length) lines.push(`materials: ${s.materials.slice(0, 6).map(m => `"${m.name}"${m.maps.length ? ` (${m.maps.join(', ')})` : ''}`).join(' · ')}${s.materials.length > 6 ? ` · ...${s.materials.length - 6} more` : ''}`);
  if (s.textures.length) {
    const gpu = s.textures.reduce((t, x) => t + x.gpuBytes, 0);
    lines.push(`textures: ${s.textures.length} · ${mb(s.textures.reduce((t, x) => t + x.bytes, 0))} in the file · about ${mb(gpu)} on the GPU`);
    for (const t of [...s.textures].sort((a, b) => b.gpuBytes - a.gpuBytes).slice(0, 5)) lines.push(`- ${t.name} ${t.size} ${t.mime} · ${mb(t.bytes)}${t.normal ? ' · normal map' : ''}`);
  }
  const compression = [s.extensions.includes('KHR_draco_mesh_compression') ? 'Draco geometry' : '', s.extensions.includes('EXT_meshopt_compression') ? 'Meshopt geometry' : '', s.extensions.includes('EXT_texture_webp') ? 'WebP textures' : '', s.extensions.includes('KHR_texture_basisu') ? 'KTX2 textures' : ''].filter(Boolean);
  lines.push(`compression: ${compression.length ? compression.join(', ') : 'none'}${s.extensions.length ? ` · extensions: ${s.extensions.join(', ')}` : ''}`);
  const loaderNeeds = [s.required.includes('KHR_draco_mesh_compression') ? 'DRACOLoader (gltfLoader.setDRACOLoader)' : '', s.required.includes('EXT_meshopt_compression') ? 'MeshoptDecoder (gltfLoader.setMeshoptDecoder)' : '', s.required.includes('KHR_texture_basisu') ? 'KTX2Loader (gltfLoader.setKTX2Loader)' : ''].filter(Boolean);
  if (loaderNeeds.length) lines.push(`to load it in three.js: GLTFLoader with ${loaderNeeds.join(' and ')}`);
  // web weight against the phone rules of thumb
  const phone = BUDGETS.phone;
  const heavy: string[] = [];
  if (total > phone.downloadMB * 1048576) heavy.push(`${mb(total)} download (phone rule of thumb ${phone.downloadMB} MB)`);
  if (s.triangles > phone.triangles) heavy.push(`${big(s.triangles)} triangles (phone rule of thumb ${big(phone.triangles)})`);
  const bigTex = s.textures.filter(t => Number(t.size.split('x')[0]) > 2048 || Number(t.size.split('x')[1]) > 2048);
  if (bigTex.length) heavy.push(`${bigTex.length} texture(s) larger than 2048 px`);
  if (heavy.length) lines.push(`for the web: heavy on phones: ${heavy.join(', ')}. Run assets optimize${s.triangles > phone.triangles ? '; triangles only go down by simplifying the model in Blender' : ''}.`);
  else lines.push('for the web: light enough for phones (rules of thumb).');
  if (s.colliders.length) {
    lines.push(`colliders (Rapier cuboids, world units; RAPIER.ColliderDesc.cuboid(...halfExtents).setTranslation(...translation)):`);
    if (s.bounds) lines.push(`- whole model: halfExtents [${[0, 1, 2].map(i => r3((s.bounds!.max[i]! - s.bounds!.min[i]!) / 2)).join(', ')}] translation [${[0, 1, 2].map(i => r3((s.bounds!.max[i]! + s.bounds!.min[i]!) / 2)).join(', ')}]`);
    for (const c of s.colliders.slice(0, 8)) lines.push(`- "${c.name}": halfExtents [${c.halfExtents.join(', ')}] translation [${c.translation.join(', ')}]`);
    if (s.colliders.length > 8) lines.push(`- ...${s.colliders.length - 8} more in --json`);
  }
  return lines;
}

export async function inspectModel(file: string): Promise<Stats> {
  const io = await gltfIO();
  return stats(await io.read(file), file);
}

/** Loads a .glb in three.js (GLTFLoader + Draco + Meshopt decoders, all offline) and counts what arrived. */
export async function loadsInThree(file: string): Promise<{ ok: boolean; meshes?: number; triangles?: number; animations?: number; error?: string }> {
  const v = threeVersion();
  const name = path.basename(file);
  const files: Record<string, string> = { [name]: file };
  for (const f of externalFiles(file)) files[decodeURIComponent(f.uri)] = path.join(path.dirname(file), decodeURIComponent(f.uri));
  return browserJob(files, page => page.evaluate(async ([url, v]) => {
    try {
      const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js' as string);
      const { DRACOLoader } = await import('three/addons/loaders/DRACOLoader.js' as string);
      const { MeshoptDecoder } = await import('three/addons/libs/meshopt_decoder.module.js' as string);
      const draco = new DRACOLoader().setDecoderPath(`https://unpkg.com/three@${v}/examples/jsm/libs/draco/gltf/`);
      const loader = new GLTFLoader().setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder);
      const gltf: any = await loader.loadAsync(url);
      let meshes = 0, triangles = 0;
      gltf.scene.traverse((o: any) => {
        if (!o.isMesh) return;
        meshes++;
        const g = o.geometry;
        triangles += Math.floor((g.index ? g.index.count : g.attributes.position.count) / 3);
      });
      draco.dispose();
      return { ok: true, meshes, triangles, animations: gltf.animations.length };
    } catch (e) {
      return { ok: false, error: String((e as Error)?.message ?? e) };
    }
  }, [`${FILES}${encodeURIComponent(name)}`, v] as const));
}

/** Gives triangle parts without an index one, merging identical vertices (Draco skips unindexed parts). */
function addIndices(doc: Document): number {
  const root = doc.getRoot();
  let n = 0;
  for (const mesh of root.listMeshes()) for (const p of mesh.listPrimitives()) {
    if (p.getIndices() || p.getMode() !== 4 || p.listTargets().length) continue;
    const attrs = p.listSemantics().map(s => [s, p.getAttribute(s)!] as const);
    const count = attrs[0]?.[1].getCount() ?? 0;
    if (!count) continue;
    const seen = new Map<string, number>();
    const remap = new Uint32Array(count);
    const keep: number[] = [];
    const el: number[] = [];
    for (let i = 0; i < count; i++) {
      let key = '';
      for (const [, a] of attrs) key += a.getElement(i, el).join(',') + '|';
      let j = seen.get(key);
      if (j === undefined) { j = keep.length; seen.set(key, j); keep.push(i); }
      remap[i] = j;
    }
    for (const [s, a] of attrs) {
      const size = a.getElementSize();
      const src = a.getArray()!;
      const out = new (src.constructor as any)(keep.length * size);
      keep.forEach((i, k) => { for (let c = 0; c < size; c++) out[k * size + c] = src[i * size + c]; });
      p.setAttribute(s, doc.createAccessor().setType(a.getType()).setArray(out).setNormalized(a.getNormalized()).setBuffer(a.getBuffer()));
      if (!a.listParents().some(x => x !== root)) a.dispose();
    }
    p.setIndices(doc.createAccessor().setType('SCALAR').setArray(keep.length < 65536 ? new Uint16Array(remap) : remap).setBuffer(attrs[0]![1].getBuffer() ?? root.listBuffers()[0] ?? null));
    n++;
  }
  return n;
}

export interface OptimizeOptions { textureSize: number; textures: 'webp' | 'keep'; geometry: 'draco' | 'none' }

/** Smaller copy of a model: textures resized and turned into WebP in the browser, geometry Draco-compressed. Animations and extensions are kept. */
export async function optimizeModel(file: string, out: string, o: OptimizeOptions) {
  const io = await gltfIO();
  const doc = await io.read(file);
  const warnings: string[] = [];
  doc.setLogger(new (class extends Logger { override warn(t: string) { warnings.push(t); } override info() {} override debug() {} })(Logger.Verbosity.WARN));
  const before = stats(doc, file);
  const notes: string[] = [];
  const root = doc.getRoot();

  if (o.textures === 'webp' || o.textureSize) {
    const normal = new Set(root.listMaterials().map(m => m.getNormalTexture()).filter(Boolean));
    const work = root.listTextures().map((t, i) => ({ t, i, img: t.getImage(), mime: t.getMimeType() }))
      .filter(x => x.img && /image\/(png|jpeg|webp)/.test(x.mime));
    const skipped = root.listTextures().length - work.length;
    if (skipped) notes.push(`${skipped} texture(s) left as they are (KTX2 or another format the browser cannot re-encode).`);
    if (work.length) {
      const results: ({ b64: string; w: number; h: number; ow: number; oh: number } | { error: string })[] = await browserJob({}, page => page.evaluate(async ([items, max, toWebp]) => {
        const out = [];
        for (const it of items) {
          try {
            const bytes = Uint8Array.from(atob(it.b64), c => c.charCodeAt(0));
            const bmp = await createImageBitmap(new Blob([bytes], { type: it.mime }));
            const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
            const w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s));
            const c = new OffscreenCanvas(w, h);
            const g = c.getContext('2d')!;
            g.drawImage(bmp, 0, 0, w, h);
            const type = toWebp ? 'image/webp' : it.mime;
            const blob = await c.convertToBlob({ type, quality: it.normal ? 0.92 : 0.85 });
            const buf = new Uint8Array(await blob.arrayBuffer());
            let bin = '';
            for (let k = 0; k < buf.length; k += 0x8000) bin += String.fromCharCode(...buf.subarray(k, k + 0x8000));
            out.push({ b64: btoa(bin), w, h, ow: bmp.width, oh: bmp.height });
          } catch (e) { out.push({ error: String((e as Error).message ?? e) }); }
        }
        return out;
      }, [work.map(x => ({ b64: Buffer.from(x.img!).toString('base64'), mime: x.mime, normal: normal.has(x.t) })), o.textureSize, o.textures === 'webp'] as const));
      let changed = 0;
      results.forEach((r, k) => {
        const { t, img } = work[k]!;
        if ('error' in r) { notes.push(`texture ${t.getURI() || t.getName() || k} could not be re-encoded: ${r.error}`); return; }
        const data = Buffer.from(r.b64, 'base64');
        const resized = r.w !== r.ow || r.h !== r.oh;
        if (!resized && data.byteLength >= img!.byteLength) return; // not worth it
        t.setImage(new Uint8Array(data));
        if (o.textures === 'webp') {
          t.setMimeType('image/webp');
          if (t.getURI()) t.setURI(t.getURI().replace(/\.(png|jpe?g)$/i, '.webp'));
        }
        changed++;
      });
      if (changed && o.textures === 'webp') doc.createExtension(EXTTextureWebP).setRequired(true);
    }
  }

  if (o.geometry === 'draco') {
    const indexed = addIndices(doc);
    if (indexed) notes.push(`${indexed} part(s) had no index; shared vertices were merged so Draco could compress them.`);
    for (const e of root.listExtensionsUsed()) if (e.extensionName === 'EXT_meshopt_compression') e.dispose();
    doc.createExtension(KHRDracoMeshCompression).setRequired(true).setEncoderOptions({
      method: KHRDracoMeshCompression.EncoderMethod.EDGEBREAKER, encodeSpeed: 5, decodeSpeed: 5,
    });
  }

  const glb = await io.writeBinary(doc);
  for (const w of warnings) notes.push(w.replace(/^\[[^\]]+\]\s*/, ''));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, glb);
  const after = stats(await io.read(out), out);
  return { before, after, notes };
}
