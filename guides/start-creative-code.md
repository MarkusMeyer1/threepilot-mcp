# Start here: creative coding, generative art, data visualization

1. `create` `scene` (plain three.js page) or `poster` (one still frame at print size).
2. `Math.random` is seeded and time is virtual: every run draws the same picture, so you can compare versions. Change the seed in the code to explore.
3. Shaders: `lint` catches uniform mistakes before the page opens; `open` shows the GLSL line that failed to compile.
4. `look` with `compare: "previous"` shows what changed after an edit.
5. `export` `format: "png"` with `scale: 4` for print, `transparent: true` for layering; `format: "sheet"` for a grid of moments; `format: "mp4"` for a loop.
6. Data: load JSON with `fetch` from the project folder; `eval` checks the data arrived.
