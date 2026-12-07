import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium, type Browser, type LaunchOptions } from 'playwright-core';
import { playwrightCli } from './paths.js';

export interface BrowserHandle {
  browser: Browser;
  name: string;
  version: string;
}

interface Candidate {
  name: string;
  options: LaunchOptions;
}

const ARGS = ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'];

/** Browsers already on this machine, best first. Nothing is downloaded at this stage. */
function localCandidates(): Candidate[] {
  const list: Candidate[] = [
    { name: 'Google Chrome', options: { channel: 'chrome' } },
    { name: 'Microsoft Edge', options: { channel: 'msedge' } },
  ];
  const home = os.homedir();
  const paths: Record<string, [string, string][]> = {
    darwin: [
      ['Chromium', '/Applications/Chromium.app/Contents/MacOS/Chromium'],
      ['Brave', '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
    ],
    linux: [
      ['Chromium', '/usr/bin/chromium'],
      ['Chromium', '/usr/bin/chromium-browser'],
      ['Chromium', '/snap/bin/chromium'],
      ['Brave', '/usr/bin/brave-browser'],
    ],
    win32: [
      ['Brave', path.join(process.env['PROGRAMFILES'] ?? 'C:\\Program Files', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')],
      ['Chromium', path.join(process.env['LOCALAPPDATA'] ?? path.join(home, 'AppData', 'Local'), 'Chromium', 'Application', 'chrome.exe')],
    ],
  };
  for (const [name, executablePath] of paths[process.platform] ?? []) {
    if (fs.existsSync(executablePath)) list.push({ name, options: { executablePath } });
  }
  return list;
}

function fromEnv(): Candidate | null {
  const v = process.env['THREEPILOT_BROWSER'];
  if (!v) return null;
  if (v === 'chrome' || v === 'msedge') return { name: v, options: { channel: v } };
  if (v === 'chromium') return { name: 'Chromium headless shell', options: {} };
  return { name: path.basename(v), options: { executablePath: v } };
}

let lastLaunchError = '';

async function tryLaunch(c: Candidate): Promise<BrowserHandle | null> {
  try {
    const browser = await chromium.launch({ headless: true, args: ARGS, ...c.options });
    return { browser, name: c.name, version: browser.version() };
  } catch (e) {
    lastLaunchError = String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 300);
    return null;
  }
}

/** Downloads only Playwright's headless shell (no full browser). Progress goes to stderr, never stdout. */
function installHeadlessShell(): Promise<void> {
  process.stderr.write('threepilot-mcp: no Chrome, Edge or Chromium found, downloading a headless Chromium once...\n');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [playwrightCli(), 'install', '--only-shell', 'chromium'], { stdio: ['ignore', 2, 2] });
    child.on('error', reject);
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`browser download failed (exit ${code})`))));
  });
}

let current: Promise<BrowserHandle> | null = null;

async function launch(): Promise<BrowserHandle> {
  const forced = fromEnv();
  if (forced) {
    let h = await tryLaunch(forced);
    // THREEPILOT_BROWSER=chromium asks for the headless shell: download it once if it is missing
    if (!h && process.env['THREEPILOT_BROWSER'] === 'chromium') { await installHeadlessShell(); h = await tryLaunch(forced); }
    if (h) return h;
    throw new Error(`THREEPILOT_BROWSER=${process.env['THREEPILOT_BROWSER']} could not be launched: ${lastLaunchError}`);
  }
  for (const c of localCandidates()) {
    const h = await tryLaunch(c);
    if (h) return h;
  }
  const shell: Candidate = { name: 'Chromium headless shell', options: {} };
  const existing = await tryLaunch(shell);
  if (existing) return existing;
  await installHeadlessShell();
  const installed = await tryLaunch(shell);
  if (installed) return installed;
  throw new Error(`No browser could be launched (${lastLaunchError}). Install Google Chrome, or set THREEPILOT_BROWSER to a Chromium-based browser path.`);
}

/** One shared browser per process; relaunched if it was closed or crashed. */
export async function getBrowser(): Promise<BrowserHandle> {
  if (current) {
    const h = await current.catch(() => null);
    if (h && h.browser.isConnected()) return h;
  }
  current = launch();
  return current;
}

export async function closeBrowser(): Promise<void> {
  if (!current) return;
  const h = await current.catch(() => null);
  current = null;
  await h?.browser.close().catch(() => {});
}
