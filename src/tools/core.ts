import { defineTool } from '../tool.js';
import { openInput, exportInput } from '../schemas.js';
import { runOpen, formatOpen } from '../open.js';
import { runExport, formatExport } from '../export.js';

export const openTool = defineTool({
  name: 'open',
  title: 'Open and check a three.js page',
  description: 'Loads (or reloads after an edit) a three.js page in a headless browser and reports what it really shows: OK or FAIL, errors, files that failed to load, blank or black frames, scene contents and draw calls, with fix hints and a screenshot. The page stays open for look, interact, eval and perf.',
  input: openInput,
  positional: 'target',
  readOnly: true,
  async run(args) {
    const r = await runOpen({ ...args, save: process.env['THREEPILOT_CLI'] === '1' });
    return {
      text: formatOpen(r),
      images: args.screenshot === false ? [] : [r.shots[r.shots.length - 1]!.png],
      ok: r.verdict === 'OK',
      json: { ...r, shots: r.shots.map(({ png, ...rest }) => rest) },
    };
  },
});

export const exportTool = defineTool({
  name: 'export',
  title: 'Export pictures, video, GIF or the page as a file',
  description: 'Turns a three.js page into something to share: PNG (up to 4x, or transparent), MP4, WebM (transparent too), GIF, PNG sequence, frame sheet, social sizes (9:16, 1:1, 4:5, up to 4K) with a seamless-loop check; or the whole page as one offline HTML file, a site embed (poster, reduced motion, Webflow/Framer/WordPress code, React and web component) or an itch.io zip. Builds Vite projects first. Writes to threepilot-out/ unless out is given.',
  input: exportInput,
  positional: 'target',
  readOnly: false,
  async run(args) {
    const r = await runExport(args);
    const { preview, ...json } = r;
    return { text: formatExport(r), json, images: preview ? [preview] : undefined };
  },
});
