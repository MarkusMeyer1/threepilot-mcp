import { stopServers } from './devserver.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { tools } from './tools/index.js';
import { explainError } from './tool.js';
import { closeBrowser } from './browser.js';
import { closeAllSessions } from './session.js';
import { ownVersion } from './paths.js';
import { z } from 'zod';
import { GUIDES, readGuide } from './guides.js';

const INSTRUCTIONS = `threepilot-mcp lets you build and ship three.js pages (games, websites, 3D graphics, motion) and see what they really draw.
Loop: write or edit the page, call open, read the verdict, issues and hints, fix, call open again until OK.
The page stays open after open: use look to inspect objects and views, interact to play inputs, eval to read state, perf to measure.
Before writing from scratch, call create for a working template; before guessing an API, call docs.
When it looks right, call export: PNG, MP4, GIF, transparent WebM, one offline HTML file, embed code or an itch.io zip.
Guides: docs with guide "workflow" (which tool when) or "not-visible" (checklist when nothing shows).
Everything runs locally and offline; three.js loaded from a CDN is served from a local copy.`;

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export function createServer(): McpServer {
  const server = new McpServer({ name: 'threepilot-mcp', version: ownVersion() }, { instructions: INSTRUCTIONS });
  for (const tool of tools) {
    server.registerTool(tool.name, {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.input,
      annotations: { readOnlyHint: tool.readOnly, destructiveHint: false, openWorldHint: tool.openWorld ?? false },
    }, async (args: any) => {
      try {
        const r = await tool.run(args);
        const content: Content[] = [{ type: 'text', text: r.text }];
        for (const img of r.images ?? []) content.push({ type: 'image', data: img.toString('base64'), mimeType: 'image/png' });
        return { content };
      } catch (e) {
        return { isError: true, content: [{ type: 'text' as const, text: `${tool.name} failed: ${explainError(e)}` }] };
      }
    });
  }
  for (const g of GUIDES) {
    const uri = `threepilot://guide/${g.name}`;
    server.registerResource(g.name, uri, { title: g.title, description: g.description, mimeType: 'text/markdown' },
      async () => ({ contents: [{ uri, mimeType: 'text/markdown', text: readGuide(g.name) }] }));
    if (g.name === 'workflow') continue;
    const fix = g.name === 'not-visible';
    server.registerPrompt(g.name, {
      title: g.title,
      description: g.description,
      argsSchema: fix
        ? { target: z.string().optional().describe('The page that shows nothing (file, URL).') }
        : { idea: z.string().optional().describe('What you want to make, in your own words.') },
    }, async (args: { idea?: string; target?: string }) => {
      const ask = fix
        ? `Something does not show on ${args.target ? `the page ${args.target}` : 'my three.js page'}. Find out why with the threepilot tools (open, then look) and fix it, going down this checklist:`
        : `${args.idea ? `I want to make: ${args.idea}\n\n` : ''}Build it with the threepilot tools, following these steps. Call open after every edit until it says OK, and tell me in plain words what you made and how to use it.`;
      return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text: `${ask}\n\n${readGuide(g.name)}` } }] };
    });
  }
  return server;
}

export async function startStdio(): Promise<void> {
  // stdout carries the MCP protocol: send any library logging to stderr
  console.log = console.info = console.debug = (...a: unknown[]) => console.error(...a);
  const server = createServer();
  const transport = new StdioServerTransport();
  const shutdown = async () => { stopServers(); await closeAllSessions(); await closeBrowser(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('close', shutdown);
  await server.connect(transport);
}
