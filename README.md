# threepilot: build three.js with your AI coding agent

**Build three.js games, product viewers, 3D websites and motion loops (WebGL or WebGPU) by describing them to your coding agent** (Claude Code, Cursor, Codex, VS Code Copilot, Gemini CLI, Windsurf or a local model). threepilot is the MCP server that gives your agent what it needs to get there: working starters, the right three.js API for your version, eyes on the result, your own models and logos turned into 3D, and export to MP4, GIF, PNG or one HTML file you can send to anyone.

<p align="center"><img src="media/game.gif" width="100%" alt="A robot shoots its way through jungle ruins and shoves a crate off the path, made by a coding agent with threepilot"></p>
<p align="center"><sub>A gameplay moment made by a coding agent with threepilot: code only, no outside models or textures, checked and exported to GIF and MP4 with threepilot. <a href="examples/game/index.html">Source</a></sub></p>

<p align="center"><a href="https://insiders.vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522threepilot-mcp%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522threepilot-mcp%2522%255D%257D"><img src="https://img.shields.io/badge/VS_Code-Install_threepilot-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white" alt="Install in VS Code"></a> <a href="https://insiders.vscode.dev/redirect?url=vscode-insiders%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522threepilot-mcp%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522threepilot-mcp%2522%255D%257D"><img src="https://img.shields.io/badge/VS_Code_Insiders-Install_threepilot-24bfa5?style=flat-square&logo=visualstudiocode&logoColor=white" alt="Install in VS Code Insiders"></a> <a href="https://cursor.com/en/install-mcp?name=threepilot-mcp&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInRocmVlcGlsb3QtbWNwIl19"><img src="https://cursor.com/deeplink/mcp-install-dark.svg" height="20" alt="Install in Cursor"></a> <a href="https://mcpservers.org/servers/markusmeyer1/threepilot-mcp"><img src="https://mcpservers.org/badge.svg" height="20" alt="Listed on mcpservers.org"></a></p>

## What you can make

| You are | Ask your agent | What you get |
|---|---|---|
| Web designer | "A 3D hero for my landing page that follows the mouse and works on phones" | A hero section checked on desktop, phone and tablet, with embed code for Webflow, Framer, WordPress or React |
| Game maker | "A small platformer with coins, keyboard and touch controls" | A playable game your agent has play-tested, zipped for itch.io |
| 3D artist | "Put my FBX chair in a product viewer and make it load fast" | Your model converted to glTF and compressed, in a viewer that loads fast on phones |
| Motion designer | "A 4-second seamless loop in 9:16 for Reels" | An MP4 that loops without a seam, or a transparent WebM or PNG sequence |
| Creative coder | "A generative poster I can print at A3" | A PNG at print resolution |
| Brand designer | "Turn our logo into a 3D object for the website" | Your SVG, PNG or JPG logo as a 3D model |

<p align="center"><img src="media/city.gif" width="480" alt="A rainy cyberpunk city flythrough, made by a coding agent with threepilot"><br><sub>A seamless 15-second motion loop, made and exported the same way. <a href="examples/city/index.html">Source</a></sub></p>

## How it helps your agent

- **Starts from code that works:** templates for 3D scenes, games, website heroes, scroll scenes, product viewers, motion loops, posters, Vite and React Three Fiber.
- **Writes three.js for your version:** API, official examples and upgrade notes come from the three.js your project uses, so the agent does not write outdated code.
- **Sees and tests the result:** opens the page in a real browser, tells the agent in plain text what is on screen and what is wrong, plays it with keyboard, mouse and touch, and measures speed on desktop and phone.
- **Hands you a finished file:** MP4, GIF, PNG, one offline HTML file, embed code for a website or an itch.io zip.

No account, no API key, no telemetry. Works offline with the Chrome or Edge already on your computer. Any model works, including ones that cannot read images: every answer is text first, with a screenshot as an extra.

## Install in your agent

The server is the same everywhere: `npx -y threepilot-mcp`. Only the place you register it differs. VS Code and Cursor users can also use the install buttons at the top.

