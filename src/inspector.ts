/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Installed into the page on demand (serialized with toString): scene inspection for look, eval and perf.
 * Needs window.__tp from pageRuntime. Self-contained: no imports, no outer variables.
 */
export function pageInspector(): void {
  const w = window as any;
  if (w.__tpi) return;
  const tp = w.__tp;

  // ---- small math on three's column-major matrices, so we need no THREE classes for geometry ----
  const apply = (e: number[], x: number, y: number, z: number): [number, number, number, number] => [
    e[0]! * x + e[4]! * y + e[8]! * z + e[12]!,
    e[1]! * x + e[5]! * y + e[9]! * z + e[13]!,
    e[2]! * x + e[6]! * y + e[10]! * z + e[14]!,
    e[3]! * x + e[7]! * y + e[11]! * z + e[15]!,
  ];
  const mul = (a: number[], b: number[]) => {
    const r = new Array(16).fill(0);
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) for (let k = 0; k < 4; k++) r[j * 4 + i] += a[k * 4 + i]! * b[j * 4 + k]!;
    return r as number[];
  };
  const det3 = (e: number[]) => e[0]! * (e[5]! * e[10]! - e[6]! * e[9]!) - e[4]! * (e[1]! * e[10]! - e[2]! * e[9]!) + e[8]! * (e[1]! * e[6]! - e[2]! * e[5]!);
  const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

  type Box = { min: number[]; max: number[] } | null;
  const boxCorners = (b: { min: number[]; max: number[] }) => {
    const out: number[][] = [];
    for (const x of [b.min[0]!, b.max[0]!]) for (const y of [b.min[1]!, b.max[1]!]) for (const z of [b.min[2]!, b.max[2]!]) out.push([x, y, z]);
    return out;
  };
  const growBox = (box: Box, p: number[]): Box => {
    if (!box) return { min: [...p], max: [...p] };
    for (let i = 0; i < 3; i++) { box.min[i] = Math.min(box.min[i]!, p[i]!); box.max[i] = Math.max(box.max[i]!, p[i]!); }
    return box;
  };

  /** Local-space box of an object's geometry (skinned meshes use their posed box, sprites a unit square). */
  function localBox(o: any): Box {
    try {
      if (o.isSprite) return { min: [-0.5, -0.5, 0], max: [0.5, 0.5, 0] };
      if (o.isSkinnedMesh && typeof o.computeBoundingBox === 'function') {
        o.computeBoundingBox();
        if (o.boundingBox) return { min: o.boundingBox.min.toArray(), max: o.boundingBox.max.toArray() };
      }
      const g = o.geometry;
      if (!g) return null;
      if (!g.boundingBox && typeof g.computeBoundingBox === 'function') g.computeBoundingBox();
      const b = g.boundingBox;
      if (!b || !isFinite(b.min.x) || !isFinite(b.max.x)) return null;
      return { min: b.min.toArray(), max: b.max.toArray() };
    } catch { return null; }
  }

  /** World-space box; instanced meshes include every instance (up to 2000 sampled). */
  function worldBox(o: any): Box {
    const lb = localBox(o);
    if (!lb) return null;
    const mw = o.matrixWorld.elements as number[];
    let box: Box = null;
    if (o.isInstancedMesh && o.count > 0) {
      const arr = o.instanceMatrix.array as Float32Array;
      const step = Math.max(1, Math.floor(o.count / 2000));
      for (let i = 0; i < o.count; i += step) {
        const im = Array.from(arr.subarray(i * 16, i * 16 + 16));
        const m = mul(mw, im);
        for (const c of boxCorners(lb)) { const p = apply(m, c[0]!, c[1]!, c[2]!); box = growBox(box, [p[0], p[1], p[2]]); }
      }
      return box;
    }
    for (const c of boxCorners(lb)) { const p = apply(mw, c[0]!, c[1]!, c[2]!); box = growBox(box, [p[0], p[1], p[2]]); }
    return box;
  }

  const label = (o: any) => (o.name ? `"${o.name}"` : `(unnamed ${o.type} #${o.id})`);
  const drawable = (o: any) => o.isMesh || o.isPoints || o.isLine || o.isSprite;
  const isSeeThrough = (m: any) => m && (m.blending === 2 /* AdditiveBlending */ || (m.transparent && m.opacity < 0.98) || m.depthWrite === false && m.transparent);

  let threeModule: any = undefined;
  /** The page's own three module (same instance, never a second copy): via its import map, or the URL it loaded. */
  async function getThree(): Promise<any> {
    if (threeModule !== undefined) return threeModule;
    const tryImport = async (spec: string) => { try { const m = await import(/* @vite-ignore */ spec); return m && m.WebGLRenderTarget ? m : null; } catch { return null; } };
    let m = await tryImport('three');
    if (!m) {
      const urls = performance.getEntriesByType('resource').map((e: any) => e.name as string)
        .filter(u => /\/three(\.module)?(\.min)?\.js(\?|$)|\/deps\/three\.js(\?|$)|\/three\.webgpu(\.min)?\.js(\?|$)/.test(u));
      for (const u of urls) { m = await tryImport(u); if (m) break; }
    }
    threeModule = m || null;
    return threeModule;
  }

  function cameraInfo(cam: any) {
    if (!cam) return null;
    const p = cam.getWorldPosition ? cam.getWorldPosition(new cam.position.constructor()).toArray() : cam.position.toArray();
    const dir = cam.getWorldDirection ? cam.getWorldDirection(new cam.position.constructor()).toArray() : [0, 0, -1];
    return { type: cam.type, name: cam.name || '', position: p.map((n: number) => round(n)), direction: dir.map((n: number) => round(n)), fov: cam.fov ?? null, near: cam.near, far: cam.far, zoom: cam.zoom };
  }

  async function analyze(opts: { maxObjects: number }) {
    const { scene, camera, renderer } = tp.main();
    if (!scene || !camera) return { error: 'No three.js scene and camera found on this page.' };
    scene.updateMatrixWorld();
    camera.updateMatrixWorld();
    const view = camera.matrixWorldInverse.elements as number[];
    const proj = camera.projectionMatrix.elements as number[];
    const vp = mul(proj, view);
    const camPos = cameraInfo(camera)!.position as number[];

    type Info = { obj: any; id: number; label: string; type: string; state: string; reason?: string; share: number; size: number[]; distance: number; rect: number[] | null; cut?: string[]; seeThrough: boolean; custom: boolean };
    const infos: Info[] = [];
    const byId = new Map<number, Info>();
    let nextId = 1;
    scene.traverse((o: any) => {
      if (!drawable(o)) return;
      let hiddenBy: any = null;
      for (let p = o; p; p = p.parent) if (!p.visible) { hiddenBy = p; break; }
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      const box = worldBox(o);
      const size = box ? [0, 1, 2].map(i => round(box.max[i]! - box.min[i]!)) : [0, 0, 0];
      const center = box ? [0, 1, 2].map(i => (box.max[i]! + box.min[i]!) / 2) : o.getWorldPosition ? o.getWorldPosition(new o.position.constructor()).toArray() : [0, 0, 0];
      const distance = round(Math.hypot(center[0]! - camPos[0]!, center[1]! - camPos[1]!, center[2]! - camPos[2]!));
      const info: Info = {
        obj: o, id: nextId++, label: label(o), type: o.isInstancedMesh ? `InstancedMesh x${o.count}` : o.isBatchedMesh ? 'BatchedMesh' : o.type, state: 'visible', share: 0, size, distance, rect: null,
        seeThrough: mats.every(isSeeThrough), custom: mats.some((m: any) => m && (m.isShaderMaterial || m.isNodeMaterial && (m.positionNode || m.vertexNode))),
      };
      byId.set(info.id, info);
      infos.push(info);
      if (hiddenBy) { info.state = 'hidden'; info.reason = hiddenBy === o ? 'visible = false' : `visible = false on parent ${label(hiddenBy)}`; return; }
      if (mats.every((m: any) => !m || m.visible === false || (m.opacity === 0 && m.transparent))) { info.state = 'hidden'; info.reason = 'material is invisible (visible = false or opacity 0)'; return; }
      if (camera.layers && o.layers && !camera.layers.test(o.layers)) { info.state = 'hidden'; info.reason = 'on a layer the camera does not render'; return; }
      if (Math.abs(det3(o.matrixWorld.elements)) < 1e-12 && !o.isInstancedMesh) { info.state = 'hidden'; info.reason = 'scale is zero'; return; }
      if (o.isInstancedMesh && o.count === 0) { info.state = 'hidden'; info.reason = 'InstancedMesh.count is 0'; return; }
      if (!box) { info.state = 'unknown'; info.reason = 'no geometry bounds'; return; }
      // project the 8 corners
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, front = 0;
      for (const c of boxCorners(box)) {
        const p = apply(vp, c[0]!, c[1]!, c[2]!);
        if (p[3] > 1e-6) { front++; const x = p[0] / p[3], y = p[1] / p[3]; minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
      }
      if (front === 0) { info.state = 'hidden'; info.reason = 'behind the camera'; return; }
      if (front === 8 && (maxX < -1 || minX > 1 || maxY < -1 || minY > 1)) { info.state = 'hidden'; info.reason = `outside the view (${maxX < -1 ? 'left' : minX > 1 ? 'right' : maxY < -1 ? 'below' : 'above'})`; return; }
      const far = camera.far, near = camera.near;
      if (distance - Math.hypot(...size) / 2 > far) { info.state = 'hidden'; info.reason = `farther than camera.far (${far})`; return; }
      if (distance + Math.hypot(...size) / 2 < near) { info.state = 'hidden'; info.reason = `closer than camera.near (${near})`; return; }
      if (front === 8) {
        // cut off at an edge: measured on the mesh's own points (box corners overshoot for turned objects)
        // flat things (ground, walls, backdrops) are meant to run past the edges
        const gb = o.geometry?.boundingBox ?? (o.geometry?.computeBoundingBox?.(), o.geometry?.boundingBox);
        const dims = gb ? [gb.max.x - gb.min.x, gb.max.y - gb.min.y, gb.max.z - gb.min.z].sort((p: number, q: number) => p - q) : null;
        const flat = !!dims && dims[2] > 0 && dims[0] < dims[2] * 0.01;
        if (!flat && (minX < -1 || maxX > 1 || minY < -1 || maxY > 1)) {
          let ex = [minX, minY, maxX, maxY];
          const pos = o.geometry?.attributes?.position;
          if (pos && !o.isInstancedMesh && !o.isBatchedMesh && !o.isSkinnedMesh && !o.morphTargetInfluences?.length) {
            const m = o.matrixWorld.elements, stride = Math.max(1, Math.floor(pos.count / 2000));
            let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity, all = true;
            for (let i = 0; i < pos.count; i += stride) {
              const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
              const p = apply(vp, m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
              if (p[3] <= 1e-6) { all = false; break; }
              const px = p[0] / p[3], py = p[1] / p[3];
              a = Math.min(a, px); b = Math.min(b, py); c = Math.max(c, px); d = Math.max(d, py);
            }
            if (all && Number.isFinite(a)) ex = [a, b, c, d];
          }
          const w = ex[2]! - ex[0]!, h = ex[3]! - ex[1]!, cut: string[] = [];
          if (ex[0]! < -1 && -1 - ex[0]! > w * 0.02) cut.push('left');
          if (ex[2]! > 1 && ex[2]! - 1 > w * 0.02) cut.push('right');
          if (ex[3]! > 1 && ex[3]! - 1 > h * 0.02) cut.push('top');
          if (ex[1]! < -1 && -1 - ex[1]! > h * 0.02) cut.push('bottom');
          if (cut.length) info.cut = cut;
        }
        info.rect = [minX, minY, maxX, maxY].map(n => Math.max(-1, Math.min(1, n)));
      }
    });

    // ---- id pass: every object drawn in its own flat colour, to measure what really covers the picture ----
    let occlusion = 'not measured';
    let background = null as number | null;
    const THREE = renderer && renderer.isWebGLRenderer ? await getThree() : null;
    if (renderer && !renderer.isWebGLRenderer) occlusion = 'not measured on WebGPURenderer yet (bounds only)';
    else if (!THREE) occlusion = "not measured: the page's three module is not reachable (a bundled build); bounds only";
    else {
      const size = renderer.getDrawingBufferSize(new THREE.Vector2());
      const scale = Math.min(1, 480 / Math.max(1, size.x));
      const W = Math.max(1, Math.round(size.x * scale)), H = Math.max(1, Math.round(size.y * scale));
      const rt = new THREE.WebGLRenderTarget(W, H);
      const saved = { bg: scene.background, fog: scene.fog, override: scene.overrideMaterial, target: renderer.getRenderTarget(), clear: renderer.getClearColor(new THREE.Color()), alpha: renderer.getClearAlpha(), autoClear: renderer.autoClear, xr: renderer.xr && renderer.xr.enabled };
      const swapped: { o: any; mat: any; instanceColor: any; visible: boolean }[] = [];
      const made: any[] = [];
      const idMat = (info: Info, depthOnly: boolean) => {
        const o = info.obj;
        const src = Array.isArray(o.material) ? o.material[0] : o.material;
        const c = new THREE.Color();
        c.setRGB((info.id & 255) / 255, ((info.id >> 8) & 255) / 255, ((info.id >> 16) & 255) / 255);
        let m: any;
        if (o.isSprite) m = new THREE.SpriteMaterial({ color: c, sizeAttenuation: src?.sizeAttenuation ?? true, rotation: src?.rotation ?? 0 });
        else if (o.isPoints) m = new THREE.PointsMaterial({ color: c, size: src?.size ?? 1, sizeAttenuation: src?.sizeAttenuation ?? true });
        else if (o.isLine) m = new THREE.LineBasicMaterial({ color: c });
        else m = new THREE.MeshBasicMaterial({ color: c, side: src?.side ?? 0, wireframe: !!src?.wireframe });
        m.toneMapped = false; m.fog = false; m.transparent = false; m.blending = 0; m.depthTest = true; m.depthWrite = true;
        if (depthOnly) m.colorWrite = false;
        made.push(m);
        return Array.isArray(o.material) ? o.material.map(() => m) : m;
      };
      const read = () => {
        renderer.setRenderTarget(rt);
        renderer.setClearColor(0x000000, 1);
        renderer.clear(true, true, true);
        renderer.render(scene, camera);
        const buf = new Uint8Array(W * H * 4);
        renderer.readRenderTargetPixels(rt, 0, 0, W, H, buf);
        return buf;
      };
      try {
        if (renderer.xr) renderer.xr.enabled = false;
        renderer.autoClear = false;
        scene.background = null; scene.fog = null; scene.overrideMaterial = null;
        for (const info of infos) swapped.push({ o: info.obj, mat: info.obj.material, instanceColor: info.obj.instanceColor, visible: info.obj.visible });
        // pass 1: solid objects
        for (const info of infos) {
          info.obj.material = idMat(info, false);
          if (info.obj.instanceColor) info.obj.instanceColor = null;
          if (info.seeThrough) info.obj.visible = false;
        }
        const solid = read();
        // pass 2: see-through objects (glows, glass) over the solid depth, so they never count as hiding what is behind them
        let glass: Uint8Array | null = null;
        if (infos.some(i => i.seeThrough && i.state === 'visible')) {
          for (const info of infos) {
            const s = swapped.find(x => x.o === info.obj)!;
            info.obj.visible = s.visible;
            if (!info.seeThrough) info.obj.material = idMat(info, true);
          }
          glass = read();
        }
        const counts = new Map<number, number>();
        const count = (buf: Uint8Array) => { for (let i = 0; i < buf.length; i += 4) { const id = buf[i]! | (buf[i + 1]! << 8) | (buf[i + 2]! << 16); if (id) counts.set(id, (counts.get(id) || 0) + 1); } };
        count(solid);
        if (glass) count(glass);
        const total = W * H;
        let covered = 0;
        for (let i = 0; i < solid.length; i += 4) if (solid[i]! | solid[i + 1]! | solid[i + 2]!) covered++;
        background = round((1 - covered / total) * 100, 1);
        for (const info of infos) {
          info.share = round(((counts.get(info.id) || 0) / total) * 100, 2);
          if (info.state === 'visible' && info.share === 0) {
            info.state = 'hidden';
            let by: Info | undefined;
            const sparse = info.obj.isPoints || info.obj.isLine;
            if (info.rect && !sparse) {
              // 3x3 samples inside its screen box: covered only if most of them belong to one other object
              const votes = new Map<number, number>();
              let inside = 0;
              for (const fx of [0.25, 0.5, 0.75]) for (const fy of [0.25, 0.5, 0.75]) {
                const nx = info.rect[0]! + (info.rect[2]! - info.rect[0]!) * fx, ny = info.rect[1]! + (info.rect[3]! - info.rect[1]!) * fy;
                if (nx < -1 || nx > 1 || ny < -1 || ny > 1) continue;
                inside++;
                const px = Math.round((nx * 0.5 + 0.5) * (W - 1)), py = Math.round((ny * 0.5 + 0.5) * (H - 1));
                const k = (py * W + px) * 4;
                const id = solid[k]! | (solid[k + 1]! << 8) | (solid[k + 2]! << 16);
                if (id && id !== info.id) votes.set(id, (votes.get(id) || 0) + 1);
              }
              let bestId = 0, best = 0;
              for (const [id, n] of votes) if (n > best) { best = n; bestId = id; }
              if (inside >= 3 && best >= Math.ceil(inside * 0.6)) by = byId.get(bestId);
            }
            info.reason = by ? `covered by ${by.label}` : sparse ? 'no pixels on screen (points or lines out of view, or too small)' : 'no pixels on screen (too small, or mostly out of view)';
          }
        }
        occlusion = 'measured';
      } catch (e) {
        occlusion = `not measured: ${(e as Error).message}`;
      } finally {
        for (const s of swapped) { s.o.material = s.mat; s.o.instanceColor = s.instanceColor; s.o.visible = s.visible; }
        scene.background = saved.bg; scene.fog = saved.fog; scene.overrideMaterial = saved.override;
        renderer.setRenderTarget(saved.target);
        renderer.setClearColor(saved.clear, saved.alpha);
        renderer.autoClear = saved.autoClear;
        if (renderer.xr) renderer.xr.enabled = saved.xr;
        for (const m of made) m.dispose();
        rt.dispose();
      }
    }

    const visible = infos.filter(i => i.state === 'visible').sort((a, b) => b.share - a.share || a.distance - b.distance);
    const hidden = infos.filter(i => i.state !== 'visible');
    const pick = (i: Info) => ({ label: i.label, type: i.type, share: i.share, size: i.size, distance: i.distance, reason: i.reason, seeThrough: i.seeThrough, customShader: i.custom, rect: i.rect, cut: i.cut });
    return {
      camera: cameraInfo(camera),
      occlusion,
      background,
      total: infos.length,
      visible: visible.slice(0, opts.maxObjects).map(pick),
      visibleMore: Math.max(0, visible.length - opts.maxObjects),
      hidden: hidden.slice(0, opts.maxObjects).map(pick),
      hiddenMore: Math.max(0, hidden.length - opts.maxObjects),
    };
  }

  /** Objects that surround the camera (sky domes, inside-out spheres): background, not content. */
  function enclosing(o: any, at: number[]): boolean {
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    if (mats.some((m: any) => m && m.side === 1 /* BackSide */)) return true;
    const b = worldBox(o);
    return !!b && [0, 1, 2].every(i => at[i]! > b.min[i]! && at[i]! < b.max[i]!) && o.isMesh && !(b.max[1]! - b.min[1]! < 0.001);
  }

  /** Bounds of everything visible, for preset views. */
  function sceneBounds() {
    const { scene, camera } = tp.main();
    if (!scene) return null;
    scene.updateMatrixWorld();
    const at = camera ? cameraInfo(camera)!.position : [0, 0, 0];
    const solid: any[] = [], flat: any[] = [];
    scene.traverse((o: any) => {
      if (!o.isMesh) return;
      for (let p = o; p; p = p.parent) if (!p.visible) return;
      if (enclosing(o, at)) return;
      const b = worldBox(o);
      if (!b) return;
      const d = [0, 1, 2].map(i => b.max[i]! - b.min[i]!).sort((x, y) => x - y);
      (d[2]! > 0 && d[0]! < d[2]! * 0.01 ? flat : solid).push(b);
    });
    // flat backdrops (ground, water, cloud layers far larger than the rest) would shrink the subject to a dot
    let box: Box = null;
    for (const b of solid) { box = growBox(box, b.min); box = growBox(box, b.max); }
    const size = (x: any) => x ? Math.max(...[0, 1, 2].map(i => x.max[i]! - x.min[i]!)) : 0;
    const limit = box ? size(box) * 3 : Infinity;
    for (const b of flat) if (size(b) <= limit) { box = growBox(box, b.min); box = growBox(box, b.max); }
    if (!box) for (const b of flat) { box = growBox(box, b.min); box = growBox(box, b.max); }
    return box;
  }

  /** Draw the scene from another camera position (plain render, no post-processing), then restore the camera. */
  function renderView(v: { position: number[]; lookAt: number[]; up?: number[]; fov?: number }) {
    const { scene, camera, renderer } = tp.main();
    if (!scene || !camera || !renderer) throw new Error('No three.js scene, camera and renderer found.');
    const saved = { p: camera.position.toArray(), q: camera.quaternion.toArray(), up: camera.up.toArray(), fov: camera.fov, near: camera.near, far: camera.far };
    const dist = Math.hypot(v.position[0]! - v.lookAt[0]!, v.position[1]! - v.lookAt[1]!, v.position[2]! - v.lookAt[2]!);
    const restore = () => {
      camera.position.fromArray(saved.p); camera.quaternion.fromArray(saved.q); camera.up.fromArray(saved.up);
      if (saved.fov !== undefined) camera.fov = saved.fov;
      camera.near = saved.near; camera.far = saved.far;
      camera.updateProjectionMatrix(); camera.updateMatrixWorld();
    };
    const at = cameraInfo(camera)!.position;
    const hiddenDomes: any[] = [];
    scene.traverse((o: any) => { if (o.isMesh && o.visible && enclosing(o, at)) { hiddenDomes.push(o); o.visible = false; } });
    const restoreDomes = () => { for (const o of hiddenDomes) o.visible = true; };
    try {
      camera.position.fromArray(v.position);
      camera.up.fromArray(v.up ?? [0, 1, 0]);
      camera.lookAt(v.lookAt[0], v.lookAt[1], v.lookAt[2]);
      if (v.fov && camera.isPerspectiveCamera) camera.fov = v.fov;
      camera.far = Math.max(camera.far, dist * 4);
      camera.near = Math.min(camera.near, Math.max(dist / 1000, 0.001));
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld();
      renderer.setRenderTarget(null);
      renderer.render(scene, camera);
    } catch (e) {
      restore();
      restoreDomes();
      throw e;
    }
    restoreDomes();
    return restore;
  }

  let restoreView: (() => void) | null = null;

  /** Name labels over the canvas for the most visible objects. */
  function showLabels(items: { label: string; share: number; rect: number[] | null }[]) {
    hideLabels();
    const canvas = [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0];
    if (!canvas) return 0;
    const r = canvas.getBoundingClientRect();
    const layer = document.createElement('div');
    layer.id = '__tp_labels';
    layer.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;pointer-events:none;z-index:2147483647;font:600 12px/1.2 system-ui,sans-serif`;
    let n = 0;
    for (const it of items) {
      if (!it.rect) continue;
      const x = ((it.rect[0]! + it.rect[2]!) / 2 * 0.5 + 0.5) * r.width;
      const y = (1 - ((it.rect[1]! + it.rect[3]!) / 2 * 0.5 + 0.5)) * r.height;
      const box = document.createElement('div');
      const bx = (it.rect[0]! * 0.5 + 0.5) * r.width, by = (1 - (it.rect[3]! * 0.5 + 0.5)) * r.height;
      const bw = (it.rect[2]! - it.rect[0]!) * 0.5 * r.width, bh = (it.rect[3]! - it.rect[1]!) * 0.5 * r.height;
      box.style.cssText = `position:absolute;left:${bx}px;top:${by}px;width:${bw}px;height:${bh}px;border:1px dashed rgba(255,214,10,.9)`;
      const tag = document.createElement('div');
      tag.textContent = `${it.label.replace(/^"|"$/g, '')} ${it.share}%`;
      tag.style.cssText = `position:absolute;left:${x}px;top:${y}px;transform:translate(-50%,-50%);background:rgba(0,0,0,.75);color:#ffd60a;padding:2px 6px;border-radius:4px;white-space:nowrap`;
      layer.append(box, tag);
      n++;
    }
    document.body.appendChild(layer);
    return n;
  }
  function hideLabels() { document.getElementById('__tp_labels')?.remove(); }

  async function loadImage(src: string) { const img = new Image(); img.src = src; await img.decode(); return img; }

  /** Pixel difference between two PNGs (data URLs): share of changed pixels and a highlighted diff picture. */
  async function diff(aUrl: string, bUrl: string) {
    const [a, b] = await Promise.all([loadImage(aUrl), loadImage(bUrl)]);
    const W = Math.min(640, b.naturalWidth), H = Math.round(W * b.naturalHeight / b.naturalWidth);
    const ca = document.createElement('canvas'); ca.width = W; ca.height = H;
    const cb = document.createElement('canvas'); cb.width = W; cb.height = H;
    const ga = ca.getContext('2d', { willReadFrequently: true })!, gb = cb.getContext('2d', { willReadFrequently: true })!;
    ga.drawImage(a, 0, 0, W, H); gb.drawImage(b, 0, 0, W, H);
    const da = ga.getImageData(0, 0, W, H), db = gb.getImageData(0, 0, W, H);
    const out = gb.createImageData(W, H);
    let changed = 0, sum = 0;
    for (let i = 0; i < da.data.length; i += 4) {
      const d = Math.abs(da.data[i]! - db.data[i]!) + Math.abs(da.data[i + 1]! - db.data[i + 1]!) + Math.abs(da.data[i + 2]! - db.data[i + 2]!);
      sum += d;
      const grey = (db.data[i]! * 0.3 + db.data[i + 1]! * 0.59 + db.data[i + 2]! * 0.11) * 0.45;
      if (d > 48) { changed++; out.data[i] = 255; out.data[i + 1] = 40; out.data[i + 2] = 40; }
      else { out.data[i] = grey; out.data[i + 1] = grey; out.data[i + 2] = grey; }
      out.data[i + 3] = 255;
    }
    gb.putImageData(out, 0, 0);
    const n = da.data.length / 4;
    return { changed: round((changed / n) * 100, 2), meanDiff: round(sum / n / 3, 1), sizeMatch: a.naturalWidth / a.naturalHeight === b.naturalWidth / b.naturalHeight, image: cb.toDataURL('image/png') };
  }

  /** Several PNGs side by side with captions, as one picture. */
  async function sheet(items: { url: string; caption: string }[], cols: number) {
    const imgs = await Promise.all(items.map(i => loadImage(i.url)));
    if (cols === 0) {
      // side by side at one height, each keeping its shape (desktop next to phone)
      const h = 420, cap = 22, gap = 8;
      const ws = imgs.map(img => Math.round(h * img.naturalWidth / img.naturalHeight));
      const c = document.createElement('canvas'); c.width = ws.reduce((t, w) => t + w + gap, gap); c.height = h + cap + gap;
      const g = c.getContext('2d')!;
      g.fillStyle = '#111'; g.fillRect(0, 0, c.width, c.height);
      g.font = '600 14px system-ui,sans-serif'; g.fillStyle = '#ffd60a';
      let x = gap;
      imgs.forEach((img, i) => { g.fillText(items[i]!.caption, x, 16); g.drawImage(img, x, cap, ws[i]!, h); x += ws[i]! + gap; });
      return c.toDataURL('image/png');
    }
    const cw = 480, ch = Math.round(cw * imgs[0]!.naturalHeight / imgs[0]!.naturalWidth), cap = 22;
    const rows = Math.ceil(items.length / cols);
    const c = document.createElement('canvas'); c.width = cw * cols; c.height = (ch + cap) * rows;
    const g = c.getContext('2d')!;
    g.fillStyle = '#111'; g.fillRect(0, 0, c.width, c.height);
    g.font = '600 14px system-ui,sans-serif'; g.fillStyle = '#ffd60a';
    imgs.forEach((img, i) => {
      const x = (i % cols) * cw, y = Math.floor(i / cols) * (ch + cap);
      g.fillText(items[i]!.caption, x + 8, y + 16);
      g.drawImage(img, x, y + cap, cw, ch);
    });
    return c.toDataURL('image/png');
  }

  /** Where a named object is on screen, in CSS pixels of the viewport (centre of its bounds). */
  function screenPoint(name: string) {
    const { scene, camera, renderer } = tp.main();
    if (!scene || !camera) return { error: 'No three.js scene and camera found on this page.' };
    const o = scene.getObjectByName(name);
    if (!o) {
      const names: string[] = [];
      scene.traverse((x: any) => { if (x.name && names.length < 30) names.push(x.name); });
      return { error: `No object named "${name}".${names.length ? ` Named objects: ${names.join(', ')}` : ' No object in the scene has a name.'}` };
    }
    scene.updateMatrixWorld();
    camera.updateMatrixWorld();
    let box: Box = null;
    o.traverse((x: any) => { if (!drawable(x)) return; const b = worldBox(x); if (b) { box = growBox(box, b.min); box = growBox(box, b.max); } });
    const c: number[] = box ? [0, 1, 2].map(i => (box!.min[i]! + box!.max[i]!) / 2) : o.getWorldPosition(new o.position.constructor()).toArray();
    const vp = mul(camera.projectionMatrix.elements, camera.matrixWorldInverse.elements);
    const p = apply(vp, c[0]!, c[1]!, c[2]!);
    if (p[3] <= 1e-6) return { error: `"${name}" is behind the camera.` };
    const nx = p[0] / p[3], ny = p[1] / p[3];
    if (nx < -1 || nx > 1 || ny < -1 || ny > 1) return { error: `"${name}" is outside the view.` };
    const canvas = renderer && renderer.domElement ? renderer.domElement : document.querySelector('canvas');
    const r = canvas.getBoundingClientRect();
    // layout pixels -> what the screen shows (a phone may show the page zoomed out)
    const vv = window.visualViewport;
    const sc = vv ? vv.scale : 1, ox = vv ? vv.offsetLeft : 0, oy = vv ? vv.offsetTop : 0, vw = vv ? vv.width : innerWidth, vh = vv ? vv.height : innerHeight;
    const lx = r.left + (nx * 0.5 + 0.5) * r.width - ox, ly = r.top + (0.5 - ny * 0.5) * r.height - oy;
    if (lx < 0 || ly < 0 || lx > vw || ly > vh) return { error: `"${name}" is on the canvas but that part is scrolled out of the window.` };
    return { x: Math.round(lx * sc), y: Math.round(ly * sc) };
  }

  w.__tpi = {
    analyze, sceneBounds, getThree, cameraInfo, showLabels, hideLabels, diff, sheet, screenPoint,
    view(v: any) { restoreView = renderView(v); },
    restore() { if (restoreView) { restoreView(); restoreView = null; } const { scene, camera, renderer } = tp.main(); if (scene && camera && renderer) { renderer.setRenderTarget(null); renderer.render(scene, camera); } },
  };
}
