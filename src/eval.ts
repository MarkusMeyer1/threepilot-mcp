import { z } from 'zod';
import { defineTool } from './tool.js';
import { optionalTarget } from './schemas.js';
import { getSession, stepFrames, logMark, logSince, dropSession, pageTime, type Session } from './session.js';
import { ensureInspector } from './look.js';

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => unknown;

/** A single expression returns its value; statements need `return`. Throws a readable error for code that does not parse. */
export function functionBody(code: string): string {
  try {
    new AsyncFunction(`return (${code}\n)`);
    return `return (${code}\n);`;
  } catch {
    try {
      new AsyncFunction(code);
    } catch (e) {
      throw new Error(`The code does not parse: ${(e as Error).message}`);
    }
    return code;
  }
}

/** Turns any page value into short, JSON-safe data: three.js objects become summaries, cycles and huge values are cut. */
export function pageSerializer() {
  const w = window as any;
  if (w.__tpe) return;
  const num = (n: number) => (Number.isFinite(n) ? (Number.isInteger(n) ? n : Number(n.toPrecision(6))) : String(n));
  const vec = (v: any) => v.toArray().map(num);
  const hex = (c: any) => `#${c.getHexString()}`;

  function object3D(o: any, depth: number) {
    const out: any = { type: o.type, name: o.name || undefined, id: o.id, visible: o.visible,
      position: vec(o.position), rotation: o.rotation.toArray().slice(0, 3).map(num), scale: vec(o.scale) };
    if (o.isInstancedMesh) out.count = o.count;
    if (o.geometry) out.geometry = geometry(o.geometry);
    if (o.material) out.material = Array.isArray(o.material) ? o.material.map(material) : material(o.material);
    if (o.isCamera) Object.assign(out, { fov: o.fov, near: o.near, far: o.far, zoom: o.zoom });
    if (o.isLight) Object.assign(out, { color: o.color && hex(o.color), intensity: num(o.intensity) });
    if (o.children.length) out.children = depth === 0
      ? o.children.slice(0, 20).map((c: any) => `${c.type}${c.name ? ` "${c.name}"` : ''}`).concat(o.children.length > 20 ? [`...${o.children.length - 20} more`] : [])
      : o.children.length;
    return out;
  }
  function geometry(g: any) {
    const pos = g.attributes && g.attributes.position;
    return { type: g.type, vertices: pos ? pos.count : 0, indexed: !!g.index };
  }
  function material(m: any) {
    const out: any = { type: m.type, name: m.name || undefined };
    if (m.color) out.color = hex(m.color);
    if (m.map) out.map = texture(m.map);
    if (m.transparent) { out.transparent = true; out.opacity = num(m.opacity); }
    if (m.wireframe) out.wireframe = true;
    if (m.uniforms) out.uniforms = Object.keys(m.uniforms);
    return out;
  }
  function texture(t: any) {
    const img = t.image;
    return { type: t.type === undefined ? 'Texture' : t.constructor?.name || 'Texture', name: t.name || undefined, size: img && img.width ? `${img.width}x${img.height}` : undefined };
  }

  function ser(v: any, depth: number, seen: WeakSet<object>): any {
    if (v === null || typeof v === 'boolean') return v;
    if (v === undefined) return '[undefined]';
    if (typeof v === 'number') return num(v);
    if (typeof v === 'bigint') return `${v}n`;
    if (typeof v === 'string') return v.length > 2000 ? `${v.slice(0, 2000)}...(${v.length} chars)` : v;
    if (typeof v === 'symbol') return String(v);
    if (typeof v === 'function') return `[function ${v.name || 'anonymous'}]`;
    if (seen.has(v)) return '[circular]';
    seen.add(v);
    if (v.isVector2 || v.isVector3 || v.isVector4 || v.isQuaternion) return vec(v);
    if (v.isEuler) return v.toArray().slice(0, 3).map(num).concat([v.order]);
    if (v.isColor) return hex(v);
    if (v.isMatrix3 || v.isMatrix4) return v.toArray().map(num);
    if (v.isBox3) return { min: vec(v.min), max: vec(v.max) };
    if (v.isObject3D) return object3D(v, depth);
    if (v.isMaterial) return material(v);
    if (v.isBufferGeometry) return geometry(v);
    if (v.isTexture) return texture(v);
    if (v === window) return '[Window]';
    if (typeof Node !== 'undefined' && v instanceof Node) {
      const el = v as Element;
      return el.tagName ? `<${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${typeof el.className === 'string' && el.className ? `.${el.className.trim().split(/\s+/).join('.')}` : ''}>` : `[${v.nodeName}]`;
    }
    if (v instanceof Error) return `${v.name}: ${v.message}`;
    if (v instanceof Date) return v.toISOString();
    if (v instanceof RegExp) return String(v);
    if (ArrayBuffer.isView(v)) {
      const a = Array.from(v as unknown as ArrayLike<number>);
      return { [v.constructor.name]: a.length, first: a.slice(0, 20).map(num) };
    }
    if (depth >= 4) return Array.isArray(v) ? `[array of ${v.length}]` : `[${v.constructor?.name || 'object'}]`;
    if (Array.isArray(v)) {
      const out = v.slice(0, 50).map(x => ser(x, depth + 1, seen));
      if (v.length > 50) out.push(`...${v.length - 50} more`);
      return out;
    }
    if (v instanceof Map) return { Map: ser([...v.entries()], depth + 1, seen) };
    if (v instanceof Set) return { Set: ser([...v.values()], depth + 1, seen) };
    const out: any = {};
    const keys = Object.keys(v);
    for (const k of keys.slice(0, 50)) {
      try { out[k] = ser(v[k], depth + 1, seen); } catch { out[k] = '[unreadable]'; }
    }
    if (keys.length > 50) out['...'] = `${keys.length - 50} more keys`;
    const name = v.constructor?.name;
    return name && name !== 'Object' && !keys.length ? `[${name}]` : out;
  }
  w.__tpe = { ser: (v: any) => ser(v, 0, new WeakSet()) };
}

