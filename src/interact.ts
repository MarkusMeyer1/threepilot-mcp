import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { defineTool } from './tool.js';
import { optionalTarget } from './schemas.js';
import { getSession, openSession, stepFrames, logMark, logSince, pageTime, type Session } from './session.js';
import { ensureInspector } from './look.js';
import { functionBody, pageSerializer, runner, compact, type EvalResult } from './eval.js';
import { mediabunnyBundle } from './paths.js';

const pos = z.union([z.tuple([z.number(), z.number()]), z.string().min(1)])
  .describe('[x, y] in CSS pixels of the window, "center", or the name of a scene object (its centre on screen).');

export const stepSchema = z.object({
  press: z.string().optional().describe('Press a key and hold it for `frames` frames (default 6). Names: "Space", "Enter", "ArrowLeft", "KeyW", "Digit1", "Shift+A".'),
  down: z.string().optional().describe('Hold a key down until an up step.'),
  up: z.string().optional().describe('Release a key held with down.'),
  type: z.string().optional().describe('Type text into the focused element.'),
  click: pos.optional().describe('Click at a point or on a named object.'),
  button: z.enum(['left', 'right', 'middle']).optional().describe('Mouse button for click (default left).'),
  move: pos.optional().describe('Move the mouse to a point or object.'),
  drag: z.object({ from: pos, to: pos }).optional().describe('Press at from, move to to over `frames` frames (default 10), release.'),
  scroll: z.number().optional().describe('Turn the mouse wheel by this many pixels (positive scrolls down), at `at` (default the centre).'),
  at: pos.optional().describe('Where the mouse is for scroll.'),
  scrollTo: z.union([z.number(), z.string()]).optional().describe('Scroll the page to a position: pixels, "50%", "top" or "bottom".'),
  tap: pos.optional().describe('Touch tap (only with device phone or tablet).'),
  wait: z.number().min(0).max(600).optional().describe('Let the animation run for this many seconds.'),
  shot: z.string().optional().describe('Take a screenshot; the text is its label.'),
  eval: z.string().optional().describe('Run JavaScript (same scope as the eval tool) and report the value.'),
  check: z.string().optional().describe('Run JavaScript that must return true, e.g. "game.score === 1". A false value fails the run.'),
  frames: z.number().int().min(0).max(3600).optional().describe('Frames to run after this step (default 1 after an input, 0 after shot, eval and check).'),
}).strict();
type Step = z.infer<typeof stepSchema>;
const ACTIONS = ['press', 'down', 'up', 'type', 'click', 'move', 'drag', 'scroll', 'scrollTo', 'tap', 'wait', 'shot', 'eval', 'check'] as const;

export const interactInput = {
  target: optionalTarget,
  steps: z.array(stepSchema).min(1).max(300).optional()
    .describe('Inputs and checks, run in order. Each step has one action: press, down, up, type, click, move, drag, scroll, scrollTo, tap, wait, shot, eval or check.'),
  file: z.string().optional().describe('Run the steps saved in this JSON file (by save). Starts the page fresh unless restart is false.'),
  save: z.string().optional().describe('Save the steps to this JSON file, to run them again later with file (a repeatable play test).'),
  restart: z.boolean().optional().describe('Open the page again before the steps, so every run starts the same (default false; true with file).'),
  record: z.boolean().optional().describe('Record the whole run as an MP4 (saved outside the project; the path is returned).'),
  screenshot: z.boolean().optional().describe('Return pictures from shot steps, or one at the end if there are none (default true).'),
};

class StepError extends Error {}

const describePos = (p: Step['click']) => (Array.isArray(p) ? `(${p[0]}, ${p[1]})` : p === 'center' ? 'the centre' : `"${p}"`);

async function point(s: Session, p: NonNullable<Step['click']>): Promise<{ x: number; y: number }> {
  if (Array.isArray(p)) return { x: p[0], y: p[1] };
  if (p === 'center') { const v = s.page.viewportSize()!; return { x: v.width / 2, y: v.height / 2 }; }
  const r = await s.page.evaluate(n => (window as any).__tpi.screenPoint(n), p);
  if (r.error) throw new StepError(r.error);
  return r;
}

async function runCode(s: Session, code: string): Promise<EvalResult> {
  let body: string;
  try { body = functionBody(code); } catch (e) { throw new StepError((e as Error).message); }
  const r = await Promise.race([
    s.page.evaluate(runner(body)) as Promise<EvalResult>,
    new Promise<'timeout'>(res => setTimeout(() => res('timeout'), 10000).unref()),
  ]);
  if (r === 'timeout') throw new StepError('the code did not finish in 10 s (time is virtual: wait for frames with a wait step instead).');
  return r;
}

