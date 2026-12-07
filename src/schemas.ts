import { z } from 'zod';

/** Shared input rules: the MCP tools and the CLI validate with the same schemas, so a bad value never passes silently. */
export const target = z.string().min(1).describe('Path to an HTML file, or an http(s) URL such as a running dev server (http://localhost:5173).');
export const optionalTarget = z.string().min(1).optional().describe('Page to use. Default: the page from the last open call.');
export const width = z.number().int().min(16).max(7680).optional().describe('Viewport width in CSS pixels (default 1280).');
export const height = z.number().int().min(16).max(7680).optional().describe('Viewport height in CSS pixels (default 720).');
export const allowNetwork = z.boolean().optional().describe('Allow the page to reach the internet. Default false (offline).');
export const root = z.string().optional().describe('Folder served as the site root for a file target. Default: the working folder.');
export const device = z.enum(['desktop', 'phone', 'tablet']).optional().describe('desktop (default), phone (390x844, touch, 3x pixels) or tablet (820x1180, touch, 2x pixels).');
export const seconds = z.number().min(0).max(600);

export const openInput = {
  target, width, height, device, allowNetwork, root,
  start: z.string().max(300).optional().describe('Command that starts the dev server, e.g. "npm run dev": run in the working folder when target (its address) does not answer yet, then kept running.'),
  at: z.array(seconds).min(1).max(6).optional().describe('Seconds of animation time to capture (default [0.5, 2]). The page stays open at the last one.'),
  screenshot: z.boolean().optional().describe('Return the screenshot image (default true). Use false if you cannot read images; the text report is complete on its own.'),
};

export const exportInput = {
  target: z.string().min(1).describe('HTML file, http(s) URL (a running dev server), or a Vite project folder (built first, into a temporary folder).'),
  width, height, allowNetwork, root,
  format: z.enum(['png', 'mp4', 'webm', 'gif', 'frames', 'sheet', 'html', 'embed', 'itch'])
    .describe('png: still picture. mp4: video (H.264). webm: video, with transparency if transparent. gif: looping animation. frames: PNG sequence for video editors. sheet: many moments in one picture. html: the whole page as one offline file. embed: folder with that file, a poster and paste-in code for Webflow, Framer, WordPress, React. itch: zip ready for itch.io.'),
  out: z.string().optional().describe('Output file (a folder for frames and embed). Default threepilot-out/<name>.<ext>.'),
  transparent: z.boolean().optional().describe('png, webm, frames, sheet: no background (scene.background removed, see-through canvas), for compositing over video or a page.'),
  aspect: z.enum(['16:9', '9:16', '1:1', '4:5']).optional().describe('Picture shape for social and video: 16:9 (YouTube), 9:16 (Reels, TikTok, Shorts), 1:1, 4:5 (feed). Ignored when width or height is given.'),
  resolution: z.enum(['720p', '1080p', '1440p', '4k']).optional().describe('Size of the short side with aspect (default 1080p): 4k gives 3840x2160 at 16:9.'),
  scale: z.number().min(1).max(4).optional().describe('png only: pixel density, 2 gives a 2x sharper image (4 for print).'),
  at: seconds.optional().describe('png and embed poster: the moment in seconds (default 1). sheet: where it starts. html, itch: seconds to run while collecting the files the page loads (default 2).'),
  seconds: z.number().min(0.1).max(600).optional().describe('mp4, webm, gif, frames, sheet: length in seconds (default 5; gif 3).'),
  fps: z.number().int().min(1).max(120).optional().describe('mp4, webm, gif, frames: frames per second (default 30; gif 15).'),
  count: z.number().int().min(2).max(48).optional().describe('sheet: number of moments (default 12).'),
  title: z.string().max(120).optional().describe('html, embed, itch: page title.'),
};

/** Parse CLI strings into typed values and validate them with a zod shape; throws a readable error listing every bad value. */
export function validateCli<S extends z.ZodRawShape>(shape: S, raw: Record<string, unknown>): z.infer<z.ZodObject<S>> {
  const coerced: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    const field = shape[k];
    if (!field) throw new Error(`Unknown option --${k}`);
    coerced[k] = typeof v === 'string' ? coerce(field as unknown as z.ZodType, v) : v;
  }
  const result = z.object(shape).strict().safeParse(coerced);
  if (!result.success) {
    const lines = result.error.issues.map(i => `--${i.path.join('.') || '?'}: ${i.message}`);
    throw new Error(`Invalid option value:\n  ${lines.join('\n  ')}`);
  }
  return result.data;
}

function coerce(schema: z.ZodType, v: string): unknown {
  const inner = unwrap(schema);
  const t = v.trim();
  if (inner instanceof z.ZodNumber) return t === '' ? NaN : Number(t);
  if (inner instanceof z.ZodBoolean) return t === 'true' ? true : t === 'false' ? false : v;
  if ((inner instanceof z.ZodArray || inner instanceof z.ZodObject || inner instanceof z.ZodUnion) && /^[[{]/.test(t)) {
    try { return JSON.parse(t); } catch { throw new Error(`Option value is not valid JSON: ${t.slice(0, 80)}`); }
  }
  if (inner instanceof z.ZodArray) {
    const el = unwrap((inner as z.ZodArray<z.ZodType>).element as z.ZodType);
    const parts = t.split(',').map(s => s.trim());
    return el instanceof z.ZodNumber ? parts.map(s => (s === '' ? NaN : Number(s))) : parts;
  }
  return v;
}

function unwrap(schema: z.ZodType): z.ZodType {
  let s: z.ZodType = schema;
  while (s instanceof z.ZodOptional || s instanceof z.ZodDefault) s = (s as z.ZodOptional<z.ZodType>).unwrap() as z.ZodType;
  return s;
}
