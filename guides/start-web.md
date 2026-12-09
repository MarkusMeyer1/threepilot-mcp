# Start here: web designers (hero, scroll scene, product viewer)

You describe the section; the agent builds and checks it; you paste the result into your site (Webflow, Framer, WordPress, React, plain HTML).

1. `create` `hero` (text + 3D shape, responsive), `scroll` (scene that moves as the page scrolls) or `product` (model viewer, drag to turn).
2. Change colors, text, shape or model. Build shapes in code first; bring the user's own model or logo with `assets convert`. For an environment light (HDRI) or, if really needed, a ready-made model: `assets search` (CC0 only, free for any use).
3. `open` until OK. Then `look` with `devices: ["desktop", "phone", "tablet"]`: nothing may be cut off on any screen.
4. `interact` with `scrollTo` steps for scroll scenes, `drag` for product viewers.
5. `perf` with `budget: "phone"`: keep draw calls and texture memory in the phone budget.
6. `export` with `format: "embed"`: an iframe snippet with a poster picture and reduced-motion support, a React component (`Scene3D.jsx`) and a web component (`scene-3d.js`). `format: "html"` gives one offline file; `format: "png"` a fallback picture.

Tips: respect `prefers-reduced-motion`; keep text as HTML over the canvas (search engines and screen readers read it); keep the model under a few MB (`assets optimize`).
