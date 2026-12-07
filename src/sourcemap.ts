import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Turns a page error's stack into the user's own file:line. Frames in three.js, node_modules and CDN
 * files are skipped; a script with a source map (Vite, esbuild, tsc) is mapped back to its source.
 */

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_VALUE = new Map([...B64].map((c, i) => [c, i]));

type Segment = [col: number, src: number, line: number, srcCol: number];

/** Decodes the "mappings" field of a version 3 source map, line by line. */
export function decodeMappings(mappings: string): Segment[][] {
  const lines: Segment[][] = [];
  let src = 0, line = 0, srcCol = 0;
  for (const text of mappings.split(';')) {
    const segs: Segment[] = [];
    let col = 0;
    for (const part of text.split(',')) {
      if (!part) continue;
      const v: number[] = [];
      let value = 0, shift = 0;
      for (const ch of part) {
        const d = B64_VALUE.get(ch);
        if (d === undefined) break;
        value += (d & 31) << shift;
        if (d & 32) { shift += 5; continue; }
        v.push(value & 1 ? -(value >>> 1) : value >>> 1);
        value = 0; shift = 0;
      }
      col += v[0] ?? 0;
      if (v.length >= 4) {
        src += v[1]!; line += v[2]!; srcCol += v[3]!;
        segs.push([col, src, line, srcCol]);
      }
    }
    lines.push(segs);
  }
  return lines;
}

interface Map3 { sources: string[]; sourceRoot?: string; lines: Segment[][]; base: string }

const VENDOR = /node_modules|\/\.vite\/deps\/|\/@vite\/|\/@fs\/.*\/three\/|three(?:\.module|\.core|\.webgpu|\.tsl|\.cjs)?(?:\.min)?\.js|\/build\/three|\/examples\/jsm\/|\/three\/addons\/|unpkg\.com|jsdelivr\.net|esm\.sh|skypack|jspm\.io/;
const FRAME = /((?:https?|file):\/\/[^\s()]+?):(\d+):(\d+)\)?\s*$/;

export interface Locator {
  /** Our own static server's origin and folder, to name local files without fetching them. */
  origin?: string | null;
  root?: string;
}

export function createLocator(base: Locator) {
  const maps = new Map<string, Promise<Map3 | null>>();

  const fetchText = async (url: string): Promise<string | null> => {
    try {
      if (url.startsWith('file:')) return fs.readFileSync(fileURLToPath(url), 'utf8');
      const u = new URL(url);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return null; // never reach out for this
      const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
      return r.ok ? await r.text() : null;
    } catch { return null; }
  };

  const loadMap = (url: string) => {
    let p = maps.get(url);
    if (!p) {
      p = (async () => {
        const code = await fetchText(url);
        const m = code?.match(/[#@]\s*sourceMappingURL=(\S+)\s*(?:\*\/)?\s*$/m) ?? null;
        if (!m) return null;
        const ref = m[1]!;
        let json: string | null;
        let mapUrl = url;
        if (ref.startsWith('data:')) {
          const comma = ref.indexOf(',');
          const body = ref.slice(comma + 1);
          json = /;base64/.test(ref.slice(0, comma)) ? Buffer.from(body, 'base64').toString('utf8') : decodeURIComponent(body);
        } else {
          mapUrl = new URL(ref, url).href;
          json = await fetchText(mapUrl);
        }
        if (!json) return null;
        const raw = JSON.parse(json);
        if (!Array.isArray(raw.sources) || typeof raw.mappings !== 'string') return null;
        return { sources: raw.sources, sourceRoot: raw.sourceRoot, lines: decodeMappings(raw.mappings), base: mapUrl };
      })().catch(() => null);
      maps.set(url, p);
    }
    return p;
  };

  /** A source or script URL as the user knows it: a path from the working folder when it is a local file. */
  const display = (where: string): string => {
    let file: string | null = null;
    if (where.startsWith('file:')) file = fileURLToPath(where);
    else if (path.isAbsolute(where)) file = where;
    else if (base.origin && base.root && where.startsWith(base.origin + '/')) {
      file = path.join(base.root, decodeURIComponent(where.slice(base.origin.length + 1).split(/[?#]/)[0]!));
    }
    if (file) {
      const rel = path.relative(process.cwd(), file);
      return rel && !rel.startsWith('..') ? rel.split(path.sep).join('/') : file;
    }
    try {
      const u = new URL(where);
      return u.pathname.replace(/^\//, '') || where;
    } catch { return where.replace(/^\//, ''); }
  };

  const one = async (url: string, line: number, col: number): Promise<string | null> => {
    if (VENDOR.test(url)) return null;
    const map = await loadMap(url);
    if (map) {
      const segs = map.lines[line - 1];
      let hit: Segment | undefined;
      for (const s of segs ?? []) { if (s[0] <= col - 1) hit = s; else break; }
      if (hit && map.sources[hit[1]] != null) {
        let src = map.sources[hit[1]]!;
        if (map.sourceRoot) src = map.sourceRoot.replace(/\/?$/, '/') + src;
        const abs = /^[a-z]+:/i.test(src) || path.isAbsolute(src) ? src : new URL(src, map.base).href;
        if (VENDOR.test(abs)) return null;
        // Vite names sources by absolute path on disk; check it exists before treating it as a file
        const where = path.isAbsolute(abs) && fs.existsSync(abs) ? abs : abs.startsWith('/') ? new URL(abs, map.base).href : abs;
        return `${display(where)}:${hit[2] + 1}:${hit[3] + 1}`;
      }
    }
    return `${display(url)}:${line}:${col}`;
  };

  return {
    /** The first frame of a stack that is the user's code, as file:line:col. */
    async stack(stack: string | undefined): Promise<string | null> {
      if (!stack) return null;
      for (const ln of stack.split('\n').slice(0, 15)) {
        const m = ln.match(FRAME);
        if (!m) continue;
        const at = await one(m[1]!, Number(m[2]), Number(m[3]));
        if (at) return at;
      }
      return null;
    },
    /** A console call's location (0-based line and column, as Playwright gives them). */
    async location(loc: { url: string; lineNumber: number; columnNumber: number } | undefined): Promise<string | null> {
      if (!loc?.url || !/^(https?|file):/.test(loc.url)) return null;
      return one(loc.url, loc.lineNumber + 1, loc.columnNumber + 1);
    },
  };
}