/** Let browser-side scrolling land: scroll events come with the next real frame. */
async function settleScroll(s: Session): Promise<number> {
  await s.page.waitForTimeout(40);
  let last = await s.page.evaluate(() => scrollY);
  for (let i = 0; i < 40; i++) {
    await s.page.waitForTimeout(30);
    const y = await s.page.evaluate(() => scrollY);
    if (y === last) return y;
    last = y;
  }
  return last;
}

/** Keys like Space and the arrows also scroll a long page unless the game calls preventDefault. */
async function keyScrolled(s: Session, before: number): Promise<string> {
  const after = await settleScroll(s);
  const d = Math.round(after - before);
  return d ? ` · the key also scrolled the page ${Math.abs(d)} px ${d > 0 ? 'down' : 'up'} (call event.preventDefault() in the key handler)` : '';
}

async function startRecording(s: Session): Promise<string | null> {
  await s.page.addScriptTag({ path: mediabunnyBundle() });
  return s.page.evaluate(async () => {
    const w = window as any, MB = w.Mediabunny, tp = w.__tp;
    const canvas = [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0];
    if (!canvas) return 'the page has no <canvas>';
    if (canvas.width % 2 || canvas.height % 2) return `the canvas is ${canvas.width}x${canvas.height}; video needs even sizes`;
    let codec: string | null = null;
    for (const c of ['avc', 'vp9', 'av1']) if (await MB.canEncodeVideo(c, { width: canvas.width, height: canvas.height })) { codec = c; break; }
    if (!codec) return 'this browser has no H.264, VP9 or AV1 encoder';
    const output = new MB.Output({ format: new MB.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new MB.BufferTarget() });
    const source = new MB.CanvasSource(canvas, { codec, quality: MB.QUALITY_HIGH });
    output.addVideoTrack(source, { frameRate: 60 });
    await output.start();
    let i = 0;
    await source.add(0, 1 / 60); // the picture as it is now
    i++;
    w.__tprec = {
      codec, width: canvas.width, height: canvas.height,
      async step(n: number, dt: number) {
        let draws = 0;
        for (let k = 0; k < n; k++) { draws = tp.step(1, dt); await source.add(i / 60, 1 / 60); i++; }
        return draws;
      },
      async finish() {
        await output.finalize();
        const bytes = new Uint8Array(output.target.buffer);
        let bin = '';
        for (let j = 0; j < bytes.length; j += 0x8000) bin += String.fromCharCode(...bytes.subarray(j, j + 0x8000));
        return { b64: btoa(bin), frames: i };
      },
    };
    return null;
  });
}

async function stopRecording(s: Session): Promise<{ b64: string; frames: number; codec: string; width: number; height: number } | null> {
  return s.page.evaluate(async () => {
    const w = window as any, rec = w.__tprec;
    if (!rec) return null;
    delete w.__tprec;
    const out = await rec.finish();
    return { ...out, codec: rec.codec, width: rec.width, height: rec.height };
  });
}

