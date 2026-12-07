# Nothing shows, or the wrong thing shows: checklist

Start with `open` (errors, blank frame) and then `look` (it lists hidden objects with the reason). Go down this list in order.

1. **An error stopped the page.** `open` lists errors with file:line. Fix the first one. Old API names (`BoxBufferGeometry`, `Geometry`, `outputEncoding`) → `docs` with `error`.
2. **Nothing is drawn at all.** No `renderer.render(scene, camera)` in a loop (`renderer.setAnimationLoop`), or the canvas was never added (`document.body.appendChild(renderer.domElement)`), or it has zero size (`renderer.setSize`).
3. **Object is outside the view.** `look` says "outside the view" or "behind the camera". Move the camera back (`camera.position.z = 5`), `camera.lookAt(0, 0, 0)`, or move the object. `look` with `views` shows where it really is.
4. **Too small or too big.** A model in centimeters is 100 times too large (camera inside it); a model in millimeters looks like a dot. `assets inspect` gives the size and suggests a scale.
5. **Black object.** `MeshStandardMaterial` and `MeshPhysicalMaterial` need light: add `AmbientLight` + `DirectionalLight`, or an environment map (`scene.environment`). `MeshBasicMaterial` and `MeshNormalMaterial` need none.
6. **Near/far planes.** Objects closer than `camera.near` or farther than `camera.far` are cut off.
7. **Facing away.** A plane seen from behind is invisible: `side: THREE.DoubleSide`, or turn it.
8. **Hidden on purpose.** `visible = false`, `opacity: 0` with `transparent: true`, a parent that is hidden or scaled to 0, or a `layers` mismatch with the camera.
9. **Model still loading or failed.** `open` lists failed requests (wrong path, 404) and files still loading. Paths are relative to the page, not the script.
10. **Colors look washed out or too dark.** Textures with color need `texture.colorSpace = THREE.SRGBColorSpace`; tone mapping (`renderer.toneMapping`) changes brightness.
11. **Only on phones.** `look` with `devices: ["phone"]` shows objects cut off at the edge on tall screens: fit the camera to the aspect ratio in the resize handler.
12. **Shader.** `open` shows the GLSL/WGSL line that failed to compile.

Still stuck: `eval` with `return scene.children.map(o => [o.name, o.type, o.visible, o.position.toArray()])`.
