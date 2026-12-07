import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { openPage } from './session.js';
import { threeVersion } from './paths.js';

/** URL prefix under which a job page can fetch the given local files (and nothing else). */
export const FILES = 'https://threepilot.files/';

/**
 * Runs work in a blank page that has three.js (and three/addons) through an import map, served
 * offline from the bundled copy. `files` maps names to local paths the page may fetch at FILES+name.
 */
export async function browserJob<T>(files: Record<string, string>, fn: (page: Page) => Promise<T>): Promise<T> {
  const dir = path.join(os.tmpdir(), 'threepilot-mcp', 'job');
  fs.mkdirSync(dir, { recursive: true });
  const v = threeVersion();
  const html = path.join(dir, 'job.html');
  fs.writeFileSync(html, `<!doctype html><html><head><meta charset="utf-8"><script type="importmap">{ "imports": { "three": "https://unpkg.com/three@${v}/build/three.module.js", "three/addons/": "https://unpkg.com/three@${v}/examples/jsm/" } }</script></head><body></body></html>`);
  const s = await openPage({ target: html, root: dir });
  try {
    await s.page.route(`${FILES}**`, route => {
      const name = decodeURIComponent(new URL(route.request().url()).pathname.slice(1));
      const p = files[name];
      if (p && fs.existsSync(p)) return route.fulfill({ path: p, headers: { 'access-control-allow-origin': '*' } });
      return route.fulfill({ status: 404, body: 'not found' });
    });
    return await fn(s.page);
  } finally {
    await s.close();
  }
}
