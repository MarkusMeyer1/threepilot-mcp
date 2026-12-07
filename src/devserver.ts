import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

/** Dev servers started by open (start: "npm run dev"), kept running until threepilot stops. */
const servers = new Map<string, { proc: ChildProcess; output: string[] }>();

async function responds(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return r.status < 500;
  } catch {
    return false;
  }
}

/** Starts `command` (in the working folder, with the system shell) unless `url` already answers, and waits until it does. */
export async function ensureServer(command: string, url: string, timeoutMs = 90000): Promise<string | null> {
  if (await responds(url)) return servers.has(command) ? null : `${url} was already running, so "${command}" was not started.`;
  let entry = servers.get(command);
  if (!entry || entry.proc.exitCode !== null) {
    // shell: true uses cmd.exe on Windows and /bin/sh elsewhere; detached gives a process group to stop as one
    const proc = spawn(command, { shell: true, cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', env: { ...process.env, BROWSER: 'none', FORCE_COLOR: '0' } });
    entry = { proc, output: [] };
    const keep = (d: Buffer) => { for (const l of d.toString().split(/\r?\n/)) if (l.trim()) { entry!.output.push(l.replace(/\x1b\[[0-9;]*m/g, '')); if (entry!.output.length > 40) entry!.output.shift(); } };
    proc.stdout!.on('data', keep);
    proc.stderr!.on('data', keep);
    servers.set(command, entry);
  }
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await responds(url)) return `started "${command}" (it keeps running until threepilot stops)`;
    if (entry.proc.exitCode !== null) {
      servers.delete(command);
      throw new Error(`"${command}" stopped (exit code ${entry.proc.exitCode}) before ${url} answered:\n${entry.output.slice(-8).join('\n')}`);
    }
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error(`${url} did not answer within ${timeoutMs / 1000} s after starting "${command}". Is the port right? Last output:\n${entry.output.slice(-8).join('\n')}`);
}

export function stopServers(): void {
  for (const { proc } of servers.values()) {
    if (proc.exitCode !== null || !proc.pid) continue;
    try {
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
      else process.kill(-proc.pid, 'SIGTERM');
    } catch { /* already gone */ }
  }
  servers.clear();
}
