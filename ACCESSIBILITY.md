# Accessibility

threepilot has two kinds of users: the people and agents who use the tool, and the visitors of the pages they make with it. This file says what threepilot does for each, and what it does not do yet.

## Using threepilot

- **Text first.** Every tool answers in plain text (OK or FAIL, errors, hints, what is on screen and what is not, and why). Screenshots are an extra, so the whole loop works with a screen reader, in a terminal, and with models that cannot read images.
- **Command line.** Every tool also runs from the command line, with exit code 0 or 1 and `--json` output, for people and agents that do not use MCP.
- **No visual-only interface.** threepilot has no app window or web dashboard of its own.

## Pages made with threepilot

- **`lint` hints:**
  - `canvas-a11y`: a `<canvas>` with no text for screen readers (suggests `aria-hidden="true"` for decoration or an `aria-label` that says what the scene shows).
  - `reduced-motion`: a scrolling page with several sections that animates but ignores the visitor's "reduce motion" setting.
- **Embed code from `export`** (iframe, React component, web component) shows a still poster image with alt text instead of the animation for visitors who ask for reduced motion.
- **Templates from `create`:** the hero and scroll templates hide their decorative canvas from screen readers and respect reduced motion; the game's touch buttons and the product viewer's colour buttons have labels.

## Known limits

- A 3D scene in a `<canvas>` is a picture to a screen reader. threepilot can point this out but cannot describe the scene to visitors; the page author has to add the text.
- `lint` checks only the patterns above. It does not replace a full accessibility audit (contrast, keyboard focus, page structure).
- The game template plays with arrow keys, WASD and Space, or on-screen touch buttons; remapping keys is up to the page author.
- MP4, GIF and WebM exports have no captions or audio description.

## Reporting a barrier

If something in threepilot, its output or its templates gets in your way, please [open an issue](https://github.com/MarkusMeyer1/threepilot-mcp/issues/new/choose).
