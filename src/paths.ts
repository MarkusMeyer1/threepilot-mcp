import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Root folder of an installed package, found by walking up from its resolved entry point. */
export function packageRoot(name: string): string {
  let dir = path.dirname(fileURLToPath(import.meta.resolve(name)));
  for (;;) {
    const pkg = path.join(dir, 'package.json');
    if (fs.existsSync(pkg)) {
      try {
        if (JSON.parse(fs.readFileSync(pkg, 'utf8')).name === name) return dir;
      } catch { /* keep walking */ }
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`Could not find the folder of package ${name}`);
    dir = parent;
  }
}

export const threeRoot = () => packageRoot('three');
export const threeVersion = (): string => JSON.parse(fs.readFileSync(path.join(threeRoot(), 'package.json'), 'utf8')).version;
export const mediabunnyBundle = () => path.join(packageRoot('mediabunny'), 'dist/bundles/mediabunny.cjs');
export const playwrightCli = () => path.join(packageRoot('playwright-core'), 'cli.js');
export const ownVersion = (): string =>
  JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version;

/** "a/b c.html" style URL path from a file inside root, on every OS. */
export function urlPath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).map(encodeURIComponent).join('/');
}

/** True when child is root itself or inside it. */
export function isInside(root: string, child: string): boolean {
  const rel = path.relative(root, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The three.js a project uses: its own node_modules/three when installed, else the bundled one. */
export function projectThree(dir: string = process.cwd()): { root: string; version: string; own: boolean } {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    const pkg = path.join(d, 'node_modules', 'three', 'package.json');
    const ours = path.join(threeRoot(), 'package.json');
    if (fs.existsSync(pkg) && path.resolve(pkg) !== path.resolve(ours)) {
      try { return { root: path.dirname(pkg), version: JSON.parse(fs.readFileSync(pkg, 'utf8')).version, own: true }; } catch { /* ignore */ }
    }
    if (path.dirname(d) === d) break;
  }
  return { root: threeRoot(), version: threeVersion(), own: false };
}

/** Folder of this package (templates, data). */
export const ownRoot = () => path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