/** The page-side runner: helpers in scope, console output captured, result serialized. */
export function runner(body: string): string {
  return `(async () => {
  const tp = window.__tp;
  const { scene, camera, renderer } = tp.main();
  const THREE = await window.__tpi.getThree().catch(() => null);
  const find = name => (scene ? scene.getObjectByName(name) : undefined);
  const logs = [];
  const kept = {};
  for (const k of ['log', 'info', 'warn', 'debug']) {
    kept[k] = console[k];
    console[k] = (...a) => { if (logs.length < 100) logs.push((k === 'log' || k === 'info' ? '' : k + ': ') + a.map(x => typeof x === 'string' ? x : JSON.stringify(window.__tpe.ser(x))).join(' ')); };
  }
  try {
    const value = await (async function (scene, camera, renderer, THREE, find) {
${body}
    }).call(window, scene, camera, renderer, THREE, find);
    return { ok: true, value: window.__tpe.ser(value), isUndefined: value === undefined, truthy: !!value, logs };
  } catch (e) {
    const stack = String((e && e.stack) || '').split('\\n').slice(1).filter(l => /https?:/.test(l)).slice(0, 3).map(l => l.trim());
    return { ok: false, error: e instanceof Error ? e.name + ': ' + e.message : 'thrown: ' + JSON.stringify(window.__tpe.ser(e)), stack, logs };
  } finally {
    Object.assign(console, kept);
  }
})()`;
}

export interface EvalResult { ok: boolean; value?: unknown; isUndefined?: boolean; truthy?: boolean; error?: string; stack?: string[]; logs: string[] }

