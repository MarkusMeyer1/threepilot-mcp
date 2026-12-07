#!/usr/bin/env node
import { stopServers } from './devserver.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { tools } from './tools/index.js';
import { explainError } from './tool.js';
import { validateCli } from './schemas.js';
import { closeBrowser } from './browser.js';
import { closeAllSessions } from './session.js';
import { ownVersion } from './paths.js';

function optionHelp(shape: z.ZodRawShape, positional?: string): string {
  return Object.entries(shape)
    .filter(([k]) => k !== positional)
    .map(([k, v]) => `    --${k.padEnd(13)} ${((v as z.ZodType).description ?? '').split('. ')[0]}`)
    .join('\n');
}

function help(): string {
  const list = tools.map(t => `  threepilot-mcp ${(t.name + (t.positional ? ` <${t.positional}>` : '')).padEnd(26)} ${t.title}`).join('\n');
  return `threepilot-mcp ${ownVersion()}: build, see, check and ship three.js, for any coding agent.

Usage (npx threepilot-mcp ...):
  threepilot-mcp                            start the MCP server on stdio (what agents run)
${list}
  threepilot-mcp help <tool>                options of one tool

Options take values (--width 800); lists are comma separated (--at 0.5,2) or JSON.
--json prints the full result as JSON. Exit code: 0 OK, 1 FAIL or error.`;
}

function closest(word: string, list: string[]): string | null {
  const dist = (a: string, b: string) => {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0]![j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    return d[a.length]![b.length]!;
  };
  let best: string | null = null, bestD = 3;
  for (const w of list) { const x = dist(word, w); if (x < bestD) { best = w; bestD = x; } }
  return best;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === 'mcp' || cmd === 'serve') {
    if (!cmd && process.stdin.isTTY) process.stderr.write('threepilot-mcp: MCP server on stdio. Run "threepilot-mcp help" for the command line.\n');
    const { startStdio } = await import('./mcp.js');
    await startStdio();
    return -1; // keep running
  }
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') { console.log(ownVersion()); return 0; }
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    const t = tools.find(x => x.name === argv[1]);
    console.log(t ? `${t.title}\n${t.description}\n\nOptions:\n${optionHelp(t.input, t.positional)}` : help());
    return 0;
  }
  const tool = tools.find(t => t.name === (cmd === 'check' ? 'open' : cmd));
  if (!tool) {
    const near = tools.find(t => t.name.startsWith(cmd.slice(0, 2)));
    console.error(`Unknown command: ${cmd}${near ? ` (did you mean ${near.name}?)` : ''}\n\n${help()}`);
    return 1;
  }
  const options: Record<string, { type: 'string' | 'boolean' }> = { json: { type: 'boolean' } };
  for (const [k, v] of Object.entries(tool.input)) {
    let inner: any = v;
    while (inner?.unwrap && inner.constructor?.name !== 'ZodArray') inner = inner.unwrap();
    options[k] = { type: inner instanceof z.ZodBoolean ? 'boolean' : 'string' };
  }
  let parsed;
  try {
    parsed = parseArgs({ args: argv.slice(1), allowPositionals: true, options, strict: true });
  } catch (e) {
    const bad = (e as Error).message.match(/Unknown option '--?([^']+)'/)?.[1];
    const near = bad ? closest(bad, Object.keys(options)) : null;
    console.error(bad ? `Unknown option --${bad}${near ? ` (did you mean --${near}?)` : ''}` : (e as Error).message);
    console.error(`Run "threepilot-mcp help ${tool.name}" for its options.`);
    return 1;
  }
  const { json, ...raw } = parsed.values as Record<string, unknown>;
  if (tool.positional && parsed.positionals[0] !== undefined) raw[tool.positional] = parsed.positionals[0];
  let args;
  try {
    args = validateCli(tool.input, raw);
  } catch (e) {
    console.error(`${(e as Error).message}\nRun "threepilot-mcp help ${tool.name}" for its options.`);
    return 1;
  }
  process.env['THREEPILOT_CLI'] = '1';
  const r = await tool.run(args);
  let pictures = '';
  if (tool.name !== 'open' && r.images?.length) {
    const dir = path.join(os.tmpdir(), 'threepilot-mcp', 'cli');
    fs.mkdirSync(dir, { recursive: true });
    const files = r.images.map((img, i) => {
      const f = path.join(dir, `${tool.name}-${Date.now()}-${i + 1}.png`);
      fs.writeFileSync(f, img);
      return f;
    });
    pictures = `\npictures: ${files.join(', ')}`;
  }
  console.log(json ? JSON.stringify(r.json ?? { text: r.text }, null, 2) : r.text + pictures);
  return r.ok === false ? 1 : 0;
}

main().then(
  async code => { if (code >= 0) { stopServers(); await closeAllSessions(); await closeBrowser(); process.exit(code); } },
  async e => { console.error(`threepilot-mcp: ${explainError(e)}`); stopServers(); await closeAllSessions(); await closeBrowser(); process.exit(1); },
);
