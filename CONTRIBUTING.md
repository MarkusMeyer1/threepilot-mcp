# Contributing to threepilot

Thanks for helping. Bug reports, ideas and pull requests are all welcome.

## Reporting a bug or asking for something

Open an [issue](https://github.com/MarkusMeyer1/threepilot-mcp/issues/new/choose) and pick a form. For a bug, the text threepilot returned and a small page that shows the problem help most. Security problems go through a [private report](https://github.com/MarkusMeyer1/threepilot-mcp/security/advisories/new) instead (see [SECURITY.md](SECURITY.md)).

## Running it from source

You need Node.js 20.6 or later, and Chrome or Edge (or set `THREEPILOT_BROWSER=chromium` to download a headless Chromium once).

```sh
git clone https://github.com/MarkusMeyer1/threepilot-mcp.git
cd threepilot-mcp
npm ci
npm test
```

`npm test` builds `dist/` and runs `test/e2e.mjs`: it starts the MCP server over stdio the way an agent does, calls every tool and checks the answers, then runs the command line. Each check prints `PASS`, `FAIL` or `SKIP`.

Optional checks, off by default:

- `THREEPILOT_ONLINE=1`: `assets search` and `assets download` against Poly Haven and ambientCG.
- `THREEPILOT_CAPTURE_PHOTOS=<folder of photos>`: photos to 3D (macOS only).

To try your build in an agent, point its MCP config at `node /path/to/threepilot-mcp/dist/cli.js` instead of `npx -y threepilot-mcp`. The command line works the same way: `node dist/cli.js open index.html`.

## Where things are

| Path | What |
|---|---|
| `src/tools/index.ts` | The list of the ten tools |
| `src/<tool>.ts` | One file per tool (`create`, `docs`, `lint`, `look`, ...); `open` and `export` are in `src/tools/core.ts` |
| `src/session.ts`, `src/browser.ts`, `src/runtime.ts` | The local server, the browser, the virtual clock |
| `templates/` | Starters written by `create` |
| `guides/` | Guides served as MCP resources and prompts, and by `docs --guide` |
| `skill/threepilot/SKILL.md` | The skill for agents without MCP |
| `data/` | three.js example list and upgrade notes, built by `scripts/build-data.mjs` when the bundled three.js version changes |
| `test/e2e.mjs`, `test/fixtures/` | The tests and the pages they open |

## What a change should keep

- **Text first.** Every answer must make sense to a model that cannot read images. Screenshots are an extra. Keep answers short.
- **Few tools.** New abilities go into one of the ten tools as an option, not into a new tool.
- **Offline and private.** Pages are served on `127.0.0.1` from the project folder only, and the page cannot reach the internet unless `allowNetwork` is set. Only `assets search` and `assets download` go online. No accounts, API keys or telemetry.
- **Nothing to install.** No ffmpeg or other system tools are required. Use a local tool (Blender, for example) when it is there, with a fallback that always works.
- **Every OS.** macOS, Windows and Linux. Do not rely on `sh`, and use `path` functions for file paths. CI runs the tests on all three.
- **User files are safe.** `create` and `assets` never overwrite a file; `export` follows the rules in the README.
- **Tests.** A new behaviour gets a check in `test/e2e.mjs`. If a guide names a tool or option, the tests check that it exists.

## Pull requests

1. Fork the repository and make a branch.
2. Make the change, with a test.
3. Run `npm test`.
4. Open a pull request and fill in the checklist.

Small pull requests are reviewed faster. For a large change, open an issue first so we can agree on the approach.

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).

Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