export const interactTool = defineTool({
  name: 'interact',
  title: 'Play inputs on the open page',
  description: 'Plays keyboard, mouse, touch and scroll inputs on the open page frame by frame, with checks on page state (game.score === 1) and screenshots between steps. Click or tap a scene object by its name. Save the steps to a file and run them again after every code change as a play test. Can record the run as an MP4.',
  input: interactInput,
  positional: 'target',
  readOnly: false,
  async run(args) {
    if (args.steps && args.file) throw new Error('Give steps or file, not both.');
    let steps: Step[];
    if (args.file) {
      const p = path.resolve(args.file);
      if (!fs.existsSync(p)) throw new Error(`Steps file not found: ${args.file}`);
      let raw: unknown;
      try { raw = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { throw new Error(`${args.file} is not valid JSON: ${(e as Error).message}`); }
      const list = Array.isArray(raw) ? raw : (raw as { steps?: unknown }).steps;
      const parsed = z.array(stepSchema).min(1).safeParse(list);
      if (!parsed.success) throw new Error(`${args.file} has invalid steps: ${parsed.error.issues.slice(0, 3).map(i => `step ${Number(i.path[0]) + 1}: ${i.message}`).join('; ')}`);
      steps = parsed.data;
    } else if (args.steps) {
      steps = args.steps;
    } else {
      throw new Error('Give steps (a list of inputs and checks) or file.');
    }
    steps.forEach((st, i) => {
      const acts = ACTIONS.filter(a => st[a] !== undefined);
      if (acts.length !== 1) throw new Error(`Step ${i + 1} must have exactly one action (${ACTIONS.join(', ')}); it has ${acts.length ? acts.join(' and ') : 'none'}.`);
    });

    let s = await getSession(args.target);
    if (args.restart ?? !!args.file) s = await openSession(s.opts);
    await ensureInspector(s);
    await s.page.evaluate(`(${pageSerializer.toString()})()`);
    if ((await pageTime(s)) === 0) await stepFrames(s, 1);
    const t0 = await pageTime(s);
    const lines: string[] = [];
    const notes: string[] = [];
    const shots: { label: string; png: Buffer }[] = [];
    let passed = 0, failed = 0, stopped = false;

    if (args.record) {
      const why = await startRecording(s);
      if (why) notes.push(`No video: ${why}.`);
    }

    const kb = s.page.keyboard, mouse = s.page.mouse;
    for (let i = 0; i < steps.length && !stopped; i++) {
      const st = steps[i]!;
      const n = `${i + 1}.`;
      const mark = logMark(s);
      const after = async (def: number) => { const f = st.frames ?? def; if (f) await stepFrames(s, f); return f; };
      try {
        const y0 = st.press !== undefined || st.down !== undefined || st.type !== undefined ? await s.page.evaluate(() => scrollY) : 0;
        if (st.press !== undefined) {
          const hold = st.frames ?? 6;
          await kb.down(st.press);
          if (hold) await stepFrames(s, hold);
          await kb.up(st.press);
          const moved = await keyScrolled(s, y0);
          await stepFrames(s, 1);
          lines.push(`${n} press ${st.press} (held ${hold} frame(s))${moved}`);
        } else if (st.down !== undefined) {
          await kb.down(st.down);
          const moved = await keyScrolled(s, y0);
          const f = await after(1);
          lines.push(`${n} key down ${st.down}${f ? ` · ${f} frame(s)` : ''}${moved}`);
        } else if (st.up !== undefined) {
          await kb.up(st.up); const f = await after(1);
          lines.push(`${n} key up ${st.up}${f ? ` · ${f} frame(s)` : ''}`);
        } else if (st.type !== undefined) {
          await kb.type(st.type);
          const moved = await keyScrolled(s, y0);
          await after(1);
          lines.push(`${n} type "${st.type.slice(0, 60)}"${moved}`);
        } else if (st.click !== undefined) {
          const p = await point(s, st.click);
          await mouse.click(p.x, p.y, { button: st.button ?? 'left' }); await after(1);
          lines.push(`${n} ${st.button && st.button !== 'left' ? `${st.button} ` : ''}click ${describePos(st.click)}${Array.isArray(st.click) ? '' : ` at (${p.x}, ${p.y})`}`);
        } else if (st.move !== undefined) {
          const p = await point(s, st.move);
          await mouse.move(p.x, p.y); await after(1);
          lines.push(`${n} move to ${describePos(st.move)}${Array.isArray(st.move) ? '' : ` at (${p.x}, ${p.y})`}`);
        } else if (st.drag !== undefined) {
          const a = await point(s, st.drag.from), b = await point(s, st.drag.to);
          const f = Math.max(1, st.frames ?? 10);
          await mouse.move(a.x, a.y);
          await mouse.down();
          for (let k = 1; k <= f; k++) {
            await mouse.move(a.x + ((b.x - a.x) * k) / f, a.y + ((b.y - a.y) * k) / f);
            await stepFrames(s, 1);
          }
          await mouse.up();
          await stepFrames(s, 1);
          lines.push(`${n} drag ${describePos(st.drag.from)} to ${describePos(st.drag.to)} over ${f} frame(s)`);
        } else if (st.scroll !== undefined) {
          const p = await point(s, st.at ?? 'center');
          await mouse.move(p.x, p.y);
          await mouse.wheel(0, st.scroll);
          await settleScroll(s); await after(1);
          lines.push(`${n} wheel ${st.scroll > 0 ? 'down' : 'up'} ${Math.abs(st.scroll)} px · page scroll ${await s.page.evaluate(() => Math.round(scrollY))} px`);
        } else if (st.scrollTo !== undefined) {
          const to = st.scrollTo;
          const y = await s.page.evaluate(v => {
            const max = Math.max(0, document.documentElement.scrollHeight - innerHeight);
            const y = typeof v === 'number' ? v : v === 'top' ? 0 : v === 'bottom' ? max : /^\d+(\.\d+)?%$/.test(v) ? (max * parseFloat(v)) / 100 : NaN;
            if (Number.isNaN(y)) return null;
            scrollTo({ top: y, behavior: 'instant' as ScrollBehavior });
            return max;
          }, to);
          if (y === null) throw new StepError(`scrollTo takes pixels, "50%", "top" or "bottom", not "${to}".`);
          await settleScroll(s); await after(1);
          const now = await s.page.evaluate(() => Math.round(scrollY));
          lines.push(`${n} scroll to ${to} · page scroll ${now} of ${Math.round(y)} px${y === 0 ? ' (the page does not scroll)' : ''}`);
        } else if (st.tap !== undefined) {
          if (s.device === 'desktop') throw new StepError('tap needs a touch device: open the page with device "phone" or "tablet", or use click.');
          const p = await point(s, st.tap);
          await s.page.touchscreen.tap(p.x, p.y); await after(1);
          lines.push(`${n} tap ${describePos(st.tap)}${Array.isArray(st.tap) ? '' : ` at (${p.x}, ${p.y})`}`);
        } else if (st.wait !== undefined) {
          const f = Math.round(st.wait * 60);
          if (f) await stepFrames(s, f);
          lines.push(`${n} wait ${st.wait} s (${f} frames)`);
        } else if (st.shot !== undefined) {
          shots.push({ label: st.shot || `step ${i + 1}`, png: await s.page.screenshot({ type: 'png' }) });
          await after(0);
          lines.push(`${n} screenshot "${st.shot || `step ${i + 1}`}" (picture ${shots.length})`);
        } else if (st.eval !== undefined) {
          const r = await runCode(s, st.eval);
          await after(0);
          if (!r.ok) throw new StepError(`eval ${st.eval.slice(0, 80)}: ${r.error}`);
          const v = r.isUndefined ? 'undefined' : compact(r.value);
          lines.push(`${n} eval ${st.eval.slice(0, 80)} → ${v.length > 300 ? `${v.slice(0, 300)}...` : v}`);
          for (const l of r.logs) lines.push(`   console: ${l.slice(0, 200)}`);
        } else if (st.check !== undefined) {
          const r = await runCode(s, st.check);
          await after(0);
          if (r.ok && r.truthy) { passed++; lines.push(`${n} PASS ${st.check.slice(0, 120)}`); }
          else {
            failed++;
            lines.push(`${n} FAIL ${st.check.slice(0, 120)} → ${r.ok ? `returned ${r.isUndefined ? 'undefined' : compact(r.value).slice(0, 200)}` : r.error}`);
          }
          for (const l of r.logs) lines.push(`   console: ${l.slice(0, 200)}`);
        }
      } catch (e) {
        if (!(e instanceof StepError)) {
          await s.page.evaluate(() => { delete (window as any).__tprec; }).catch(() => {});
          throw e;
        }
        failed++;
        stopped = true;
        lines.push(`${n} ERROR ${e.message} The remaining ${steps.length - i - 1} step(s) were not run.`);
      }
      for (const l of await logSince(s, mark)) lines.push(`   page: ${l}`);
    }

    const t1 = await pageTime(s);
    const head = `interact  ${s.target} · ${steps.length} step(s) · ${t0.toFixed(2)} s → ${t1.toFixed(2)} s${s.device !== 'desktop' ? ` · ${s.device}` : ''}`;
    const checks = passed + failed;
    const summary = checks ? `result: ${failed ? 'FAIL' : 'PASS'} · ${passed} of ${checks} check(s) passed` : 'result: done (no checks)';

    if (args.record) {
      const v = await stopRecording(s);
      if (v) {
        fs.mkdirSync(s.tempDir, { recursive: true });
        const file = path.join(s.tempDir, `${s.name}-interact-${Date.now()}.mp4`);
        const buf = Buffer.from(v.b64, 'base64');
        fs.writeFileSync(file, buf);
        lines.push(`video: ${file} · ${{ avc: 'H.264', vp9: 'VP9', av1: 'AV1' }[v.codec] ?? v.codec} · ${v.width}x${v.height} · ${v.frames} frames · ${(v.frames / 60).toFixed(2)} s · ${(buf.length / 1024).toFixed(0)} KB (canvas only)`);
      }
    }
    if (args.save) {
      const p = path.resolve(args.save);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, `${JSON.stringify({ target: s.target, device: s.device, steps }, null, 2)}\n`);
      lines.push(`saved steps: ${path.relative(process.cwd(), p) || p} (run again with file)`);
    }

    const images: Buffer[] = [];
    if (args.screenshot !== false) {
      if (!shots.length) images.push(await s.page.screenshot({ type: 'png' }));
      else if (shots.length <= 2) images.push(...shots.map(x => x.png));
      else {
        const url: string = await s.page.evaluate(([items, cols]) => (window as any).__tpi.sheet(items, cols), [shots.map(x => ({ url: `data:image/png;base64,${x.png.toString('base64')}`, caption: x.label })), 3] as const);
        images.push(Buffer.from(url.split(',')[1]!, 'base64'));
        notes.push(`The ${shots.length} screenshots are returned as one sheet.`);
      }
    }
    if (notes.length) { lines.push('notes:'); for (const x of notes) lines.push(`- ${x}`); }
    return { text: [head, ...lines, summary].join('\n'), images, ok: failed === 0, json: { passed, failed, steps: steps.length, time: [t0, t1] } };
  },
});
