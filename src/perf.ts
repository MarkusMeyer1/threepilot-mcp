import { z } from 'zod';
import { defineTool } from './tool.js';
import { optionalTarget } from './schemas.js';
import { getSession, stepFrames, logMark, logSince, pageTime, type Session } from './session.js';

/**
 * Rules of thumb, not measurements of a real device: a page over them is likely to stutter or
 * run hot there. They are printed with every answer so nobody mistakes them for limits.
 */
export const BUDGETS = {
  desktop: { drawCalls: 1000, triangles: 2_000_000, gpuMB: 1024, downloadMB: 25, texture: 8192 },
  phone: { drawCalls: 200, triangles: 500_000, gpuMB: 256, downloadMB: 8, texture: 4096 },
} as const;
type Budget = keyof typeof BUDGETS;

/** Runs in the page: scene cost, memory estimates and frame timing. Self-contained (serialized). */
function pagePerf() {
  const w = window as any;
  if (w.__tpp) return;
  const tp = w.__tp;
  const label = (o: any) => (o.name ? `"${o.name}"` : `(unnamed ${o.type})`);

  function textureBytes(t: any): { bytes: number; w: number; h: number } {
    if (t.isCompressedTexture && t.mipmaps && t.mipmaps.length) {
      let b = 0;
      for (const m of t.mipmaps) b += m.data ? m.data.byteLength : 0;
      const img = t.image || {};
      return { bytes: b * (t.isCubeTexture ? 6 : 1), w: img.width || 0, h: img.height || 0 };
    }
    const img = t.isCubeTexture ? t.image && t.image[0] : t.image;
    const W = (img && (img.videoWidth || img.naturalWidth || img.width)) || 0;
    const H = (img && (img.videoHeight || img.naturalHeight || img.height)) || 0;
    const depth = t.isData3DTexture || t.isDataArrayTexture ? (t.image && t.image.depth) || 1 : 1;
    const perPixel = t.type === 1015 /* FloatType */ ? 16 : t.type === 1016 /* HalfFloatType */ ? 8 : 4;
    const mips = t.generateMipmaps && t.minFilter !== 1003 && t.minFilter !== 1006 ? 4 / 3 : 1;
    return { bytes: W * H * depth * perPixel * mips * (t.isCubeTexture ? 6 : 1), w: W, h: H };
  }
  function geometryBytes(g: any): number {
    let b = g.index ? g.index.array.byteLength : 0;
    for (const k in g.attributes) { const a = g.attributes[k]; b += a.array ? a.array.byteLength : a.data && a.data.array ? a.data.array.byteLength : 0; }
    return b;
  }
  function triangles(o: any): number {
    const g = o.geometry;
    if (!g || !o.isMesh) return 0;
    const n = g.index ? g.index.count : g.attributes.position ? g.attributes.position.count : 0;
    const drawn = Math.min(n, g.drawRange && Number.isFinite(g.drawRange.count) ? g.drawRange.count : n);
    return Math.floor(drawn / 3) * copies(o);
  }
  /** How many times one draw repeats the geometry: InstancedMesh.count, or instanceCount of an InstancedBufferGeometry (custom shader instancing). */
  function copies(o: any): number {
    if (o.isInstancedMesh) return o.count;
    const g = o.geometry;
    if (g && g.isInstancedBufferGeometry) {
      if (Number.isFinite(g.instanceCount)) return g.instanceCount;
      let n = 0;
      for (const k in g.attributes) if (g.attributes[k].isInstancedBufferAttribute) n = Math.max(n, g.attributes[k].count);
      return n || 1;
    }
    return 1;
  }

  function scan() {
    const { scene, renderer, camera } = tp.main();
    if (!scene) return { error: 'No three.js scene found on this page.' };
    const textures = new Map<string, any>();
    const geometries = new Map<string, number>();
    const addTex = (t: any, where: string) => {
      if (!t || !t.isTexture || textures.has(t.uuid) || t.isRenderTargetTexture) return;
      const b = textureBytes(t);
      const src = t.name || (t.image && (t.image.currentSrc || t.image.src) ? String(t.image.currentSrc || t.image.src).split('/').pop()!.split('?')[0]!.slice(0, 60) : '') || t.constructor?.name || 'texture';
      textures.set(t.uuid, { name: src, where, size: `${b.w}x${b.h}`, maxSide: Math.max(b.w, b.h), mb: b.bytes / 1048576 });
    };
    addTex(scene.background, 'scene.background');
    addTex(scene.environment, 'scene.environment');
    const objects: any[] = [];
    const repeats = new Map<string, number>();
    let meshes = 0, transparent = 0, castShadow = 0;
    const shadowLights: any[] = [];
    let lights = 0;
    scene.traverse((o: any) => {
      if (o.isLight) {
        lights++;
        if (o.castShadow && o.shadow) shadowLights.push({ label: label(o), type: o.type, size: `${o.shadow.mapSize.x}x${o.shadow.mapSize.y}`, faces: o.isPointLight ? 6 : 1 });
      }
      if (!(o.isMesh || o.isPoints || o.isLine || o.isSprite)) return;
      let shown = true;
      for (let p = o; p; p = p.parent) if (!p.visible) { shown = false; break; }
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (!m) continue;
        for (const k of Object.keys(m)) { const v = m[k]; if (v && v.isTexture) addTex(v, `${label(o)} ${m.type}.${k}`); }
        if (m.uniforms) for (const k of Object.keys(m.uniforms)) { const v = m.uniforms[k] && m.uniforms[k].value; if (v && v.isTexture) addTex(v, `${label(o)} uniform ${k}`); }
      }
      if (o.geometry && !geometries.has(o.geometry.uuid)) geometries.set(o.geometry.uuid, geometryBytes(o.geometry) + (o.isInstancedMesh ? o.instanceMatrix.array.byteLength : 0));
      if (!shown) return;
      if (o.isMesh) meshes++;
      if (mats.some((m: any) => m && m.transparent)) transparent++;
      if (o.castShadow) castShadow++;
      const draws = o.isMesh && Array.isArray(o.material) && o.geometry && o.geometry.groups.length ? o.geometry.groups.length : 1;
      // identical copies (same geometry and material) are listed once, with their count
      const key = o.geometry && o.material && !Array.isArray(o.material) && !o.isInstancedMesh ? `${o.geometry.uuid}|${o.material.uuid}` : `#${o.id}`;
      const same = objects.find(x => x.key === key);
      if (same) { same.copies++; same.triangles += triangles(o); same.draws += draws; if (!o.name) same.unnamed++; }
      else objects.push({ key, label: label(o), type: o.isInstancedMesh ? `InstancedMesh x${o.count}` : o.type, triangles: triangles(o), each: triangles(o), draws, castShadow: !!o.castShadow, copies: 1, unnamed: o.name ? 0 : 1 });
      if (o.isMesh && !o.isInstancedMesh && !o.isSkinnedMesh && o.geometry && !Array.isArray(o.material)) {
        const k = `${o.geometry.uuid}|${o.material.uuid}`;
        repeats.set(k, (repeats.get(k) || 0) + 1);
      }
    });
    let mostRepeated = 0;
    for (const n of repeats.values()) mostRepeated = Math.max(mostRepeated, n);
    const sameMaterial = new Map<string, number>();
    scene.traverse((o: any) => { if (o.isMesh && !o.isInstancedMesh && o.material && !Array.isArray(o.material)) sameMaterial.set(o.material.uuid, (sameMaterial.get(o.material.uuid) || 0) + 1); });
    let sharedMaterial = 0;
    for (const n of sameMaterial.values()) sharedMaterial = Math.max(sharedMaterial, n);

    const texList = [...textures.values()].sort((a, b) => b.mb - a.mb);
    const geoMB = [...geometries.values()].reduce((a, b) => a + b, 0) / 1048576;
    const info = renderer && renderer.info;
    const canvas = renderer && renderer.domElement;
    const rect = canvas ? canvas.getBoundingClientRect() : null;
    let gpu = '';
    let webgl = false;
    if (renderer && renderer.isWebGLRenderer) {
      webgl = true;
      try {
        const gl = renderer.getContext();
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        gpu = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
      } catch { /* not available */ }
    }
    const fi = tp.frameInfo();
    return {
      renderer: renderer ? (renderer.isWebGPURenderer ? 'WebGPURenderer' : renderer.isWebGLRenderer ? 'WebGLRenderer' : 'renderer') : null,
      backend: renderer && renderer.backend ? (renderer.backend.isWebGPUBackend ? 'WebGPU' : 'WebGL 2 (fallback)') : null,
      gpu, webgl,
      // the whole frame, every render call added up (post-processing resets info at each call)
      calls: fi ? fi.calls : info ? (info.render.drawCalls ?? info.render.calls) : null, // WebGPU: calls counts since start
      triangles: fi ? fi.triangles : info ? info.render.triangles : null,
      points: fi ? fi.points : info ? info.render.points : 0,
      lines: fi ? fi.lines : info ? info.render.lines : 0,
      geometriesInMemory: info ? info.memory.geometries : null,
      texturesInMemory: info ? info.memory.textures : null,
      programs: info && info.programs ? info.programs.length : null,
      passes: tp.passes(),
      textures: texList.slice(0, 8), textureCount: texList.length, textureMB: texList.reduce((a, t) => a + t.mb, 0),
      geometryMB: geoMB, geometryCount: geometries.size,
      top: objects.filter(o => o.triangles > 0).sort((a, b) => b.triangles - a.triangles).slice(0, 5),
      meshes, transparent, castShadow, lights, shadowLights, mostRepeated, sharedMaterial,
      pixelRatio: renderer && renderer.getPixelRatio ? renderer.getPixelRatio() : null,
      devicePixelRatio: window.devicePixelRatio,
      css: rect ? [Math.round(rect.width), Math.round(rect.height)] : null,
      buffer: canvas ? [canvas.width, canvas.height] : null,
      camera: camera ? { near: camera.near, far: camera.far } : null,
    };
  }

  /** Steps frames one by one and times them in real time; with sync, waits for the GPU each frame. */
  function time(frames: number, dt: number) {
    const { renderer } = tp.main();
    const gl = renderer && renderer.isWebGLRenderer ? renderer.getContext() : null;
    const px = new Uint8Array(4);
    const cpu: number[] = [], full: number[] = [];
    for (let i = 0; i < frames; i++) {
      const a = tp.realNow();
      tp.step(1, dt);
      const b = tp.realNow();
      if (gl) gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      const c = tp.realNow();
      cpu.push(b - a);
      full.push(c - a);
    }
    return { cpu, full: gl ? full : null };
  }

  function files() {
    return performance.getEntriesByType('resource').map((e: any) => ({ url: e.name as string, bytes: (e.decodedBodySize || e.encodedBodySize || e.transferSize || 0) as number }))
      .filter(f => /\.(glb|gltf|bin|fbx|obj|usdz|drc|ktx2|basis|hdr|exr|png|jpe?g|webp|avif|mp4|webm|wasm|js|mjs)(\?|$)/i.test(f.url));
  }

  w.__tpp = { scan, time, files };
}

