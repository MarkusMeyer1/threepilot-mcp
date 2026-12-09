# Start here: making a game

1. `create` `game`: a platformer with a game loop, keyboard and touch buttons, jumping and gravity, coins, a camera that follows, and `window.game` (score, player position) for checks. Rename and reshape from there.
2. Characters and props: build them in code from three.js shapes and materials, so there are no files to load. Only if a ready-made model is really needed: `assets search` with `type: "model"` (CC0). `assets inspect` on a model file gives the size and a collision box ready for physics.
3. After each change: `open`, then `interact` to play: `press` keys, `tap` on phones, `check` the game state (`"game.score === 1"`).
4. Save a play test with `interact` `save: "tests/jump.json"`; replay it after every edit with `file`. A failing check names the step.
5. `eval` reads score, health or positions; `look` shows what the player sees; `perf` keeps the frame time under 16 ms.
6. Share: `export` `format: "itch"` (a zip ready for itch.io), `format: "html"` (one offline file), or `format: "mp4"` / `"gif"` for a trailer clip. `interact` `record: true` films a play run.
