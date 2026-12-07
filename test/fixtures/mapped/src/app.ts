// A TypeScript source; dist/app.js is its compiled form with an inline source map.
interface Player { position: { x: number } }
let player: Player | undefined;

export function tick(dt: number): void {
  player!.position.x += 2 * dt;
}
