// End-to-end test: starts the MCP server over stdio like an agent would, calls the tools, checks the answers.
// Also runs the CLI. No agent configuration is touched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Input, BufferSource, ALL_FORMATS } from 'mediabunny';
import { parse as parseJs } from '@babel/parser';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'dist/cli.js');
const fixtures = path.join(root, 'test/fixtures');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threepilot-test-'));
let failed = 0;
// On GitHub Actions, failures are also written as annotations, which anyone can read without signing in.
const annotate = text => {
  if (process.env.GITHUB_ACTIONS === 'true') console.log(`::error::${String(text).slice(0, 2000).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`);
};
process.on('uncaughtException', e => { annotate(`e2e crashed${lastCall ? ` in ${lastCall}` : ''}: ${e?.stack || e}`); console.error(e); process.exit(1); });
process.on('unhandledRejection', e => { annotate(`e2e crashed${lastCall ? ` in ${lastCall}` : ''}: ${e?.stack || e}`); console.error(e); process.exit(1); });
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) { failed++; annotate(`FAIL ${name}${detail ? `\n${detail}` : ''}`); }
};

// --- MCP ---
const run = args => {
  try { return { code: 0, out: execFileSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' }) }; }
  catch (e) { return { code: e.status, out: String(e.stdout) }; }
};
const transport = new StdioClientTransport({ command: process.execPath, args: [cli], cwd: root, stderr: 'pipe', env: { ...process.env } });
const client = new Client({ name: 'threepilot-e2e', version: '0' });
await client.connect(transport);
// slow CI machines (no GPU) need more than the SDK's 60 s default; a crash names the call it was in
let lastCall = '';
const callTool0 = client.callTool.bind(client);
client.callTool = (params, schema, options) => {
  lastCall = `${params.name} ${JSON.stringify(params.arguments ?? {}).slice(0, 200)}`;
  return callTool0(params, schema, { timeout: 180000, ...options });
};

const { tools } = await client.listTools();
const browserLine = (await client.callTool({ name: 'open', arguments: { target: 'test/fixtures/good.html', screenshot: false } })).content[0].text.split('\n')[1];
console.log(`      MCP server ${browserLine}`);
check('tools/list returns all tools so far', ['create', 'docs', 'lint', 'open', 'look', 'eval', 'interact', 'perf', 'assets', 'export'].every(n => tools.some(t => t.name === n)), tools.map(t => t.name).join(', '));
const { resources } = await client.listResources();
const { prompts } = await client.listPrompts();
const notVisible = await client.readResource({ uri: 'threepilot://guide/not-visible' });
const startGame = await client.getPrompt({ name: 'start-game', arguments: { idea: 'a small racing game' } });
const guideText = (await client.callTool({ name: 'docs', arguments: { guide: 'workflow' } })).content[0].text;
check('guides: MCP resources and prompts for each audience, and docs guide for clients without them',
  resources.length === 7 && ['start-web', 'start-game', 'start-3d-artist', 'start-motion', 'start-creative-code', 'not-visible'].every(n => prompts.some(p => p.name === n))
  && /checklist/.test(notVisible.contents[0].text) && /a small racing game/.test(startGame.messages[0].content.text) && /create/.test(startGame.messages[0].content.text)
  && /Which tool when|which tool when/i.test(guideText), `${resources.length} resources, ${prompts.length} prompts`);
// every tool name a guide mentions in backticks is a real tool, and every option exists on some tool
{
  const toolNames = tools.map(t => t.name);
  const options = new Set([...tools.flatMap(t => Object.keys(t.inputSchema.properties ?? {})), 'press', 'down', 'up', 'type', 'click', 'move', 'drag', 'scroll', 'scrollTo', 'tap', 'wait', 'shot', 'check']);
  const bad = [];
  for (const f of fs.readdirSync(path.join(root, 'guides'))) {
    const md = fs.readFileSync(path.join(root, 'guides', f), 'utf8');
    for (const m of md.matchAll(/`(\w+)`\s+with\s+`(\w+)`|`(\w+)` `(\w+)`|with `(\w+):/g)) {
      const [tool, opt] = m[1] ? [m[1], m[2]] : m[3] ? [m[3], null] : [null, m[5]];
      if (tool && !toolNames.includes(tool)) bad.push(`${f}: ${tool}`);
      if (opt && !options.has(opt)) bad.push(`${f}: option ${opt}`);
    }
  }
  check('guides: tool and option names in the guides exist', !bad.length, bad.join(', '));
}

const expect = { good: 'OK', broken: 'FAIL', dark: 'FAIL', shader: 'FAIL', static: 'OK' };
for (const [name, verdict] of Object.entries(expect)) {
  const r = await client.callTool({ name: 'open', arguments: { target: `test/fixtures/${name}.html` } });
  const text = r.content.find(c => c.type === 'text')?.text ?? '';
  const image = r.content.find(c => c.type === 'image');
  check(`open ${name}.html -> ${verdict}`, text.startsWith(verdict), text.split('\n')[0]);
  if (name === 'good') check('open returns a PNG screenshot', image?.mimeType === 'image/png' && Buffer.from(image.data, 'base64').subarray(1, 4).toString() === 'PNG');
  if (name === 'dark') check('dark scene hint names the missing lights', /no lights/.test(text));
  if (name === 'broken') check('broken scene reports the exception and the 404', /BoxBufferGeometry/.test(text) && /missing\.jpg/.test(text));
  if (name === 'shader') check('shader scene reports the compile error line', /ERROR: 0:\d+/.test(text));
}
const dev = await client.callTool({ name: 'open', arguments: { target: 'http://127.0.0.1:5199/', start: 'node test/fixtures/serve.mjs 5199', screenshot: false } });
const devt = dev.content[0]?.text ?? '';
check('open: starts a dev server command and waits for it', devt.startsWith('OK') && /started "node test\/fixtures\/serve\.mjs 5199"/.test(devt), devt.split('\n')[0]);
const noImage = await client.callTool({ name: 'open', arguments: { target: 'test/fixtures/good.html', screenshot: false } });
check('screenshot: false returns text only', noImage.content.every(c => c.type === 'text'));

const missing = await client.callTool({ name: 'open', arguments: { target: 'test/fixtures/nope.html' } });
check('missing file is a tool error, not a crash', missing.isError === true);

const gpu = (await client.callTool({ name: 'open', arguments: { target: 'test/fixtures/webgpu.html', screenshot: false } })).content[0].text;
const gpuCalls = Number(gpu.match(/· (\d+) draw call/)?.[1]);
const gpuOk = /WebGPURenderer \(WebGPU\)/.test(gpu) || (/WebGPURenderer \(WebGL 2 fallback\)/.test(gpu) && /has no WebGPU here/.test(gpu));
check('open: a WebGPURenderer page with TSL is OK, draw calls per frame (not since start), WebGL 2 fallback explained', gpu.startsWith('OK') && gpuOk && gpuCalls >= 2 && gpuCalls <= 5, gpu.split('\n')[2]);
// two render passes per frame, custom-shader instancing, views framed past a huge ground plane
const fx = (await client.callTool({ name: 'open', arguments: { target: 'test/fixtures/postfx.html', screenshot: false } })).content[0].text;
const fxCalls = Number(fx.match(/· (\d+) draw call/)?.[1]);
check('open: draw calls add up every render pass of the frame (scene to a target, then a full-screen pass)', fx.startsWith('OK') && fxCalls === 4, fx.split('\n')[2]);
const fxPerf = (await client.callTool({ name: 'perf', arguments: { target: 'test/fixtures/postfx.html' } })).content[0].text;
check('perf: instancing through InstancedBufferGeometry counts every copy ("Grass")', /"Grass" Mesh · 24 k triangles/.test(fxPerf), fxPerf.split('\n').find(l => /Grass/.test(l)));
const bounds = JSON.parse((await client.callTool({ name: 'eval', arguments: { target: 'test/fixtures/postfx.html', code: 'return JSON.stringify(__tpi.sceneBounds())' } })).content[0].text.replace(/^"|"$/g, '').replace(/\\"/g, '"'));
const span = Math.max(...[0, 1, 2].map(i => bounds.max[i] - bounds.min[i]));
check('look views: framing leaves out a ground plane 1400 m wide (the subject is not a dot)', span < 20, `framed span ${span.toFixed(1)} m`);
const gpuLook = (await client.callTool({ name: 'look', arguments: { target: 'test/fixtures/webgpu.html', screenshot: false } })).content[0].text;
const gpuPng = path.join(tmp, 'webgpu.png');
const gpuEx = await client.callTool({ name: 'export', arguments: { target: 'test/fixtures/webgpu.html', format: 'png', out: gpuPng } });
check('look and export work on WebGPURenderer', /"Knot" Mesh · in view/.test(gpuLook) && !gpuEx.isError && fs.existsSync(gpuPng), gpuLook.split('\n')[2]);
const mapped = (await client.callTool({ name: 'open', arguments: { target: 'test/fixtures/mapped/index.html', screenshot: false } })).content[0].text;
check('open: a page error points at the source file and line, through the source map', /\(at test\/fixtures\/mapped\/src\/app\.ts:6:10\)/.test(mapped), mapped.split('\n').find(l => /error/.test(l)));
const plainErr = (await client.callTool({ name: 'open', arguments: { target: 'test/fixtures/broken.html', screenshot: false } })).content[0].text;
check('open: a page error in a plain HTML file names the file and line', /\(at test\/fixtures\/broken\.html:\d+:\d+\)/.test(plainErr), plainErr.split('\n').find(l => /error/.test(l)));

const mp4Path = path.join(tmp, 'good.mp4');
const ex = await client.callTool({ name: 'export', arguments: { target: 'test/fixtures/good.html', format: 'mp4', seconds: 2, fps: 30, out: mp4Path } });
check('export mp4 succeeds', !ex.isError && fs.existsSync(mp4Path), ex.content[0]?.text?.split('\n')[1]);
{
  const img = ex.content.find(c => c.type === 'image');
  const pv = img ? Buffer.from(img.data, 'base64') : null;
  check('export mp4: returns a preview strip of four moments (wide picture) and says so', !!pv && pv.readUInt32BE(16) > pv.readUInt32BE(20) * 3 && /preview: four moments/.test(ex.content[0].text), pv ? `${pv.readUInt32BE(16)}x${pv.readUInt32BE(20)}` : 'no image');
}
fs.writeFileSync(path.join(tmp, 'minjs.html'), fs.readFileSync(path.join(fixtures, 'good.html'), 'utf8').replace(/build\/three\.module\.js/g, 'build/three.module.min.js'));
const minjs = (await client.callTool({ name: 'open', arguments: { target: path.join(tmp, 'minjs.html'), screenshot: false } })).content[0].text;
check('open: a three.js CDN file missing in that version is named as missing, with the fix (not "blocked")', /has no file build\/three\.module\.min\.js/.test(minjs) && /Use build\/three\.module\.js/.test(minjs) && !/were blocked/.test(minjs), minjs.split('\n').find(l => /three\.module\.min/.test(l)));
check('open: the result points to export for sharing', /html = one file that works offline/.test(noImage.content[0].text));
if (fs.existsSync(mp4Path)) {
  const input = new Input({ source: new BufferSource(fs.readFileSync(mp4Path)), formats: ALL_FORMATS });
  const track = await input.getPrimaryVideoTrack();
  const stats = await track.computePacketStats();
  const duration = await input.computeDuration();
  check('mp4 is valid: 60 frames, 2 s, 1280x720', stats.packetCount === 60 && Math.abs(duration - 2) < 0.05 && track.displayWidth === 1280 && track.displayHeight === 720,
    `${(await track.getCodecParameterString())} ${track.displayWidth}x${track.displayHeight} ${stats.packetCount} frames ${duration.toFixed(2)} s`);
}

const pngPath = path.join(tmp, 'still@2x.png');
const exPng = await client.callTool({ name: 'export', arguments: { target: 'test/fixtures/static.html', format: 'png', scale: 2, out: pngPath } });
const png = fs.existsSync(pngPath) ? fs.readFileSync(pngPath) : null;
check('export png at 2x is 2560x1440', !exPng.isError && png && png.readUInt32BE(16) === 2560 && png.readUInt32BE(20) === 1440, png ? `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}` : 'no file');
{
  const mine = path.join(tmp, 'mine.png');
  fs.writeFileSync(mine, 'my own picture');
  const kept = (await client.callTool({ name: 'export', arguments: { target: 'test/fixtures/static.html', format: 'png', out: mine } })).content[0].text;
  check('export: an existing file outside threepilot-out is kept; the export gets the next free name',
    fs.readFileSync(mine, 'utf8') === 'my own picture' && fs.existsSync(path.join(tmp, 'mine-2.png')) && /saved as mine-2\.png/.test(kept), kept.split('\n')[0]);
  const again = path.join(tmp, 'threepilot-out', 'again.png');
  for (let k = 0; k < 2; k++) await client.callTool({ name: 'export', arguments: { target: 'test/fixtures/static.html', format: 'png', out: again } });
  check('export: inside threepilot-out an export replaces the earlier one', fs.existsSync(again) && !fs.existsSync(path.join(tmp, 'threepilot-out', 'again-2.png')));
}

// export: social sizes, loop check, transparency, GIF, PNG sequence, sheet, page as files
const ex2 = path.join(tmp, 'ex2');
const mk = await client.callTool({ name: 'create', arguments: { template: 'motion', dir: ex2, aspect: '9:16', loop: 4 } });
const motion = path.join(ex2, 'index.html');
const xp = async args => { const r = await client.callTool({ name: 'export', arguments: { target: motion, ...args } }); return { text: r.content[0]?.text ?? '', error: r.isError === true }; };
const X1 = await xp({ format: 'mp4', aspect: '9:16', resolution: '720p', seconds: 4, out: path.join(tmp, 'reel.mp4') });
check('export: 9:16 720p MP4 is 720x1280 and the 4 s loop is seamless', /720x1280/.test(X1.text) && /loop: seamless/.test(X1.text), X1.text.split('\n')[1]);
const X2 = await xp({ format: 'gif', seconds: 2, out: path.join(tmp, 'clip.gif') });
const gif = fs.existsSync(path.join(tmp, 'clip.gif')) ? fs.readFileSync(path.join(tmp, 'clip.gif')) : Buffer.alloc(0);
check('export: GIF is written and a 2 s cut of a 4 s loop is called not seamless', gif.subarray(0, 6).toString() === 'GIF89a' && /loop: not seamless/.test(X2.text), X2.text.split('\n').find(l => l.startsWith('loop')));
const X3 = await xp({ format: 'png', transparent: true, out: path.join(tmp, 'cut.png') });
check('export: transparent PNG has see-through pixels', /transparent: \d+% of the picture is see-through/.test(X3.text), X3.text.split('\n')[2]);
const X4 = await xp({ format: 'webm', transparent: true, seconds: 1, out: path.join(tmp, 'cut.webm') });
check('export: transparent WebM (VP9 with alpha)', /VP9 with transparency/.test(X4.text) && fs.existsSync(path.join(tmp, 'cut.webm')));
const X5 = await xp({ format: 'frames', seconds: 0.5, out: path.join(tmp, 'seq') });
check('export: PNG sequence writes one file per frame', fs.existsSync(path.join(tmp, 'seq')) && fs.readdirSync(path.join(tmp, 'seq')).filter(f => /^frame_\d{5}\.png$/.test(f)).length === 15, X5.text.split('\n')[0]);
const X6 = await xp({ format: 'sheet', seconds: 4, count: 6, out: path.join(tmp, 'sheet.png') });
check('export: frame sheet', /frame sheet · 6 frames/.test(X6.text) && fs.existsSync(path.join(tmp, 'sheet.png')));
const X7 = await xp({ format: 'mp4', transparent: true });
check('export: transparent MP4 is refused with the alternative', X7.error && /use webm or frames/.test(X7.text));
const X8 = await client.callTool({ name: 'export', arguments: { target: 'test/fixtures/good.html', format: 'html', out: path.join(tmp, 'single.html') } });
const X8t = X8.content[0]?.text ?? '';
check('export: one offline HTML file that runs alone with no requests', /runs alone from an empty folder, with no internet requests/.test(X8t) && fs.existsSync(path.join(tmp, 'single.html')), X8t.split('\n')[2]);
{
  const size = fs.statSync(path.join(tmp, 'single.html')).size;
  check('export html: JavaScript bundled and minified with esbuild, file under 1 MB (three.js was 2 MB as loaded)', /bundled and minified with esbuild/.test(X8t) && size < 1048576, `${Math.round(size / 1024)} KB`);
}
fs.writeFileSync(path.join(tmp, 'dynimport.js'), 'export const color = 0x223344;');
fs.writeFileSync(path.join(tmp, 'dynimport.html'), fs.readFileSync(path.join(fixtures, 'good.html'), 'utf8').replace(/<script type="module">/, '<script type="module">\nconst dyn = "dynimport" + ".js"; await import("./" + dyn);'));
const X8d = (await client.callTool({ name: 'export', arguments: { target: path.join(tmp, 'dynimport.html'), format: 'html', out: path.join(tmp, 'dyn-single.html') } })).content[0].text;
check('export html: import() with a computed path is named, with the fix', /uses import\(\) with a computed path/.test(X8d), X8d.split('\n').find(l => /computed/.test(l)));
const X8o = await client.callTool({ name: 'open', arguments: { target: path.join(tmp, 'single.html'), root: tmp, screenshot: false } });
check('export: the single file opens OK', (X8o.content[0]?.text ?? '').startsWith('OK'));
const X9 = await client.callTool({ name: 'export', arguments: { target: 'test/fixtures/good.html', format: 'embed', out: path.join(tmp, 'embed'), title: 'Demo' } });
const jsx = fs.existsSync(path.join(tmp, 'embed/Scene3D.jsx')) ? fs.readFileSync(path.join(tmp, 'embed/Scene3D.jsx'), 'utf8') : '';
let jsxOk = false; try { parseJs(jsx, { sourceType: 'module', plugins: ['jsx'] }); jsxOk = true; } catch {}
check('export: embed folder (page, poster, snippet, React, web component) with reduced motion', ['good.html', 'poster.png', 'embed.html', 'Scene3D.jsx', 'scene-3d.js'].every(f => fs.existsSync(path.join(tmp, 'embed', f))) && jsxOk && /prefers-reduced-motion/.test(fs.readFileSync(path.join(tmp, 'embed/embed.html'), 'utf8')), (X9.content[0]?.text ?? '').split('\n')[0]);
const X10 = await client.callTool({ name: 'export', arguments: { target: 'test/fixtures/good.html', format: 'itch', out: path.join(tmp, 'game.zip') } });
const { unzip } = await import(pathToFileURL(path.join(root, 'dist/zip.js')).href);
const itch = fs.existsSync(path.join(tmp, 'game.zip')) ? unzip(fs.readFileSync(path.join(tmp, 'game.zip'))) : [];
check('export: itch.io zip holds index.html', itch.length === 1 && itch[0].name === 'index.html' && /itch\.io/.test(X10.content[0]?.text ?? ''));

// look: why objects are or are not visible
await client.callTool({ name: 'open', arguments: { target: 'test/fixtures/look.html', screenshot: false } });
const lk = await client.callTool({ name: 'look', arguments: { views: ['front', 'iso'], annotate: true, objects: 30 } });
const lt = lk.content[0]?.text ?? '';
const reason = name => (lt.split('\n').find(l => l.startsWith(`- "${name}"`)) ?? '');
check('look: covered object names what covers it', /covered by "Wall"/.test(reason('Covered')), reason('Covered'));
check('look: hidden, hidden parent, behind, outside, zero scale', /visible = false/.test(reason('Hidden')) && /parent/.test(reason('Coin')) && /behind the camera/.test(reason('Behind')) && /outside the view/.test(reason('FarLeft')) && /scale/.test(reason('Zero')),
  ['Hidden', 'Coin', 'Behind', 'FarLeft', 'Zero'].map(reason).join(' | '));
check('look: points out of view are not called covered', /no pixels on screen/.test(reason('Stars')), reason('Stars'));
check('look: see-through glow does not hide the box behind it', /%/.test(reason('Box')) && /see-through/.test(reason('Glow')), reason('Box'));
check('look: instanced mesh, skinned mesh and sprite measured', /InstancedMesh x40 · [\d.]+%/.test(reason('Trees')) && /SkinnedMesh · [\d.]+%/.test(reason('Arm')) && /Sprite · [\d.]+%/.test(reason('Marker')),
  ['Trees', 'Arm', 'Marker'].map(reason).join(' | '));
check('look: returns the screenshot and one views sheet', lk.content.filter(c => c.type === 'image').length === 2);
const lk2 = await client.callTool({ name: 'look', arguments: { compare: 'previous', screenshot: false } });
check('look: compare with previous (same moment) -> 0% changed', /compare with previous screenshot: 0% /.test(lk2.content[0]?.text ?? ''), (lk2.content[0]?.text ?? '').split('\n').find(l => l.startsWith('compare')));

const heroDir = path.join(tmp, 'hero');
await client.callTool({ name: 'create', arguments: { template: 'hero', dir: heroDir } });
await client.callTool({ name: 'open', arguments: { target: path.join(heroDir, 'index.html'), root: heroDir, screenshot: false } });
const lkd = await client.callTool({ name: 'look', arguments: { devices: ['desktop', 'phone', 'tablet'] } });
const lkdt = lkd.content[0]?.text ?? '';
check('look: desktop, phone and tablet side by side; the hero template is not cut off on any', /- phone 390x844: 1 object/.test(lkdt) && /- tablet 820x1180/.test(lkdt) && !/cut off/.test(lkdt) && lkd.content.filter(c => c.type === 'image').length === 2, lkdt.split('\n').filter(l => /^- (phone|tablet)/.test(l)).join(' | '));
await client.callTool({ name: 'open', arguments: { target: 'test/fixtures/static.html', screenshot: false } });
const lks = await client.callTool({ name: 'look', arguments: { screenshot: false } });
check('look: works on a page that draws once (no animation loop)', /camera: PerspectiveCamera/.test(lks.content[0]?.text ?? ''), (lks.content[0]?.text ?? '').split('\n')[1]);

// eval: run code in the open page
const ev = async (code, extra = {}) => {
  const r = await client.callTool({ name: 'eval', arguments: { target: 'test/fixtures/look.html', code, ...extra } });
  return { text: r.content[0]?.text ?? '', isError: r.isError, images: r.content.filter(c => c.type === 'image').length };
};
const e1 = await ev('scene.children.length');
check('eval: an expression returns its value', /^\d+$/.test(e1.text), e1.text);
const e2 = await ev("find('Box')");
check('eval: a three.js object comes back as a summary', /"type": "Mesh"/.test(e2.text) && /"name": "Box"/.test(e2.text) && /"color": "#ff7f50"/.test(e2.text), e2.text.split('\n').slice(0, 3).join(' '));
const e3 = await ev("const b = find('Box'); b.position.x = 3; console.log('moved', b.position.x); return b.position", { frames: 2, screenshot: true });
check('eval: statements with return, console output, frames, screenshot', /\[3, 0\.6, 0\]/.test(e3.text) && /- moved 3/.test(e3.text) && /after 2 frame/.test(e3.text) && e3.images === 1, e3.text.replace(/\n/g, ' | '));
const e4 = await ev('new THREE.Vector3(1, 2, 2).length()');
check("eval: THREE is the page's three module", e4.text === '3', e4.text);
const e5 = await ev('({ w: window, self: (() => { const o = {}; o.o = o; return o; })(), big: new Float32Array(1000) })');
check('eval: window, cycles and big arrays are cut short', /\[Window\]/.test(e5.text) && /\[circular\]/.test(e5.text) && /"Float32Array": 1000/.test(e5.text) && e5.text.length < 600, `${e5.text.length} chars`);
const e6 = await ev("find('Nope').position");
check('eval: a thrown error is reported as text', /^error: TypeError/.test(e6.text) && !e6.isError, e6.text.split('\n')[0]);
const e7 = await ev('let x = ;');
check('eval: code that does not parse is a clear tool error', e7.isError && /does not parse/.test(e7.text), e7.text);
const e8 = await ev('await new Promise(r => requestAnimationFrame(r))', { timeout: 2 });
check('eval: waiting on requestAnimationFrame times out with a hint, page stays open', /use frames/.test(e8.text) && /still open/.test(e8.text), e8.text.slice(0, 80));
const e9 = await ev('while (true) {}', { timeout: 2 });
check('eval: an endless loop closes the page and says so', /stopped answering/.test(e9.text), e9.text.slice(0, 80));
const e10 = await ev('scene.children.length');
check('eval: the page can be used again after it was closed', /^\d+$/.test(e10.text), e10.text);

// interact: inputs, checks, play tests, video
const play = async args => {
  const r = await client.callTool({ name: 'interact', arguments: { target: 'test/fixtures/game.html', ...args } });
  return { text: r.content[0]?.text ?? '', isError: r.isError, images: r.content.filter(c => c.type === 'image').length };
};
const game = [
  { press: 'ArrowRight', frames: 30 }, { check: 'game.x > 1' },
  { press: 'Space' }, { wait: 0.15 }, { check: 'game.y > 0.5' },
  { click: 'Button' }, { check: 'game.score === 1' },
  { click: [10, 10] }, { check: 'game.score === 1' },
  { drag: { from: [300, 300], to: [500, 300] } }, { check: 'game.dragged === 200' },
  { scrollTo: 600 }, { check: 'game.scroll === 600' },
  { scroll: 200 }, { check: 'game.scroll === 800' },
  { shot: 'end' },
];
const testFile = path.join(tmp, 'game-test.json');
const i1 = await play({ steps: game, restart: true, save: testFile, record: true });
check('interact: keys, click on a named object, drag, scroll, all checks pass', /result: PASS · 7 of 7/.test(i1.text), i1.text.split('\n').filter(l => / FAIL | ERROR /.test(l)).join(' | ') || i1.text.split('\n').at(-1));
check('interact: warns that Space also scrolled the page', /Space .*also scrolled the page \d+ px down/.test(i1.text));
check('interact: saved the steps to a file', fs.existsSync(testFile) && JSON.parse(fs.readFileSync(testFile, 'utf8')).steps.length === game.length);
const video = (i1.text.match(/^video: (\S+\.mp4)/m) || [])[1];
if (video && fs.existsSync(video)) {
  const vin = new Input({ source: new BufferSource(fs.readFileSync(video)), formats: ALL_FORMATS });
  const vt = await vin.getPrimaryVideoTrack();
  const frames = (await vt.computePacketStats()).packetCount;
  const span = i1.text.match(/· ([\d.]+) s → ([\d.]+) s/);
  const expected = Math.round((parseFloat(span[2]) - parseFloat(span[1])) * 60) + 1;
  check('interact: the recorded video has one frame per step frame', Math.abs(frames - expected) <= 1, `${frames} frames, expected ${expected}`);
  fs.rmSync(video);
} else check('interact: the recorded video has one frame per step frame', false, 'no video');
const i2 = await play({ file: testFile });
const passes = t => t.split('\n').filter(l => / PASS | FAIL /.test(l)).map(l => l.replace(/^\d+\. /, '')).join('\n');
check('interact: replaying the saved file starts fresh and gives the same result', /result: PASS · 7 of 7/.test(i2.text) && passes(i1.text) === passes(i2.text));
const i3 = await play({ steps: [{ check: 'game.score === 99' }, { shot: 'a' }] });
check('interact: a false check fails the run and says what it returned', /FAIL game\.score === 99 → returned false/.test(i3.text) && /result: FAIL/.test(i3.text));
const i4 = await play({ steps: [{ click: 'Nope' }, { check: 'true' }] });
check('interact: a missing object stops the run and lists the names', /ERROR No object named "Nope"\. Named objects: .*Button/.test(i4.text) && /remaining 1 step/.test(i4.text), i4.text.split('\n')[1]);
const i5 = await play({ steps: [{ press: 'Space', click: 'Button' }] });
check('interact: a step with two actions is a clear tool error', i5.isError && /exactly one action/.test(i5.text));
const i6 = await play({ steps: [{ tap: 'Button' }] });
check('interact: tap on desktop asks for a touch device', /needs a touch device/.test(i6.text));
const phoneOpen = await client.callTool({ name: 'open', arguments: { target: 'test/fixtures/game.html', device: 'phone', screenshot: false } });
check('open on a phone warns about the missing viewport meta tag', /no <meta name="viewport"/.test(phoneOpen.content[0].text));
const i7 = await play({ steps: [{ tap: 'Player' }, { check: 'game.taps === 1' }] });
const tapAt = (i7.text.match(/tap "Player" at \((\d+), (\d+)\)/) || []).slice(1).map(Number);
check('interact: tap on a phone reaches the page as touch, inside the 390x844 screen', /result: PASS · 1 of 1/.test(i7.text) && /· phone/.test(i7.text) && tapAt[0] < 390 && tapAt[1] < 844, i7.text.split('\n').slice(1, 3).join(' | '));
const i7b = await play({ steps: [{ tap: 'Button' }] });
check('interact: on the narrow phone screen the button is reported outside the view', /"Button" is outside the view/.test(i7b.text));
const i8 = await play({ steps: [{ shot: 'a' }, { shot: 'b' }, { shot: 'c' }] });
check('interact: three or more screenshots come back as one sheet', i8.images === 1 && /one sheet/.test(i8.text));

// perf: cost, memory, leaks, files, rules of thumb
const bigModel = path.join(fixtures, 'big-model.glb');
fs.writeFileSync(bigModel, Buffer.alloc(6 * 1048576, 7));
const heavyOpen = await client.callTool({ name: 'open', arguments: { target: 'test/fixtures/heavy.html', screenshot: false } });
const heavyText = heavyOpen.content[0]?.text ?? '';
if (heavyOpen.isError && /too heavy for this browser/.test(heavyText)) {
  // 3.7 M triangles with point-light shadows: too slow where WebGL is drawn on the CPU (CI machines without a GPU)
  check('a page too heavy for CPU rendering gets an explanation, not a raw timeout', true, heavyText.split('\n')[0].slice(0, 160));
  console.log('SKIP  perf on heavy.html: this machine draws WebGL on the CPU, too slow for a 3.7 M triangle page (covered on machines with a GPU)');
} else {
check('open heavy.html works (or explains that the machine is too slow)', !heavyOpen.isError, heavyText.split('\n').slice(0, 3).join(' | ').slice(0, 600));
const pf = await client.callTool({ name: 'perf', arguments: {} });
const pt = pf.content[0]?.text ?? '';
check('perf: frame time with the GPU, draw calls and triangles', /frame time: [\d.]+ ms with the GPU/.test(pt) && /per frame: \d+ draw call/.test(pt) && /3\.68 M triangles/.test(pt), pt.split('\n').slice(0, 6).join(' | ').slice(0, 900));
check('perf: over the desktop rules of thumb (draw calls, triangles)', /over the desktop rules of thumb:\n- \d+ draw calls/.test(pt) && /- 3\.68 M triangles \(rule of thumb/.test(pt));
check('perf: finds the geometry leak', /Geometries in GPU memory grew from \d+ to \d+/.test(pt));
check('perf: 4096 texture is 64 MB on the GPU', /Albedo 4k 4096x4096 · 64\.0 MB/.test(pt));
check('perf: lists the densest object and groups identical copies', /- "Ball" Mesh · 523 k triangles/.test(pt) && /x400 copies/.test(pt));
check('perf: suggests InstancedMesh and cheaper shadows', /InstancedMesh draws them in 1 draw call/.test(pt) && /point light\(s\) cast shadows/.test(pt));
check('perf: names the heavy model file and points to compression', /big-model\.glb 6\.0 MB/.test(pt) && /big-model\.glb is 6\.0 MB: compress it/.test(pt));
check('perf: a page with problems is not ok', pf.isError !== true && /issues:\n- /.test(pt));
}
fs.rmSync(bigModel);
await client.callTool({ name: 'open', arguments: { target: 'test/fixtures/good.html', screenshot: false } });
const pg = (await client.callTool({ name: 'perf', arguments: { budget: 'phone' } })).content[0].text;
check('perf: a small scene is within the phone rules of thumb', /within the phone rules of thumb/.test(pg) && /issues: none/.test(pg), pg.split('\n').find(l => l.startsWith('issues')));
await client.callTool({ name: 'eval', arguments: { code: 'renderer.setPixelRatio(0.5)' } });
const pb = (await client.callTool({ name: 'perf', arguments: {} })).content[0].text;
check('perf: pixel ratio 0.5 is reported as a blurry canvas', /the picture is blurry/.test(pb));

// create: every template opens with OK; nothing is overwritten
const made = path.join(tmp, 'made');
const call = async (name, args) => { const r = await client.callTool({ name, arguments: args }); return { text: r.content[0]?.text ?? '', isError: r.isError }; };
const list = await call('create', {});
check('create: lists the templates', ['scene', 'hero', 'scroll', 'product', 'game', 'motion', 'poster', 'vite', 'r3f'].every(t => list.text.includes(`- ${t} (`)));
for (const t of ['scene', 'hero', 'scroll', 'product', 'game', 'motion', 'poster']) {
  const c = await call('create', { template: t, dir: made, file: `${t}.html` });
  const o = c.isError ? { text: c.text } : await call('open', { target: path.join(made, `${t}.html`), root: made, screenshot: false });
  // a slow-rendering note (machines without a GPU) is about the machine, not the template
  const hints = (o.text.split('\nhints:\n')[1] ?? '').split('\n').filter(l => l.startsWith('- ') && !/renders slowly here/.test(l));
  check(`create ${t}: opens with OK and no hints of trouble`, o.text.startsWith('OK') && !/issues:\n-/.test(o.text) && (t === 'poster' || hints.length === 0), o.text.split('\n').filter(l => /^(OK|FAIL)|^- /.test(l)).slice(0, 3).join(' | '));
}
const g1 = await call('interact', { target: path.join(made, 'game.html'), steps: [{ press: 'ArrowRight', frames: 40 }, { check: 'game.score > 0' }, { check: 'game.rapierColliders().length === 5 && game.rapierColliders()[0].shape === "cuboid"' }] });
check('create game: walking right collects a coin; colliders are Rapier-ready', /result: PASS · 2 of 2/.test(g1.text) && !/also scrolled/.test(g1.text), g1.text.split('\n').filter(l => / FAIL | ERROR /.test(l)).join(' | '));
const mv = await call('create', { template: 'motion', dir: made, file: 'vertical.html', aspect: '9:16', loop: 3 });
const mvText = fs.readFileSync(path.join(made, 'vertical.html'), 'utf8');
check('create motion 9:16: aspect and loop are written into the page', /const ASPECT = \[9, 16\]/.test(mvText) && /const LOOP = 3;/.test(mvText) && /1080x1920/.test(mv.text));
const again = await call('create', { template: 'scene', dir: made, file: 'scene.html' });
check('create: never overwrites an existing file', again.isError && /Nothing was written: .*scene\.html already exists/.test(again.text), again.text);
const vite = await call('create', { template: 'vite', dir: path.join(made, 'vite-app') });
const vpkg = JSON.parse(fs.readFileSync(path.join(made, 'vite-app', 'package.json'), 'utf8'));
check('create vite: project files and package.json', /index\.html/.test(vite.text) && vpkg.name === 'vite-app' && /^\^0\.\d+\.\d+$/.test(vpkg.dependencies.three) && vpkg.devDependencies.vite);
// Vite itself needs npm install; check the scene code in the browser with an import map instead
fs.writeFileSync(path.join(made, 'vite-app', 'check.html'), fs.readFileSync(path.join(made, 'vite-app', 'index.html'), 'utf8')
  .replace('<head>', `<head><script type="importmap">{ "imports": { "three": "https://unpkg.com/three@${vpkg.dependencies.three.slice(1)}/build/three.module.js", "three/addons/": "https://unpkg.com/three@${vpkg.dependencies.three.slice(1)}/examples/jsm/" } }</script>`)
  .replace('/src/main.js', 'src/main.js'));
const vo = await call('open', { target: path.join(made, 'vite-app', 'check.html'), root: path.join(made, 'vite-app'), screenshot: false });
check('create vite: its main.js runs in the browser with OK', vo.text.startsWith('OK'), vo.text.split('\n')[0]);
const r3f = await call('create', { template: 'r3f', dir: path.join(made, 'r3f-app') });
let parsed3 = true;
for (const f of ['src/App.jsx', 'src/main.jsx', 'vite.config.js']) {
  try { parseJs(fs.readFileSync(path.join(made, 'r3f-app', f), 'utf8'), { sourceType: 'module', plugins: ['jsx'] }); } catch (e) { parsed3 = `${f}: ${e.message}`; }
}
const rpkg = JSON.parse(fs.readFileSync(path.join(made, 'r3f-app', 'package.json'), 'utf8'));
check('create r3f: files parse (JSX) and versions fit together', !r3f.isError && parsed3 === true && rpkg.dependencies['@react-three/fiber'] && rpkg.dependencies.react.startsWith('~19.3'), String(parsed3));

// docs: answers from the installed three.js, offline
const doc = async args => (await call('docs', args)).text;
const d1 = await doc({ query: 'InstancedMesh' });
check('docs: class with import line, constructor, inheritance and examples', /import \{ InstancedMesh \} from 'three'/.test(d1) && /new InstancedMesh\(geometry\?: BufferGeometry/.test(d1) && /extends Mesh → Object3D/.test(d1) && /webgl_instancing/.test(d1), d1.split('\n')[1]);
const d2 = await doc({ query: 'InstancedMesh.setColorAt' });
check('docs: one member in detail (needsUpdate hint, params)', /setColorAt\(index: number, color: Color\)/.test(d2) && /needsUpdate/.test(d2) && /- index \{number\}/.test(d2));
check('docs: addons come with their import path', /from 'three\/addons\/controls\/OrbitControls\.js'/.test(await doc({ query: 'OrbitControls' })));
check('docs: TSL functions come from three/tsl', /import \{ uniform \} from 'three\/tsl'/.test(await doc({ query: 'uniform' })));
check('docs: an old name says what replaced it', /Use BoxGeometry instead/.test(await doc({ query: 'BoxBufferGeometry' })));
check('docs: deprecated classes are marked', /Clock · import \{ Clock \} from 'three' · DEPRECATED since r183/.test(await doc({ query: 'Clock' })));
const d3 = await doc({ query: 'load gltf with draco' });
check('docs: word search finds the API and an official example', /DRACOLoader/.test(d3) && /webgl_loader_draco/.test(d3));
const d3b = await doc({ query: 'cloth wind' });
check('docs: words match whole words only (no drawIndex or Window for "wind")', /physics_ammo_cloth/.test(d3b) && !/drawIndex|DrawIndex|Window/.test(d3b));
const d3c = await doc({ query: 'webgl renderer' });
check('docs: a name with every word comes first', /API:\n- WebGLRenderer /.test(d3c), d3c.split('\n')[2]);
const d4 = await doc({ error: "Uncaught SyntaxError: The requested module 'three' does not provide an export named 'OrbitControls'" });
check('docs: explains a wrong import and gives the right one', /import \{ OrbitControls \} from 'three\/addons\/controls\/OrbitControls\.js'/.test(d4));
check('docs: explains the Draco error with the fix', /setDRACOLoader/.test(await doc({ error: 'THREE.GLTFLoader: No DRACOLoader instance provided.' })));
check('docs: explains BoxBufferGeometry is not a constructor', /use BoxGeometry/.test(await doc({ error: 'TypeError: THREE.BoxBufferGeometry is not a constructor' })));
check('docs: explains GLSL materials on WebGPURenderer', /TSL/.test(await doc({ error: 'THREE.NodeBuilder: Material "ShaderMaterial" is not compatible.' })));
const d5 = await doc({ from: 180, limit: 3 });
check('docs: upgrade notes between releases', /upgrade notes r180 → r187/.test(d5) && /r180 → r181:/.test(d5));
const d6 = run(['docs', 'MeshStandardMaterial']);
check('docs: CLI takes the query as a word', d6.code === 0 && /MeshStandardMaterial · import/.test(d6.out));

// lint: agent mistakes against the installed three.js; suggestions only
const lintText = async args => (await call('lint', args)).text;
const L1 = await lintText({ path: 'test/fixtures/lint/mistakes.js', limit: 100 });
const rules = ['addon-import', 'addon-missing', 'api-removed', 'material-params', 'readonly-transform', 'missing-target', 'uniform-value', 'raycast-pixels', 'light-target', 'deprecated', 'degrees', 'color-255', 'projection-update', 'resize', 'key-scroll', 'needs-update', 'loop-leak', 'loop-alloc', 'addons-path', 'pixel-ratio'];
const missingRules = rules.filter(r => !new RegExp(` ${r}  `).test(L1));
check(`lint: finds all ${rules.length} kinds of agent mistakes in mistakes.js`, missingRules.length === 0, missingRules.length ? `missing: ${missingRules.join(', ')}` : L1.split('\n')[0]);
check('lint: gives the replacement for a removed name and the right import', /fix: new THREE\.BoxGeometry/.test(L1) && /fix: import \{ OrbitControls \} from 'three\/addons\/controls\/OrbitControls\.js'/.test(L1) && /Did you mean controls\/FlyControls\.js/.test(L1));
check('lint: points at the right line', /mistakes\.js:15:\d+ error readonly-transform/.test(L1) && /mistakes\.js:34:\d+ error raycast-pixels/.test(L1));
const before = fs.readFileSync(path.join(fixtures, 'lint/mistakes.js'), 'utf8');
check('lint: never changes the file', before === fs.readFileSync(path.join(fixtures, 'lint/mistakes.js'), 'utf8'));
const L2 = await lintText({ path: 'test/fixtures/lint/page.html' });
check('lint: page checks (two three versions, no light, canvas text, reduce motion)', /error mixed-versions/.test(L2) && /warning no-light/.test(L2) && /hint canvas-a11y/.test(L2) && /hint reduced-motion/.test(L2), L2.split('\n')[0]);
const L3 = await lintText({ path: made });
check('lint: the created templates (single files, Vite, R3F JSX) have no findings', /0 error\(s\), 0 warning\(s\), 0 hint\(s\)/.test(L3), L3.split('\n').slice(0, 3).join(' | '));
const L4 = await lintText({ code: 'const c = new THREE.Color(255, 0, 0);\nimport * as THREE from "three";' });
check('lint: checks pasted code too', /code\.js:1:\d+ warning color-255/.test(L4), L4.split('\n')[1]);
const L6 = await lintText({ path: 'test/fixtures/lint/legacy.html' });
check('lint: old global three.min.js and examples/js addons, with window.THREE checked like an import', /legacy\.html:5:1 warning legacy-script  three\.js r128/.test(L6) && /legacy\.html:6:1 error legacy-addon/.test(L6) && /legacy\.html:13:\d+ error api-removed  Geometry/.test(L6) && /addon-import  OrbitControls/.test(L6), L6.split('\n')[0]);
const L7 = await lintText({ path: 'test/fixtures/lint', limit: 200 });
check('lint: GLSL on WebGPURenderer (ShaderMaterial, onBeforeCompile), only on the WebGPU page', /webgpu-glsl\.html:12:\d+ error webgpu-glsl/.test(L7) && /webgpu-glsl\.html:14:\d+ warning webgpu-glsl/.test(L7) && !/webgl-glsl\.html.*webgpu-glsl/.test(L7), L7.split('\n')[0]);
check('lint: an import map that maps "three" to three.webgpu.js (official WebGPU examples) is not an error', !/webgpu-glsl\.html.*wrong-entry/.test(L7));
const L9 = await lintText({ code: "import * as THREE from 'three';\nconst U = { uTime: { value: 0 } };\nconst a = new THREE.ShaderMaterial({ uniforms: { uTime: U.uTime, uB: new THREE.Uniform(1) } });\nconst b = new THREE.ShaderMaterial({ uniforms: { uRes: new THREE.Vector2() } });" });
check('lint: a shared { value } uniform is fine, new Vector2() as a uniform is not', !/code\.js:3:.*uniform-value/.test(L9) && /code\.js:4:\d+ error uniform-value/.test(L9), L9.split('\n').slice(0, 2).join(' | '));
const L8 = await lintText({ code: '<script src="https://cdn.jsdelivr.net/npm/three@0.150.0/build/three.min.js"></script>\n<script>const g = new THREE.Geometry();</script>' });
check('lint: pasted HTML is checked too', /code\.html:1:1 warning legacy-script/.test(L8) && /code\.html:2:\d+ error api-removed/.test(L8), L8.split('\n')[0]);
const L5 = run(['lint', 'test/fixtures/lint/mistakes.js']);
check('lint: CLI exits 1 when there are errors', L5.code === 1 && /9 error/.test(L5.out));

// assets: convert, inspect, optimize (offline); search and download with THREEPILOT_ONLINE=1
const models = path.join(tmp, 'models');
fs.cpSync(path.join(fixtures, 'models'), models, { recursive: true });
const asset = async args => { const r = await client.callTool({ name: 'assets', arguments: args }); return { text: r.content[0]?.text ?? '', error: r.isError === true }; };
const A1 = await asset({ action: 'convert', file: path.join(models, 'cube.obj'), engine: 'browser' });
check('assets: OBJ with .mtl converts in the browser (size, material, loads)', /size: 2 x 2 x 2/.test(A1.text) && /"Red"/.test(A1.text) && /three\.js: loads with GLTFLoader \(1 mesh/.test(A1.text), A1.text.split('\n')[0]);
const A2 = await asset({ action: 'convert', file: path.join(models, 'wedge.stl'), engine: 'browser' });
check('assets: STL in millimeters gets a units hint', /millimeters/.test(A2.text), A2.text.split('\n').find(l => l.startsWith('size')));
const A3 = await asset({ action: 'convert', file: path.join(models, 'logo.svg') });
check('assets: SVG logo becomes an extruded model (3 shapes, outline skipped, colliders)', /3 filled shape\(s\) extruded/.test(A3.text) && /1 outline-only path/.test(A3.text) && /"dot": halfExtents/.test(A3.text) && /loads with GLTFLoader \(3 mesh/.test(A3.text), A3.text.split('\n')[1]);
const A3b = await asset({ action: 'convert', file: path.join(models, 'logo.png'), out: path.join(models, 'logo-png.glb') });
check('assets: PNG logo is traced (2 colours, white background left out, ring hole kept)', /2 colour\(s\) \(#1e88e5, #e53935\), 3 outline\(s\), background #ffffff/.test(A3b.text) && /loads with GLTFLoader \(2 mesh/.test(A3b.text), A3b.text.split('\n')[1]);
const A3c = await asset({ action: 'convert', file: path.join(models, 'height.png'), picture: 'relief', depth: 0.2, detail: 100 });
check('assets: grey picture becomes a relief (bright = high)', /relief 100 x 100 steps/.test(A3c.text) && /size: 1 x 1 x 0\.1\d/.test(A3c.text) && /three\.js: loads/.test(A3c.text), A3c.text.split('\n').find(l => l.startsWith('size')));
fs.mkdirSync(path.join(models, 'empty-folder'));
const A3d = await asset({ action: 'convert', file: path.join(models, 'empty-folder') });
check('assets: a folder without photos says what photos to take', A3d.error && /20 to 200 photos/.test(A3d.text));
if (process.env.THREEPILOT_CAPTURE_PHOTOS) {
  const C = await asset({ action: 'convert', file: process.env.THREEPILOT_CAPTURE_PHOTOS, out: path.join(tmp, 'capture.glb') });
  check('assets (macOS): photos become a textured model with Object Capture', /Apple Object Capture/.test(C.text) && /baseColor/.test(C.text) && /three\.js: loads/.test(C.text), C.text.split('\n')[0]);
} else console.log('SKIP  assets: photos to 3D (set THREEPILOT_CAPTURE_PHOTOS to a folder of photos; macOS)');
const A4 = await asset({ action: 'convert', file: path.join(models, 'cube.obj'), engine: 'blender', out: path.join(models, 'cube-blender.glb') });
if (/Blender was not found/.test(A4.text)) console.log('SKIP  assets: Blender conversion (Blender not installed)');
else check('assets: Blender converts OBJ when installed', /converted with Blender/.test(A4.text) && /size: 2 x 2 x 2/.test(A4.text), A4.text.split('\n')[0]);
const A5 = await asset({ action: 'convert', file: path.join(models, 'cube.obj') });
check('assets: convert never overwrites', A5.error && /already exists/.test(A5.text));
const A6 = await asset({ action: 'optimize', file: path.join(models, 'logo.glb') });
check('assets: optimize compresses with Draco, is smaller and still loads', /% smaller/.test(A6.text) && /DRACOLoader/.test(A6.text) && /three\.js: loads/.test(A6.text), A6.text.split('\n')[1]);
const A7 = await asset({ action: 'inspect', file: path.join(models, 'logo-optimized.glb') });
check('assets: inspect reports compression and loader needs', /compression: Draco geometry/.test(A7.text) && /GLTFLoader with DRACOLoader/.test(A7.text));
fs.writeFileSync(path.join(models, 'bad.glb'), 'nope');
const A8 = await asset({ action: 'inspect', file: path.join(models, 'bad.glb') });
check('assets: a broken file is reported as FAIL', /FAIL: not a valid glTF/.test(A8.text));
const A9 = await asset({ action: 'inspect', file: path.join(models, 'cube.obj') });
check('assets: inspect of an OBJ points to convert', A9.error && /assets convert/.test(A9.text));
if (process.env.THREEPILOT_ONLINE === '1') {
  const S = await asset({ action: 'search', query: 'wooden chair', type: 'model', limit: 3 });
  check('assets (online): search finds CC0 models', /polyhaven:\S+ {2}"/.test(S.text), S.text.split('\n')[1]);
  const D = await asset({ action: 'download', id: 'polyhaven:painted_wooden_chair_01', dir: path.join(tmp, 'dl') });
  const credits = fs.existsSync(path.join(tmp, 'dl/CREDITS.md')) ? fs.readFileSync(path.join(tmp, 'dl/CREDITS.md'), 'utf8') : '';
  check('assets (online): download writes the model and CREDITS.md', /downloaded "Painted Wooden Chair 01"/.test(D.text) && /CC0 1\.0/.test(credits), D.text.split('\n')[0]);
  const gltf = path.join(tmp, 'dl/painted_wooden_chair_01/painted_wooden_chair_01_1k.gltf');
  const O = await asset({ action: 'optimize', file: gltf, textureSize: 512 });
  check('assets (online): optimize turns textures into 512 px WebP', /largest now 512x512/.test(O.text) && /three\.js: loads/.test(O.text), O.text.split('\n')[1]);
} else console.log('SKIP  assets: search and download (set THREEPILOT_ONLINE=1)');

const det1 = await client.callTool({ name: 'open', arguments: { target: 'test/fixtures/good.html' } });
const det2 = await client.callTool({ name: 'open', arguments: { target: 'test/fixtures/good.html' } });
const img = r => r.content.find(c => c.type === 'image')?.data;
check('same page gives the same screenshot twice (deterministic)', img(det1) && img(det1) === img(det2));

await client.close();

// --- CLI ---
const ok = run(['open', 'test/fixtures/good.html']);
check('cli open good -> exit 0', ok.code === 0 && ok.out.startsWith('OK'));
const bad = run(['open', 'test/fixtures/broken.html']);
check('cli open broken -> exit 1', bad.code === 1 && bad.out.startsWith('FAIL'));
const json = run(['open', 'test/fixtures/dark.html', '--json']);
let parsed = null;
try { parsed = JSON.parse(json.out); } catch {}
check('cli --json is valid JSON', parsed?.verdict === 'FAIL');

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(path.join(root, 'threepilot-out'), { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