export const evalInput = {
  target: optionalTarget,
  code: z.string().min(1).describe('JavaScript run in the page. In scope: scene, camera, renderer (the ones the page draws with), THREE (the page\'s own three module) and find(name) (scene.getObjectByName). A single expression returns its value; for several statements use return. await works.'),
  frames: z.number().int().min(0).max(3600).optional().describe('Frames to advance after the code runs, so changes take effect (default 0). Time is virtual: requestAnimationFrame and the animation loop only move with frames.'),
  timeout: z.number().min(1).max(120).optional().describe('Seconds to wait for the code (default 10).'),
  maxChars: z.number().int().min(200).max(100000).optional().describe('Longest result text (default 4000).'),
  screenshot: z.boolean().optional().describe('Also return a screenshot after the code (and frames) ran (default false).'),
};

/** JSON with short arrays of plain values kept on one line, to keep answers small. */
export function compact(v: unknown): string {
  const text = JSON.stringify(v, null, 2) ?? 'undefined';
  return text.replace(/\[\s*\n([^\[\]{}]*?)\n\s*\]/g, (all, inner: string) => {
    const one = `[${inner.split('\n').map(l => l.trim()).join(' ')}]`;
    return one.length <= 120 ? one : all;
  });
}

async function pageAnswers(s: Session): Promise<boolean> {
  const r = await Promise.race([s.page.evaluate(() => 1).catch(() => 0), new Promise<number>(res => setTimeout(() => res(0), 1500).unref())]);
  return r === 1;
}

export const evalTool = defineTool({
  name: 'eval',
  title: 'Run JavaScript in the open page',
  description: 'Runs JavaScript in the open page and returns the result as short text: read game state, check an object\'s position or material, change a value and advance frames. three.js objects come back as summaries (type, name, position, material, children). console.log output during the call is returned too.',
  input: evalInput,
  positional: 'code',
  readOnly: false,
  async run(args) {
    const body = functionBody(args.code);
    const s = await getSession(args.target);
    const mark = logMark(s);
    await ensureInspector(s);
    if ((await pageTime(s)) === 0) await stepFrames(s, 1); // until the first frame, the page has not told us its camera
    await s.page.evaluate(`(${pageSerializer.toString()})()`);
    const timeout = (args.timeout ?? 10) * 1000;
    const result = await Promise.race([
      s.page.evaluate(runner(body)) as Promise<EvalResult>,
      new Promise<'timeout'>(res => setTimeout(() => res('timeout'), timeout).unref()),
    ]);
    if (result === 'timeout') {
      if (await pageAnswers(s)) {
        return { text: `eval: the code did not finish in ${timeout / 1000} s. It may wait for something that never comes, such as requestAnimationFrame (time is virtual here: use frames instead) or a network request. The page is still open.`, ok: false };
      }
      await dropSession(s);
      return { text: `eval: the page stopped answering after ${timeout / 1000} s (an endless loop?). The page was closed; call open again.`, ok: false };
    }

    const lines: string[] = [];
    const max = args.maxChars ?? 4000;
    if (result.ok) {
      let text = result.isUndefined ? 'undefined' : compact(result.value);
      if (text.length > max) text = `${text.slice(0, max)}\n...(cut at ${max} of ${text.length} characters; return less, or raise maxChars)`;
      lines.push(text);
    } else {
      lines.push(`error: ${result.error}`);
      for (const l of result.stack ?? []) lines.push(`  ${l}`);
    }
    if (result.logs.length) {
      lines.push('console:');
      for (const l of result.logs) lines.push(`- ${l.length > 500 ? `${l.slice(0, 500)}...` : l}`);
    }
    const images: Buffer[] = [];
    if (args.frames) await stepFrames(s, args.frames);
    if (args.frames || args.screenshot) lines.push(`time: ${(await pageTime(s)).toFixed(2)} s${args.frames ? ` (after ${args.frames} frame(s))` : ''}`);
    if (args.screenshot) {
      const shot = await s.page.screenshot({ type: 'png' });
      images.push(shot);
    }
    for (const n of await logSince(s, mark)) lines.push(`page: ${n}`);
    return { text: lines.join('\n'), images, ok: result.ok, json: result };
  },
});
