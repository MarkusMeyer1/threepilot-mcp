import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { defineTool } from './tool.js';
import { projectThree, ownRoot } from './paths.js';

const templatesDir = () => path.join(ownRoot(), 'templates');

interface Template {
  for: string;
  about: string;
  edit: string;
  next: string;
  /** One HTML file (renamed with `file`) or a project folder. */
  single: boolean;
}

export const TEMPLATES: Record<string, Template> = {
  scene: {
    for: 'anyone starting out',
    about: 'Full-window 3D scene: orbit controls (drag to look around), lights, one model, resize and pixel ratio handled.',
    edit: 'Replace the "Model" mesh with your own objects.',
    next: 'open it; export png or mp4 when it looks right.',
    single: true,
  },
  hero: {
    for: 'web designers',
    about: 'Hero section for a website: headline and button over a transparent 3D canvas that follows its section size, reacts to the pointer, respects "reduce motion" and stops drawing when scrolled away. Paste it into Webflow, Framer or WordPress as custom code.',
    edit: 'Change the text in .copy and the "Hero shape" mesh.',
    next: 'open it with device desktop and phone; interact with scroll to check the rest of the page.',
    single: true,
  },
  scroll: {
    for: 'web designers',
    about: 'Scroll-driven scene: the camera flies along a path as the page scrolls past text panels; smooth, and instant with "reduce motion".',
    edit: 'Edit the text panels, the objects "Step 1-3" and the camera path points.',
    next: 'interact with scrollTo "50%" and "bottom", then look, to see each part of the path.',
    single: true,
  },
  product: {
    for: '3D artists, online shops',
    about: 'Product viewer: turntable that stops when the visitor drags, studio lighting without files, soft floor shadow, colour buttons, camera fitted to any model size.',
    edit: 'Set MODEL_URL to your .glb file and COLOR_PART to the mesh name the colour buttons change.',
    next: 'open it; perf to check the model weight; export png for a still.',
    single: true,
  },
  game: {
    for: 'game makers',
    about: 'Platformer: fixed 60 Hz physics, box collisions, arrows/WASD and Space, touch buttons on phones, coins and a score. window.game exposes score, player and rapierColliders() (Rapier and cannon-es ready box colliders).',
    edit: 'Edit LEVEL (boxes) and the coin positions; replace the "Player" box with a character.',
    next: 'interact: press ArrowRight with frames 40, then check "game.score > 0"; save the steps as a play test.',
    single: true,
  },
  motion: {
    for: 'motion designers',
    about: 'Seamless loop for social video in a fixed aspect ratio: everything moves with one 0-1 phase, so the last frame flows into the first.',
    edit: 'Change the orbs, colours, ASPECT and LOOP.',
    next: 'export mp4 with seconds = LOOP and a matching width and height.',
    single: true,
  },
  poster: {
    for: 'creative coders, print',
    about: 'Generative still: one picture per SEED, 1800 shapes in one InstancedMesh along a flow field, drawn once (no loop).',
    edit: 'Change SEED, COUNT, the palette and the flow field.',
    next: 'export png with scale 4 for print resolution.',
    single: true,
  },
  vite: {
    for: 'developers',
    about: 'Vite project with three from npm: the same scene as "scene", sized from its #app element.',
    edit: 'src/main.js',
    next: 'npm install, npm run dev, then open http://localhost:5173 (open, look and interact work on the dev server).',
    single: false,
  },
  r3f: {
    for: 'React developers',
    about: 'React Three Fiber project (Vite, React 19, @react-three/fiber 9, drei 10): a hoverable rotating model, ground, orbit controls.',
    edit: 'src/App.jsx',
    next: 'npm install, npm run dev, then open http://localhost:5173 (open, look and interact work on the dev server).',
    single: false,
  },
};
type TemplateName = keyof typeof TEMPLATES;

const ASPECTS = { '16:9': [16, 9], '9:16': [9, 16], '1:1': [1, 1], '4:5': [4, 5] } as const;
const EXAMPLES: Record<string, string> = { '16:9': '1920x1080', '9:16': '1080x1920', '1:1': '1080x1080', '4:5': '1080x1350' };

