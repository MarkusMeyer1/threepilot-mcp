/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Runs inside the page before any page script (serialized with Function.prototype.toString).
 * Keep it self-contained: no imports, no references to outer variables.
 *
 * - Virtual clock: requestAnimationFrame, performance.now and Date.now only advance when we step,
 *   so slow machines give the same frames as fast ones.
 * - Seeded Math.random, so the same page gives the same picture every run.
 * - WebGL draw-call counter that needs no reference to three.
 * - __THREE_DEVTOOLS__ hook: three.js announces its scenes and renderers to it, so we can read them
 *   without touching the page's code.
 */
export function pageRuntime(seed: number): void {
  const w = window as any;
  let t = 0;
  let nextId = 0;
  const callbacks = new Map<number, FrameRequestCallback>();
  const start = Date.now();
  const realNow = performance.now.bind(performance);
  w.requestAnimationFrame = (cb: FrameRequestCallback) => { callbacks.set(++nextId, cb); return nextId; };
  w.cancelAnimationFrame = (id: number) => { callbacks.delete(id); };
  performance.now = () => t;
  Date.now = () => start + t;

  let s = seed >>> 0;
  Math.random = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let r = Math.imul(s ^ (s >>> 15), 1 | s);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };

  const stats = { draws: 0, contexts: 0, contextLost: false };
  for (const proto of [w.WebGLRenderingContext?.prototype, w.WebGL2RenderingContext?.prototype]) {
    if (!proto) continue;
    for (const fn of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements']) {
      const orig = proto[fn];
      if (typeof orig !== 'function') continue;
      proto[fn] = function (this: unknown, ...a: unknown[]) { stats.draws++; return orig.apply(this, a); };
    }
  }
  const getContext = HTMLCanvasElement.prototype.getContext;
  (HTMLCanvasElement.prototype as any).getContext = function (this: any, type: string, ...rest: unknown[]) {
    const ctx = (getContext as any).call(this, type, ...rest);
    if (ctx && /webgl|webgpu/.test(type) && !this.__tpSeen) {
      this.__tpSeen = true;
      stats.contexts++;
      this.addEventListener('webglcontextlost', () => { stats.contextLost = true; });
    }
    return ctx;
  };

  type Call = { renderer: any; scene: any; camera: any; toScreen: boolean; calls?: number; triangles?: number; points?: number; lines?: number };
  let frameCalls: Call[] = [];
  let lastCalls: Call[] = [];
  const scenes = new Set<any>();
  const renderers = new Set<any>();
  let revision: string | null = null;
  const hook = new EventTarget();
  hook.addEventListener('observe', (e: Event) => {
    const o = (e as CustomEvent).detail;
    if (!o) return;
    if (o.isScene) scenes.add(o);
    else if (o.isWebGLRenderer || o.isWebGPURenderer || o.isRenderer) {
      renderers.add(o);
      const render = o.render;
      if (typeof render === 'function' && !o.__tpWrapped) {
        o.__tpWrapped = true;
        o.render = function (this: any, scene: any, camera: any, ...rest: unknown[]) {
          const call: Call | null = frameCalls.length < 200 ? { renderer: this, scene, camera, toScreen: !(this.getRenderTarget && this.getRenderTarget()) } : null;
          if (call) frameCalls.push(call);
          const out = render.call(this, scene, camera, ...rest);
          // info resets at every render call: keep each call's numbers so a frame with post-processing adds up
          const ri = this.info?.render;
          if (call && ri) { call.calls = ri.drawCalls ?? ri.calls ?? 0; call.triangles = ri.triangles ?? 0; call.points = ri.points ?? 0; call.lines = ri.lines ?? 0; }
          return out;
        };
      }
    }
  });
  hook.addEventListener('register', (e: Event) => {
    const d = (e as CustomEvent).detail;
    if (d && d.revision) revision = String(d.revision);
  });
  w.__THREE_DEVTOOLS__ = hook;

  const LIT = /MeshStandardMaterial|MeshPhysicalMaterial|MeshPhongMaterial|MeshLambertMaterial|MeshToonMaterial/;

  w.__tp = {
    stats,
    time: () => t,
    pending: () => callbacks.size,
    /** Advance the clock frame by frame; returns draw calls in the last frame. */
    step(frames: number, dt: number): number {
      let last = 0;
      // renders made outside a frame (a page that draws once at load) count as the last frame until a frame draws
      if (frameCalls.length && !lastCalls.length) lastCalls = frameCalls;
      for (let i = 0; i < frames; i++) {
        const before = stats.draws;
        frameCalls = [];
        t += dt;
        const list = [...callbacks.values()];
        callbacks.clear();
        for (const cb of list) {
          try { cb(t); } catch (err) { setTimeout(() => { throw err; }); }
        }
        last = stats.draws - before;
        if (frameCalls.length) lastCalls = frameCalls;
      }
      return last;
    },
    realNow,
    /** renderer.render calls in the last frame that drew (post-processing and extra passes count). */
    passes: () => (lastCalls.length ? lastCalls : frameCalls).length,
    /** Draw calls, triangles, points and lines of the whole last frame, all render calls added up (null if unknown). */
    frameInfo(): { calls: number; triangles: number; points: number; lines: number } | null {
      const list = (lastCalls.length ? lastCalls : frameCalls).filter(c => c.calls !== undefined);
      if (!list.length) return null;
      const sum = (k: 'calls' | 'triangles' | 'points' | 'lines') => list.reduce((a, c) => a + (c[k] ?? 0), 0);
      return { calls: sum('calls'), triangles: sum('triangles'), points: sum('points'), lines: sum('lines') };
    },
    /**
     * The scene, camera and renderer the page really draws with. Shadow, reflection and
     * post-processing cameras are skipped: the main camera is the one used with the biggest scene
     * that is not a cube or virtual camera.
     */
    main() {
      const size = (sc: any) => { let n = 0; sc.traverse(() => { n++; }); return n; };
      const isAux = (c: any) => !c || !c.isCamera || (c.parent && c.parent.isCubeCamera) || c.isCubeCamera || /virtual|reflect|mirror|shadow/i.test(c.name || '');
      let best: Call | null = null, bestSize = -1;
      for (const call of lastCalls.length ? lastCalls : frameCalls) { // a page that drew once, outside any frame, has only frameCalls
        if (!call.scene || !call.scene.isScene || isAux(call.camera)) continue;
        const n = size(call.scene) + (call.toScreen ? 0.5 : 0);
        if (n > bestSize) { best = call; bestSize = n; }
      }
      if (best) return { scene: best.scene, camera: best.camera, renderer: best.renderer };
      const scene = [...scenes].sort((a, b) => size(b) - size(a))[0] ?? null;
      let camera: any = null;
      if (scene) scene.traverse((o: any) => { if (!camera && o.isCamera && !isAux(o)) camera = o; });
      return { scene, camera, renderer: [...renderers][0] ?? null };
    },
    renderers: () => [...renderers],
    scenes: () => [...scenes],
    canvas() {
      const all = [...document.querySelectorAll('canvas')];
      const c = all.sort((a, b) => b.width * b.height - a.width * a.height)[0];
      return c ? { width: c.width, height: c.height, count: all.length } : null;
    },
    summary() {
      const r = [...renderers][0];
      const counts: Record<string, number> = {};
      let lights = 0, meshes = 0, visibleMeshes = 0, litMeshes = 0, environment = false, objects = 0;
      for (const scene of scenes) {
        if (scene.environment) environment = true;
        scene.traverse((o: any) => {
          objects++;
          if (o.isLight) { lights++; counts[o.type] = (counts[o.type] || 0) + 1; return; }
          if (o.isMesh || o.isPoints || o.isLine || o.isSprite) {
            counts[o.type] = (counts[o.type] || 0) + 1;
            if (o.isMesh) {
              meshes++;
              let visible = true;
              for (let p = o; p; p = p.parent) if (!p.visible) { visible = false; break; }
              if (visible) visibleMeshes++;
              const mats = Array.isArray(o.material) ? o.material : [o.material];
              if (mats.some((m: any) => m && LIT.test(m.type))) litMeshes++;
            }
          }
        });
      }
      return {
        revision: revision ?? w.__THREE__ ?? null,
        renderer: r ? (r.isWebGPURenderer ? (r.backend && r.backend.isWebGPUBackend ? 'WebGPURenderer (WebGPU)' : 'WebGPURenderer (WebGL 2 fallback)') : 'WebGLRenderer') : null,
        renderers: renderers.size,
        scenes: scenes.size,
        drawCalls: w.__tp.frameInfo()?.calls ?? r?.info?.render?.drawCalls ?? r?.info?.render?.calls ?? null, // WebGPU: calls counts since start, drawCalls per frame
        triangles: w.__tp.frameInfo()?.triangles ?? r?.info?.render?.triangles ?? null,
        geometries: r?.info?.memory?.geometries ?? null,
        textures: r?.info?.memory?.textures ?? null,
        objects, meshes, visibleMeshes, litMeshes, lights, environment, counts,
      };
    },
    /** Pixel statistics of a PNG (a screenshot: what the user actually sees). */
    async analyze(b64: string) {
      const img = new Image();
      img.src = 'data:image/png;base64,' + b64;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = 160; c.height = 90;
      const g = c.getContext('2d', { willReadFrequently: true })!;
      g.drawImage(img, 0, 0, 160, 90);
      const px = g.getImageData(0, 0, 160, 90).data;
      const counts = new Map<number, number>();
      let sum = 0, sq = 0, hash = 0;
      for (let i = 0; i < px.length; i += 4) {
        const key = ((px[i]! >> 4) << 8) | ((px[i + 1]! >> 4) << 4) | (px[i + 2]! >> 4);
        counts.set(key, (counts.get(key) || 0) + 1);
        const l = 0.2126 * px[i]! + 0.7152 * px[i + 1]! + 0.0722 * px[i + 2]!;
        sum += l; sq += l * l;
        hash = (hash * 31 + px[i]! + px[i + 1]! * 7 + px[i + 2]! * 13) | 0;
      }
      const n = px.length / 4, mean = sum / n;
      return {
        dominantShare: Math.max(...counts.values()) / n,
        colours: counts.size,
        brightness: Math.round(mean),
        contrast: Math.round(Math.sqrt(Math.max(0, sq / n - mean * mean))),
        hash,
      };
    },
  };
}
