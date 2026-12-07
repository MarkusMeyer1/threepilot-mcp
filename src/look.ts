import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { defineTool } from './tool.js';
import { optionalTarget, seconds } from './schemas.js';
import { getSession, openPage, settleLog, stepTo, stepFrames, logMark, logSince, pageTime, type Session } from './session.js';
import { pageInspector } from './inspector.js';

export async function ensureInspector(s: Session): Promise<void> {
  await s.page.evaluate(`(${pageInspector.toString()})()`);
}

const VIEWS = {
  front: { dir: [0, 0, 1], up: [0, 1, 0] },
  back: { dir: [0, 0, -1], up: [0, 1, 0] },
  left: { dir: [-1, 0, 0], up: [0, 1, 0] },
  right: { dir: [1, 0, 0], up: [0, 1, 0] },
  top: { dir: [0, 1, 0], up: [0, 0, -1] },
  bottom: { dir: [0, -1, 0], up: [0, 0, 1] },
  iso: { dir: [0.62, 0.48, 0.62], up: [0, 1, 0] },
} as const;
type ViewName = keyof typeof VIEWS;

const vec3 = z.tuple([z.number(), z.number(), z.number()]);

export const lookInput = {
  target: optionalTarget,
  at: seconds.optional().describe('Move the animation forward to this time in seconds before looking (it cannot go back).'),
  views: z.array(z.enum(Object.keys(VIEWS) as [ViewName, ...ViewName[]])).max(7).optional()
    .describe('Extra pictures from fixed directions around the whole scene, returned as one sheet: front, back, left, right, top, bottom, iso.'),
  camera: z.object({ position: vec3, lookAt: vec3, fov: z.number().min(1).max(179).optional() }).optional()
    .describe('One extra picture from this camera position, looking at lookAt (world units).'),
  devices: z.array(z.enum(['desktop', 'phone', 'tablet'])).min(1).max(3).optional()
    .describe('Also open the page on these screens (desktop 1280x720, phone 390x844, tablet 820x1180) at the same moment: one picture side by side, and what each screen cuts off.'),
  annotate: z.boolean().optional().describe('Write object names and screen share on the screenshot (default false).'),
  compare: z.string().optional().describe('"previous" to compare with the last screenshot of this page, or a path to a reference picture (a mockup, a render). Returns the changed share and a diff picture.'),
  objects: z.number().int().min(1).max(100).optional().describe('How many objects to list in each group (default 15).'),
  screenshot: z.boolean().optional().describe('Return pictures (default true). The text is complete without them.'),
};

interface Item { label: string; type: string; share: number; size: number[]; distance: number; reason?: string; seeThrough: boolean; customShader: boolean; rect: number[] | null; cut?: string[] }
interface Analysis {
  error?: string;
  camera: { type: string; name: string; position: number[]; direction: number[]; fov: number | null; near: number; far: number } | null;
  occlusion: string; background: number | null; total: number;
  visible: Item[]; visibleMore: number; hidden: Item[]; hiddenMore: number;
}

const dataUrl = (b: Buffer) => `data:image/png;base64,${b.toString('base64')}`;
const fromDataUrl = (u: string) => Buffer.from(u.split(',')[1]!, 'base64');
const fmt = (v: number[]) => `(${v.map(n => +n.toFixed(2)).join(', ')})`;