export const createInput = {
  template: z.enum(Object.keys(TEMPLATES) as [TemplateName, ...TemplateName[]]).optional()
    .describe('Starting point: scene, hero, scroll, product, game, motion, poster (one HTML file each), vite or r3f (project folders). Leave out to list them.'),
  dir: z.string().optional().describe('Folder to write into (default: the working folder). Created if missing.'),
  file: z.string().optional().describe('File name for one-file templates (default index.html).'),
  title: z.string().max(120).optional().describe('Page title (default from the template name).'),
  aspect: z.enum(Object.keys(ASPECTS) as [keyof typeof ASPECTS, ...(keyof typeof ASPECTS)[]]).optional().describe('motion only: 16:9 (default), 9:16, 1:1 or 4:5.'),
  loop: z.number().min(0.5).max(60).optional().describe('motion only: loop length in seconds (default 4).'),
};

function listFiles(dir: string, base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? listFiles(p, base) : [path.relative(base, p)];
  });
}

export const createTool = defineTool({
  name: 'create',
  title: 'Start from a working template',
  description: 'Writes a starting point that is known to work, for the user to change: a 3D scene, a website hero or scroll section, a product viewer, a game, a social-video loop, a generative poster, a Vite or a React Three Fiber project. Never overwrites files. Call without template to list them.',
  input: createInput,
  positional: 'template',
  readOnly: false,
  async run(args) {
    if (!args.template) {
      const lines = ['templates (create with template: <name>):'];
      for (const [name, t] of Object.entries(TEMPLATES)) lines.push(`- ${name} (${t.for}): ${t.about}`);
      return { text: lines.join('\n') };
    }
    const name = args.template;
    const t = TEMPLATES[name]!;
    if (args.file && !t.single) throw new Error(`${name} is a project folder; use dir instead of file.`);
    if ((args.aspect || args.loop) && name !== 'motion') throw new Error('aspect and loop are for the motion template only.');
    const dir = path.resolve(args.dir ?? '.');
    const src = path.join(templatesDir(), name);
    const pt = projectThree(dir);
    const three = { version: pt.version, from: pt.own ? path.join(pt.root, 'package.json') : 'threepilot-mcp' };
    const aspect = args.aspect ?? '16:9';
    const [aw, ah] = ASPECTS[aspect];
    const loop = args.loop ?? 4;
    const vars: Record<string, string> = {
      TITLE: (args.title ?? name.charAt(0).toUpperCase() + name.slice(1)).replace(/[<>&]/g, ''),
      THREE: three.version,
      NAME: path.basename(dir).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'threepilot-app',
      W: String(aw), H: String(ah), ASPECT: aspect, LOOP: String(loop), EXAMPLE: EXAMPLES[aspect]!,
    };

    const plan = listFiles(src).map(rel => ({ from: path.join(src, rel), to: path.join(dir, t.single ? (args.file ?? 'index.html') : rel) }));
    if (t.single && !/\.html?$/i.test(plan[0]!.to)) throw new Error('file must end in .html');
    const rel = (f: string) => { const r = path.relative(process.cwd(), f); return !r || r.startsWith('..') ? f : r; };
    const existing = plan.filter(p => fs.existsSync(p.to)).map(p => rel(p.to));
    if (existing.length) {
      throw new Error(`Nothing was written: ${existing.join(', ')} already exist${existing.length === 1 ? 's' : ''}. ${t.single ? 'Pass another file name, or a new dir.' : 'Pass a new, empty dir.'}`);
    }
    for (const p of plan) {
      const text = fs.readFileSync(p.from, 'utf8').replace(/\{\{([A-Z]+)\}\}/g, (all, k: string) => vars[k] ?? all);
      fs.mkdirSync(path.dirname(p.to), { recursive: true });
      fs.writeFileSync(p.to, text);
    }

    const lines = [`created ${name} (${t.for}): ${plan.map(p => rel(p.to)).join(', ')}`];
    lines.push(t.about);
    lines.push(`three ${three.version}${three.from === 'threepilot-mcp' ? '' : ` (from ${three.from})`}${t.single ? ', loaded from unpkg by an import map; threepilot serves it offline' : ' (npm)'}`);
    if (name === 'motion') lines.push(`aspect ${aspect} · loop ${loop} s · export example: format mp4, seconds ${loop}, width x height ${EXAMPLES[aspect]}`);
    lines.push(`edit: ${t.edit}`);
    lines.push(`next: ${t.single ? `open ${rel(plan[0]!.to)}, then ` : ''}${t.next}`);
    return { text: lines.join('\n'), json: { template: name, files: plan.map(p => p.to), three: three.version } };
  },
});
