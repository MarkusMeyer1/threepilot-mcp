import fs from 'node:fs';
import path from 'node:path';
import { ownRoot } from './paths.js';

/** Short guides shipped in guides/: as MCP resources and prompts, through docs (guide), and on the command line. */
export const GUIDES = [
  { name: 'workflow', title: 'Which tool when', description: 'The loop (start, learn, check, see, try, share) and which threepilot tool does each step.' },
  { name: 'not-visible', title: 'Nothing shows: checklist', description: 'What to check, in order, when the scene is blank, black, or an object is missing.' },
  { name: 'start-web', title: 'Start here: web designers', description: 'Hero sections, scroll scenes and product viewers to paste into Webflow, Framer, WordPress or React.' },
  { name: 'start-game', title: 'Start here: games', description: 'Platformer template, CC0 characters, play tests that replay after edits, itch.io export.' },
  { name: 'start-3d-artist', title: 'Start here: 3D artists', description: 'Bring a Blender/FBX/OBJ/STL model or photos to the web: convert, inspect, shrink, compare with your render.' },
  { name: 'start-motion', title: 'Start here: motion designers', description: 'Seamless loops for social video: 9:16, 1:1, 4K MP4, transparent WebM and PNG sequences.' },
  { name: 'start-creative-code', title: 'Start here: creative coding', description: 'Generative art, shaders and data pictures: repeatable runs, print-size PNG, contact sheets.' },
] as const;

export type GuideName = (typeof GUIDES)[number]['name'];
export const GUIDE_NAMES = GUIDES.map(g => g.name) as [GuideName, ...GuideName[]];

export function readGuide(name: string): string {
  const g = GUIDES.find(x => x.name === name);
  if (!g) throw new Error(`No guide "${name}". Guides: ${GUIDE_NAMES.join(', ')}.`);
  return fs.readFileSync(path.join(ownRoot(), 'guides', `${g.name}.md`), 'utf8');
}

export const guideList = () => GUIDES.map(g => `- ${g.name}: ${g.description}`).join('\n');