export const lookTool = defineTool({
  name: 'look',
  title: 'Look at the open page',
  description: 'Inspects the open page: which objects are on screen and how much of the picture each covers, which are not visible and why (hidden, behind the camera, outside the view, covered by another object, zero scale), the camera, extra pictures from other directions, labels on the screenshot, and a comparison with the previous picture or a reference image.',
  input: lookInput,
  positional: 'target',
  readOnly: true,
  async run(args) {
    const s = await getSession(args.target);
    const mark = logMark(s);
    await ensureInspector(s);
    const notes: string[] = [];
    if (args.at !== undefined) {
      const r = await stepTo(s, args.at);
      if (r.wentBack) notes.push(`The page is already past ${args.at} s and cannot go back; call open again to start over.`);
    }
    if ((await pageTime(s)) === 0) await stepFrames(s, 1); // a page opened just now has not drawn yet
    const t = await pageTime(s);
    const a: Analysis = await s.page.evaluate(o => (window as any).__tpi.analyze(o), { maxObjects: args.objects ?? 15 });
    if (a.error) return { text: `look: ${a.error}`, ok: false };

    // main picture, optionally labelled
    // `shot` stays clean (used for comparisons); labels go on a separate picture
    const shot = await s.page.screenshot({ type: 'png' });
    let labelled = 0;
    let shown = shot;
    if (args.annotate) {
      labelled = await s.page.evaluate(items => (window as any).__tpi.showLabels(items), a.visible);
      shown = await s.page.screenshot({ type: 'png' });
      await s.page.evaluate(() => (window as any).__tpi.hideLabels());
    }
    const images: Buffer[] = [shown];
    const lines: string[] = [];
    const c = a.camera;
    lines.push(`look  ${s.target} at ${t.toFixed(2)} s`);
    if (c) lines.push(`camera: ${c.type}${c.name ? ` "${c.name}"` : ''} at ${fmt(c.position)} looking ${fmt(c.direction)}${c.fov ? ` · fov ${c.fov}` : ''} · near ${c.near} · far ${c.far}`);
    lines.push(`objects: ${a.total} drawable · ${a.visible.length + a.visibleMore} visible · ${a.hidden.length + a.hiddenMore} not visible · occlusion ${a.occlusion}${a.background !== null ? ` · background ${a.background}% of the picture` : ''}`);
    if (a.visible.length) {
      lines.push(`on screen (share of the picture):`);
      for (const i of a.visible) {
        const extra = [i.cut ? `cut off at the ${i.cut.join(' and ')} edge` : '', i.seeThrough ? 'see-through' : '', i.customShader ? 'custom shader: area estimated from its plain shape' : ''].filter(Boolean).join(', ');
        lines.push(`- ${i.label} ${i.type} · ${a.occlusion === 'measured' ? `${i.share}%` : 'in view'} · size ${i.size.join('×')} · ${i.distance} away${extra ? ` · ${extra}` : ''}`);
      }
      if (a.visibleMore) lines.push(`- ...and ${a.visibleMore} more`);
    }
    if (a.hidden.length) {
      lines.push('not visible:');
      for (const i of a.hidden) lines.push(`- ${i.label} ${i.type} · ${i.reason}`);
      if (a.hiddenMore) lines.push(`- ...and ${a.hiddenMore} more`);
    }
    if (args.annotate) lines.push(`labels: ${labelled} object(s) labelled on the screenshot`);

    // other directions
    const views: { name: string; v: { position: number[]; lookAt: number[]; up?: number[]; fov?: number } }[] = [];
    if (args.views?.length || args.camera) {
      const b: { min: number[]; max: number[] } | null = await s.page.evaluate(() => (window as any).__tpi.sceneBounds());
      if (args.views?.length && !b) notes.push('No visible geometry, so the preset views were skipped.');
      if (b && args.views) {
        const center = [0, 1, 2].map(i => (b.min[i]! + b.max[i]!) / 2);
        const radius = Math.max(0.01, Math.hypot(...[0, 1, 2].map(i => b.max[i]! - b.min[i]!)) / 2);
        const fov = c?.fov ?? 50;
        const dist = (radius / Math.sin((fov * Math.PI) / 360)) * 1.08;
        for (const name of args.views) {
          const { dir, up } = VIEWS[name];
          const len = Math.hypot(...dir);
          views.push({ name, v: { position: center.map((x, i) => x + (dir[i]! / len) * dist), lookAt: center, up: [...up] } });
        }
      }
      if (args.camera) views.push({ name: 'camera', v: { position: args.camera.position, lookAt: args.camera.lookAt, fov: args.camera.fov } });
      const shots: { url: string; caption: string }[] = [];
      for (const view of views) {
        await s.page.evaluate(v => (window as any).__tpi.view(v), view.v);
        const img = await s.page.screenshot({ type: 'png' });
        await s.page.evaluate(() => (window as any).__tpi.restore());
        shots.push({ url: dataUrl(img), caption: view.name === 'camera' ? `camera at ${fmt(view.v.position)}` : view.name });
      }
      if (shots.length) {
        const sheetUrl: string = await s.page.evaluate(([items, cols]) => (window as any).__tpi.sheet(items, cols), [shots, Math.min(3, shots.length)] as const);
        images.push(fromDataUrl(sheetUrl));
        lines.push(`views: ${shots.map(x => x.caption).join(', ')} (one sheet; plain render without post-processing or sky domes, framed on the meshes; the page camera was restored)`);
        if (c && c.type === 'OrthographicCamera') notes.push('The page uses an OrthographicCamera: views keep its zoom, so the scene may not fit the frame.');
      }
    }

    // other screens: the same page and moment on desktop, phone, tablet
    if (args.devices?.length) {
      const shots: { url: string; caption: string }[] = [];
      lines.push('screens:');
      for (const d of args.devices) {
        const ds = await openPage({ ...s.opts, device: d, width: undefined, height: undefined, scale: undefined, onPage: undefined });
        try {
          await ensureInspector(ds);
          await stepTo(ds, Math.max(t, 1 / 60));
          const da: Analysis = await ds.page.evaluate(o => (window as any).__tpi.analyze(o), { maxObjects: 50 });
          const img = await ds.page.screenshot({ type: 'png' });
          const vp = ds.page.viewportSize()!;
          if (da.error) { lines.push(`- ${d} ${vp.width}x${vp.height}: ${da.error}`); continue; }
          const cut = [...da.hidden.filter(i => /outside the view|behind the camera/.test(i.reason ?? '')).map(i => `${i.label} (not in view)`),
            ...da.visible.filter(i => i.cut).map(i => `${i.label} (${i.cut!.join(', ')} edge)`)];
          await settleLog(ds.log);
          const onScreen = da.visible.length + da.visibleMore;
          const errs = ds.log.errors.length ? ` · ${ds.log.errors.length} page error(s): ${ds.log.errors[0]!.text.split('\n')[0]!.slice(0, 120)}${ds.log.errors[0]!.at ? ` (at ${ds.log.errors[0]!.at})` : ''}` : '';
          lines.push(`- ${d} ${vp.width}x${vp.height}: ${onScreen} object(s) on screen${da.background !== null ? ` · background ${da.background}%` : ''}${cut.length ? ` · cut off: ${cut.slice(0, 6).join(', ')}${cut.length > 6 ? ` and ${cut.length - 6} more` : ''}` : ''}${errs}`);
          shots.push({ url: dataUrl(img), caption: `${d} ${vp.width}x${vp.height}` });
        } finally {
          await ds.close();
        }
      }
      if (shots.length) {
        const sheetUrl: string = await s.page.evaluate(([items]) => (window as any).__tpi.sheet(items, 0), [shots] as const);
        images.push(fromDataUrl(sheetUrl));
      }
    }

    // comparison
    if (args.compare) {
      let ref: Buffer | null = null;
      let refName = args.compare;
      if (args.compare === 'previous') {
        ref = s.lastShot;
        if (!ref) notes.push('There is no previous screenshot of this page yet to compare with.');
      } else {
        const p = path.resolve(args.compare);
        if (!fs.existsSync(p)) throw new Error(`Reference picture not found: ${args.compare}`);
        if (!/\.(png|jpe?g|webp)$/i.test(p)) throw new Error('The reference picture must be a .png, .jpg or .webp file.');
        const ext = path.extname(p).slice(1).toLowerCase().replace('jpg', 'jpeg');
        ref = fs.readFileSync(p);
        refName = path.basename(p);
        const d = await s.page.evaluate(([x, y]) => (window as any).__tpi.diff(x, y), [`data:image/${ext};base64,${ref.toString('base64')}`, dataUrl(shot)] as const);
        lines.push(`compare with ${refName}: ${d.changed}% of the picture differs · mean difference ${d.meanDiff}/255${d.sizeMatch ? '' : ' · different aspect ratio, the reference was stretched'}`);
        images.push(fromDataUrl(d.image));
        ref = null;
      }
      if (ref) {
        const d = await s.page.evaluate(([x, y]) => (window as any).__tpi.diff(x, y), [dataUrl(ref), dataUrl(shot)] as const);
        lines.push(`compare with previous screenshot: ${d.changed}% of the picture changed · mean difference ${d.meanDiff}/255 (red = changed)`);
        images.push(fromDataUrl(d.image));
      }
    }

    for (const n of await logSince(s, mark)) lines.push(`page: ${n}`);
    if (notes.length) { lines.push('notes:'); for (const n of notes) lines.push(`- ${n}`); }
    s.lastShot = shot;
    return { text: lines.join('\n'), images: args.screenshot === false ? [] : images, json: { time: t, ...a } };
  },
});