Also listed in the official [MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.MarkusMeyer1/threepilot-mcp` and on [Glama](https://glama.ai/mcp/servers/MarkusMeyer1/threepilot-mcp).

| Agent | Command or config |
|---|---|
| Claude Code | `claude mcp add threepilot-mcp -- npx -y threepilot-mcp` |
| Codex | `codex mcp add threepilot-mcp -- npx -y threepilot-mcp` |
| Gemini CLI | `gemini mcp add threepilot-mcp npx -y threepilot-mcp` |
| Cursor, Windsurf, Claude Desktop | `{ "mcpServers": { "threepilot-mcp": { "command": "npx", "args": ["-y", "threepilot-mcp"] } } }` |
| VS Code (Copilot) | `.vscode/mcp.json`: `{ "servers": { "threepilot-mcp": { "command": "npx", "args": ["-y", "threepilot-mcp"] } } }` |
| Any agent that runs shell commands | use the command line below |

The ChatGPT app cannot start local MCP servers for individual users; use Codex instead.

## Tools

Ten tools cover the whole loop: start, learn, check, see, try, share.

| Tool | What it does |
|---|---|
| `create` | Writes a starting point known to work: 3D scene, website hero, scroll scene, product viewer, platformer game, social-video loop (16:9, 9:16, 1:1, 4:5), generative poster, Vite project, React Three Fiber project. Never overwrites files. |
| `docs` | Answers from the three.js version your project really uses: classes, members and import lines, the 621 official examples that show them, what an old name became, what an error message means, upgrade notes between releases. |
| `lint` | Finds mistakes before running: outdated or wrong APIs for your version, wrong import paths, old `three.min.js` script tags, GLSL shaders on WebGPURenderer, colour and texture setup, camera and resize bugs, allocations in the render loop, missing lights, mixed three.js versions, accessibility and reduced-motion hints. Suggests fixes, never edits files. |
| `open` | Opens a page (HTML file, dev server URL, or a dev server it starts for you) on desktop, phone or tablet and answers OK or FAIL: errors with the file and line in your source (source maps followed), files that failed to load, blank or black frames, what the scene contains, a hint for the fix, a screenshot. The page stays open for the tools below. |
| `look` | Which objects are on screen and how much of the picture each covers; which are not visible and why (hidden, behind the camera, outside the view, covered by another object, zero scale); objects cut off at the screen edge; the same moment on desktop, phone and tablet side by side; extra views from other directions; labels; comparison with the previous picture or a reference image. |
| `eval` | Runs JavaScript in the open page with `scene`, `camera` and `renderer` ready, to read game state or try a change. |
| `interact` | Keyboard, mouse, touch, scroll and frame stepping, with checks such as `game.score > 0`. Saves the steps as a test to replay after edits; can record a video of the run. |
| `perf` | GPU, frame time, draw calls, triangles, GPU memory, the most expensive objects and largest textures, leaks, and the result against desktop and phone rules of thumb. |
| `assets` | Your files to `.glb`: FBX, OBJ, USD, Blender, SVG and picture logos, photos (see below), with compression. Model reports (size, triangles, textures, animations, Rapier colliders, phone weight, whether three.js loads it). When code is not enough: CC0 HDRIs, textures and models from Poly Haven and ambientCG, with CREDITS.md. |
| `export` | PNG up to 4x sharp or transparent; MP4 (H.264) with perfectly smooth frames on any machine, in 16:9, 9:16, 1:1 or 4:5 up to 4K, with a loop check; WebM with transparency; GIF; PNG sequence; contact sheet; one offline HTML file that runs with no server; embed code (iframe with poster and reduced motion, React component, web component); an itch.io zip. Vite projects are built first. |

## Guides for agents

Short guides ship with the package, for agents that need a push in the right direction (small and local models especially):

- **Which tool when** and **nothing shows: a checklist**, as MCP resources (`threepilot://guide/workflow`, `threepilot://guide/not-visible`).
- **Where to start** for web designers, game makers, 3D artists, motion designers and creative coders, as MCP prompts (`start-web`, `start-game`, `start-3d-artist`, `start-motion`, `start-creative-code`) and a `not-visible` prompt.
- The same text through `docs` with `guide`, for clients without prompts or resources: `npx threepilot-mcp docs --guide not-visible`.
- [`skill/threepilot/SKILL.md`](skill/threepilot/SKILL.md): a skill for agents that read skills (copy the folder into your agent's skills folder), or paste its body into your `AGENTS.md`. It covers the command line, so agents without MCP can follow the same loop.

## Assets: models, logos and photos to glTF

`assets` brings outside material into three.js as `.glb`:

- **3D files:** FBX, OBJ (with .mtl), STL, PLY, USD/USDZ, Collada, 3DS, VRML, 3MF and `.blend`. Blender is used when installed; three.js loaders in the browser otherwise.
- **SVG logos:** each filled shape becomes an extruded part with its colour, standing upright and sized in meters.
- **PNG or JPG logos:** flat colour areas are traced into outlines (background and anti-aliasing left out), then extruded like an SVG.
- **Grey pictures:** brightness becomes height, for embossed pictures, lithophanes or terrain from a height map.
- **Photos of an object (macOS):** a folder of 20 to 200 photos taken all around one object becomes a textured model with Apple Object Capture. Needs Apple's free Command Line Tools once (`xcode-select --install`).
- **Optimize:** Draco geometry, WebP textures and a texture size limit, checked by loading the result in three.js. Animations are kept.

Every conversion ends with a model report and a check that three.js loads the file.

## Command line

Every tool also works without MCP:

```sh
npx threepilot-mcp create game --dir my-game        # working starter
npx threepilot-mcp docs InstancedMesh               # API for your three.js version
npx threepilot-mcp lint src                         # mistakes, with fixes
npx threepilot-mcp open index.html                  # OK/FAIL report, exit code 0 or 1
npx threepilot-mcp open index.html --device phone --json
npx threepilot-mcp open http://localhost:5173 --start "npm run dev"
npx threepilot-mcp look index.html --devices desktop,phone,tablet
npx threepilot-mcp perf index.html
npx threepilot-mcp assets search --query "wooden chair"
npx threepilot-mcp assets download --id polyhaven:painted_wooden_chair_01
npx threepilot-mcp assets convert --file logo.svg
npx threepilot-mcp assets optimize --file model.glb --textureSize 1024
npx threepilot-mcp export index.html --format mp4 --seconds 6
npx threepilot-mcp export index.html --format mp4 --aspect 9:16 --resolution 4k
npx threepilot-mcp export index.html --format webm --transparent
npx threepilot-mcp export index.html --format html        # one offline file
npx threepilot-mcp export index.html --format embed       # iframe, React, web component
npx threepilot-mcp export my-vite-app --format itch       # builds, then zips for itch.io
npx threepilot-mcp help assets                      # options of one tool
```

Example report:

```
FAIL  dark.html
browser: Google Chrome 158 · viewport 1280x720 · 670 ms
scene: three r187 · WebGLRenderer · 1 Mesh · 1 draw call(s) · 4096 triangles
picture: running loop, no visible change · 100% one colour · brightness 0/255 · contrast 0
issues:
- blank frame: 100.0% of the picture is one colour
hints:
- 1 mesh(es) use a lit material (e.g. MeshStandardMaterial) but the scene has no lights and no environment map. Add lights or set scene.environment.
```

## How it works

- Time is virtual: the page's clock only moves when threepilot steps it, so slow machines give the same frames as fast ones, and the same page gives the same picture every run (Math.random is seeded).
- The scene is read through the `__THREE_DEVTOOLS__` hook that three.js already calls, so your page needs no changes.
- Works with both WebGLRenderer and WebGPURenderer (including TSL node materials): open, look, perf, export, lint and docs all handle WebGPU pages.
- The three.js API index is built from the three.js installed in your project (or the bundled copy), so answers match your version.
- Video is encoded inside the browser with WebCodecs and written as MP4 or WebM by [Mediabunny](https://github.com/Vanilagy/mediabunny); GIFs by [gifenc](https://github.com/mattdesl/gifenc).
- The single HTML file keeps every script, model and texture the page loaded, inlined, and is checked by opening it alone with the network off.

## Privacy and network

- Pages are served from your project folder on `127.0.0.1` only. Internet requests from the page are blocked unless you pass `allowNetwork` (`--allowNetwork` on the command line).
- Only `assets search` and `assets download` go online, to Poly Haven and ambientCG. Nothing else leaves your machine.
- Your files are never overwritten: `create` and `assets` stop with a message when a file exists. `export` writes to `threepilot-out/` and replaces its own earlier export there, so you can export again after an edit; anywhere else an existing file is kept and the export gets the next free name (`logo-2.png`).

Set `THREEPILOT_BROWSER` to `chrome`, `msedge`, `chromium` or a browser path to choose the browser, and `THREEPILOT_BLENDER` to point to Blender.

## Requirements

Node.js 20.6 or later, on macOS, Windows or Linux. Uses the Chrome or Edge already on your computer, or downloads a headless Chromium once.

## Credits

Official example listings come from [three.js](https://github.com/mrdoob/three.js) (MIT). Upgrade notes are summarized from the three.js [Migration Guide](https://github.com/mrdoob/three.js/wiki/Migration-Guide); every answer links to the section for that release.

## License

MIT