export const perfInput = {
  target: optionalTarget,
  frames: z.number().int().min(10).max(600).optional().describe('Frames to time (default 120, two seconds of animation).'),
  budget: z.enum(['desktop', 'phone']).optional().describe('Rules of thumb to compare with (default: phone when the page was opened as phone or tablet, else desktop).'),
};

const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]!; };
const avg = (a: number[]) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
const ms = (n: number) => (n < 10 ? n.toFixed(1) : Math.round(n).toString());
const big = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} M` : n >= 1e4 ? `${Math.round(n / 1e3)} k` : String(n));
const mb = (n: number) => (n >= 100 ? Math.round(n).toString() : n.toFixed(1));

async function heapMB(s: Session): Promise<number | null> {
  try {
    const cdp = await s.context.newCDPSession(s.page);
    await cdp.send('HeapProfiler.collectGarbage');
    const h = await cdp.send('Runtime.getHeapUsage');
    await cdp.detach();
    return h.usedSize / 1048576;
  } catch {
    return null;
  }
}

export const perfTool = defineTool({
  name: 'perf',
  title: 'Measure performance of the open page',
  description: 'Measures the open page: time per frame (CPU, and with the GPU), draw calls, triangles, render passes, estimated GPU memory of textures and geometry, the most expensive objects, heavy files (models, textures), pixel ratio and blurry canvas, rendering while nothing changes, and memory that grows every frame (leaks). Compares with desktop or phone rules of thumb and says what to change.',
  input: perfInput,
  positional: 'target',
  readOnly: true,
  async run(args) {
    const s = await getSession(args.target);
    const mark = logMark(s);
    await s.page.evaluate(`(${pagePerf.toString()})()`);
    const budgetName: Budget = args.budget ?? (s.device === 'desktop' ? 'desktop' : 'phone');
    const B = BUDGETS[budgetName];
    const frames = args.frames ?? 120;

    await stepFrames(s, 10); // warm up: shaders compile on first use
    const before = await s.page.evaluate(() => (window as any).__tpp.scan());
    if (before.error) return { text: `perf: ${before.error}`, ok: false };
    const heap0 = await heapMB(s);
    const shot0 = await s.page.screenshot({ type: 'png' });
    const timing: { cpu: number[]; full: number[] | null } = { cpu: [], full: [] };
    for (let left = frames; left > 0;) {
      const n = Math.min(left, 30);
      const t = await s.page.evaluate(([f, dt]) => (window as any).__tpp.time(f, dt), [n, 1000 / 60] as const);
      timing.cpu.push(...t.cpu);
      if (t.full && timing.full) timing.full.push(...t.full); else timing.full = null;
      left -= n;
    }
    const shot1 = await s.page.screenshot({ type: 'png' });
    const after = await s.page.evaluate(() => (window as any).__tpp.scan());
    const heap1 = await heapMB(s);
    const files: { url: string; bytes: number }[] = await s.page.evaluate(() => (window as any).__tpp.files());
    const hash = async (png: Buffer) => (await s.page.evaluate(b64 => (window as any).__tp.analyze(b64), png.toString('base64'))).hash as number;
    const unchanged = (await hash(shot0)) === (await hash(shot1));
    const drawsEveryFrame = timing.cpu.length > 0 && (after.calls ?? 0) > 0;

    const lines: string[] = [];
    const over: string[] = [];
    const issues: string[] = [];
    const hints: string[] = [];
    const a = after;
    lines.push(`perf  ${s.target} · ${frames} frames · compared with ${budgetName} rules of thumb`);
    const software = /swiftshader|llvmpipe|software|basic render/i.test(a.gpu);
    lines.push(`GPU: ${a.gpu || 'unknown'}${software ? ' (software rendering: times are much slower than a real GPU, compare them only with each other)' : ''}${a.backend ? ` · ${a.renderer} on ${a.backend}` : ''}`);

    const cpuAvg = avg(timing.cpu), cpu95 = pct(timing.cpu, 0.95);
    if (timing.full) {
      const fAvg = avg(timing.full), f95 = pct(timing.full, 0.95);
      lines.push(`frame time: ${ms(fAvg)} ms with the GPU (95% under ${ms(f95)} ms) · JavaScript and draw submission ${ms(cpuAvg)} ms (95% under ${ms(cpu95)} ms) · about ${Math.round(1000 / Math.max(fAvg, 0.1))} fps possible ${software ? 'with software rendering (a real GPU is much faster)' : 'on this machine'}`);
      if (f95 > 16.7 && !software) issues.push(`Frames take up to ${ms(f95)} ms with the GPU: below 60 fps on this machine${budgetName === 'phone' ? ', and a phone is slower' : ''}.`);
      if (fAvg > cpuAvg * 3 && fAvg > 4) hints.push('Most of the frame time is on the GPU: reduce pixels (pixel ratio, canvas size), overdraw (large transparent objects), shadows or post-processing passes.');
      else if (cpuAvg > 8) hints.push('Most of the frame time is JavaScript and draw submission: fewer objects and draw calls (merge or instance), less work in the animation loop.');
    } else {
      lines.push(`frame time: JavaScript and draw submission ${ms(cpuAvg)} ms (95% under ${ms(cpu95)} ms) · GPU time not measured on ${a.renderer ?? 'this renderer'}`);
    }
    lines.push(`per frame: ${a.calls ?? '?'} draw call(s)${a.shadowLights.length ? ' (shadow maps included)' : ''} · ${big(a.triangles ?? 0)} triangles${a.points ? ` · ${big(a.points)} points` : ''}${a.lines ? ` · ${big(a.lines)} lines` : ''} · ${a.passes} render pass(es)${a.programs !== null ? ` · ${a.programs} shader program(s)` : ''}`);
    const gpuMB = a.textureMB + a.geometryMB;
    lines.push(`GPU memory (estimate): ${mb(gpuMB)} MB · textures ${mb(a.textureMB)} MB (${a.textureCount}) · geometry ${mb(a.geometryMB)} MB (${a.geometryCount})${heap1 !== null ? ` · JavaScript heap ${mb(heap1)} MB` : ''} · render targets not counted`);
    if (a.css && a.buffer) lines.push(`canvas: ${a.css[0]}x${a.css[1]} CSS px · drawing buffer ${a.buffer[0]}x${a.buffer[1]} · pixel ratio ${a.pixelRatio ?? '?'} (screen ${a.devicePixelRatio})`);

    if ((a.calls ?? 0) > B.drawCalls) over.push(`${a.calls} draw calls (rule of thumb ${B.drawCalls})`);
    if ((a.triangles ?? 0) > B.triangles) over.push(`${big(a.triangles)} triangles (rule of thumb ${big(B.triangles)})`);
    if (gpuMB > B.gpuMB) over.push(`${mb(gpuMB)} MB GPU memory (rule of thumb ${B.gpuMB} MB)`);
    const heavy = files.filter(f => /\.(glb|gltf|bin|fbx|obj|usdz|drc|ktx2|hdr|exr|png|jpe?g|webp|avif)(\?|$)/i.test(f.url)).sort((x, y) => y.bytes - x.bytes);
    const download = files.reduce((t, f) => t + f.bytes, 0) / 1048576;
    if (download > B.downloadMB) over.push(`${mb(download)} MB downloaded (rule of thumb ${B.downloadMB} MB)`);
    for (const t of a.textures) if (t.maxSide > B.texture) over.push(`texture ${t.name} is ${t.size} (rule of thumb ${B.texture} px per side)`);

    if (heavy.length) {
      const name = (u: string) => decodeURIComponent(u.split('?')[0]!.split('/').pop() || u);
      lines.push(`files: ${heavy.slice(0, 5).map(f => `${name(f.url)} ${mb(f.bytes / 1048576)} MB`).join(' · ')}${heavy.length > 5 ? ` · ...${heavy.length - 5} more` : ''} · total download ${mb(download)} MB`);
      const models = heavy.filter(f => /\.(glb|gltf|bin|fbx|obj|usdz)(\?|$)/i.test(f.url) && f.bytes > 5 * 1048576);
      for (const f of models) hints.push(`${name(f.url)} is ${mb(f.bytes / 1048576)} MB: compress it (Draco or Meshopt geometry, KTX2 or WebP textures) with the assets tool; models often shrink several times.`);
      const images = heavy.filter(f => /\.(png|jpe?g)(\?|$)/i.test(f.url) && f.bytes > 2 * 1048576);
      for (const f of images) hints.push(`${name(f.url)} is ${mb(f.bytes / 1048576)} MB: convert it to KTX2 or WebP and check its size; GPU memory depends on pixels, not the file size.`);
    }
    if (a.top.length) {
      lines.push('most expensive objects:');
      for (const o of a.top) {
        const who = o.copies > 1 ? `${o.label} ${o.type} x${o.copies} copies (same geometry and material)` : `${o.label} ${o.type}`;
        const tri = o.copies > 1 ? `${big(o.triangles)} triangles in all (${big(o.each)} each) · ${o.draws} draw calls` : `${big(o.triangles)} triangles${o.draws > 1 ? ` · ${o.draws} draw calls (one per material)` : ''}`;
        lines.push(`- ${who} · ${tri}${o.castShadow && a.shadowLights.length ? ' · casts shadows' : ''}`);
      }
    }
    if (a.textures.length && a.textures[0].mb >= 16) {
      lines.push('largest textures:');
      for (const t of a.textures.slice(0, 3)) lines.push(`- ${t.name} ${t.size} · ${mb(t.mb)} MB on the GPU · ${t.where}`);
    }

    // leaks: memory that keeps growing while the page just runs
    const gGrow = (a.geometriesInMemory ?? 0) - (before.geometriesInMemory ?? 0);
    const tGrow = (a.texturesInMemory ?? 0) - (before.texturesInMemory ?? 0);
    if (gGrow >= 10) issues.push(`Geometries in GPU memory grew from ${before.geometriesInMemory} to ${a.geometriesInMemory} in ${frames} frames: new geometry is made while running and the old one is never freed. Reuse it, or call geometry.dispose() on the old one.`);
    if (tGrow >= 5) issues.push(`Textures in GPU memory grew from ${before.texturesInMemory} to ${a.texturesInMemory} in ${frames} frames: call texture.dispose() on textures you replace.`);
    if (heap0 !== null && heap1 !== null && heap1 - heap0 > 20) issues.push(`JavaScript memory grew ${mb(heap1 - heap0)} MB in ${frames} frames (after garbage collection): something keeps objects every frame.`);
    if (unchanged && drawsEveryFrame) hints.push('The picture did not change while the page drew every frame. Fine for a game; for a website section, render only when something moves (on input, scroll or animation) to save battery.');

    if (a.pixelRatio !== null && a.css && a.buffer) {
      const want = a.css[0] * a.devicePixelRatio;
      if (a.buffer[0] < want * 0.75) issues.push(`The canvas draws ${a.buffer[0]} px wide but shows ${a.css[0]} CSS px on a ${a.devicePixelRatio}x screen: the picture is blurry. Use renderer.setPixelRatio(Math.min(devicePixelRatio, 2)) and renderer.setSize to the canvas size.`);
      if ((a.pixelRatio ?? 1) > 2) hints.push(`Pixel ratio ${a.pixelRatio} draws ${Math.round((a.pixelRatio * a.pixelRatio) / 4 * 100)}% of the pixels of ratio 2 with little visible gain: use Math.min(devicePixelRatio, 2).`);
    }
    if (a.mostRepeated >= 20) hints.push(`${a.mostRepeated} separate meshes share one geometry and material: an InstancedMesh draws them in 1 draw call.`);
    else if (a.sharedMaterial >= 50 && (a.calls ?? 0) > 100) hints.push(`${a.sharedMaterial} meshes share one material: merging their geometry (BufferGeometryUtils.mergeGeometries) cuts draw calls.`);
    if (a.shadowLights.length) {
      if (a.castShadow > 50) hints.push(`Shadows: ${a.shadowLights.length} light(s) cast shadows from ${a.castShadow} object(s); each casting object is drawn again into every shadow map (the draw calls above include them). Turn castShadow off on small or far objects.`);
      const pointShadows = a.shadowLights.filter((l: any) => l.faces === 6).length;
      if (pointShadows) hints.push(`${pointShadows} point light(s) cast shadows: each draws the scene 6 times. A spot or directional light is much cheaper.`);
    }
    if (a.passes > 3) hints.push(`${a.passes} render passes per frame (post-processing or extra cameras): each pass costs a full-screen draw; drop passes you do not need, especially on phones.`);
    if (a.transparent > 50) hints.push(`${a.transparent} transparent objects: they are sorted every frame and overdraw each other; use alphaTest or opaque materials where you can.`);
    if (budgetName === 'phone' && s.device === 'desktop') hints.push('The page runs at desktop size here; open it with device "phone" to also check the phone layout.');

    if (over.length) { lines.push(`over the ${budgetName} rules of thumb:`); for (const o of over) lines.push(`- ${o}`); }
    else lines.push(`within the ${budgetName} rules of thumb (${B.drawCalls} draw calls, ${big(B.triangles)} triangles, ${B.gpuMB} MB GPU memory, ${B.downloadMB} MB download)`);
    lines.push(issues.length ? 'issues:' : 'issues: none');
    for (const i of issues) lines.push(`- ${i}`);
    if (hints.length) { lines.push('hints:'); for (const h of hints) lines.push(`- ${h}`); }
    for (const n of await logSince(s, mark)) lines.push(`page: ${n}`);
    lines.push(`time: ${(await pageTime(s)).toFixed(2)} s (the page moved on ${frames + 10} frames)`);
    return { text: lines.join('\n'), ok: issues.length === 0 && over.length === 0, json: { before, after, timing, files, heap: [heap0, heap1], budget: budgetName } };
  },
});
