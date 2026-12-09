# threepilot workflow: which tool when

The loop: **start → learn → check → see → try → share.** Call `open` after every edit until it says OK.

| Step | Tool | Use it to |
|---|---|---|
| Start | `create` | Get a working page instead of writing one from scratch: scene, hero, scroll, product, game, motion, poster, vite, r3f. |
| Learn | `docs` | Look up a class or method in the three.js version the project really uses, find an official example, explain a console error, read upgrade notes (`from`). |
| Check code | `lint` | Catch old or removed APIs, common agent mistakes, shader uniform mistakes, slow or inaccessible patterns, before opening the page. |
| Check page | `open` | Load the page (file, URL or `start` a dev server) and get OK/FAIL, errors with file:line, and a screenshot. The page stays open for the next tools. |
| See | `look` | List what is on screen and what is not (and why), check from other angles (`views`), on phone/tablet (`devices`), or against a reference picture (`compare`). |
| Measure | `perf` | Frame time, draw calls, triangles, GPU memory, the heaviest objects, against a desktop or phone budget. |
| Try | `interact` | Press keys, click objects by name, drag, scroll, tap; `check` game state; `save` the steps and replay them after edits. |
| Read state | `eval` | Run JavaScript in the page with `scene`, `camera`, `renderer` and `THREE` ready. |
| Assets | `assets` | Convert your FBX/OBJ/STL/SVG/logos/photos to glTF; check and shrink models; CC0 HDRIs, textures and models (Poly Haven, ambientCG) when code is not enough. |
| Share | `export` | PNG (print size, transparent), MP4, WebM with alpha, GIF, frames, sprite sheet, one offline HTML file, embed code (iframe, React, web component), itch.io zip. |

## Rules that save time
- Read the text result first; the picture is extra. Every result says what is wrong in words.
- Time is virtual: the page runs frame by frame, so results repeat. `Math.random` is seeded.
- Fix the first error first. Later errors are often caused by it.
- Ask `docs` before guessing an API name. three.js renames and removes things often.
- Before `export`, call `look` with `devices` for pages that people will open on phones.
- Heavy model? `open` and `perf` say so in numbers; `assets optimize` shrinks it.
- Outputs never go into a folder a dev server watches.

## Guides
- `docs` with `guide: "not-visible"`: what to check when nothing (or the wrong thing) shows.
- `docs` with `guide: "start-web"`, `"start-game"`, `"start-3d-artist"`, `"start-motion"`, `"start-creative-code"`: where to start for each kind of work.
