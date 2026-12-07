---
name: threepilot
description: Build, check, see and export three.js pages (3D websites, games, product viewers, motion graphics, generative art). Use when writing or fixing three.js code, when a 3D scene is blank or wrong, when a 3D model needs converting or shrinking, or when the result should become a PNG, MP4, GIF, embed code or one offline HTML file.
---

# threepilot: three.js with eyes

Use the threepilot MCP tools if they are connected (create, docs, lint, open, look, perf, interact, eval, assets, export).
Without MCP, run the same tools on the command line: `npx -y threepilot-mcp <tool> ...` (`npx -y threepilot-mcp help <tool>` lists the options). Everything runs locally; no account, no key.

## The loop
1. **Start** from a working template instead of a blank file: `npx -y threepilot-mcp create <template> --dir <folder>`. Templates: scene, hero, scroll, product, game, motion, poster, vite, r3f.
2. **Learn** before guessing an API: `npx -y threepilot-mcp docs "InstancedMesh"`, `docs --error "<console message>"`, `docs --from 150` for upgrade notes. Answers match the installed three.js version.
3. **Check code**: `npx -y threepilot-mcp lint <file or folder>`.
4. **Open** after every edit until it says OK: `npx -y threepilot-mcp open <page.html | URL>`. Dev server: `open http://localhost:5173 --start "npm run dev"`. It prints OK/FAIL, errors with file:line, and the path of a screenshot.
5. **See**: `look <page> --devices desktop,phone,tablet`, `--views front,top,iso`, `--compare previous` or a reference picture. It lists objects that are not visible, with the reason.
6. **Try**: `interact <page> --steps '[{"press":"Space"},{"check":"game.score === 1"}]'`; `--save tests/play.json`, then `--file tests/play.json` after edits.
7. **Measure**: `perf <page> --budget phone`.
8. **Assets**: `assets search --query "wooden chair"` (CC0 only), `assets convert --file model.fbx`, `assets inspect --file model.glb`, `assets optimize --file model.glb`.
9. **Share**: `export <page> --format png|mp4|webm|gif|frames|sheet|html|embed|itch` (`--aspect 9:16`, `--resolution 4k`, `--transparent`, `--scale 4`).

## Rules
- Read the text result; screenshots are extra. Fix the first error first.
- Time in the page is virtual and `Math.random` is seeded: runs repeat exactly.
- When nothing shows: `npx -y threepilot-mcp docs --guide not-visible`.
- Where to start for a kind of work: `docs --guide start-web | start-game | start-3d-artist | start-motion | start-creative-code`.
