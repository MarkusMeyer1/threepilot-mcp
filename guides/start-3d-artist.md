# Start here: 3D artists (Blender, Cinema 4D, Maya, CAD)

Bring your own model to the web.

1. `assets convert` your file: glTF/GLB as is; FBX, OBJ, STL, PLY, USD/USDZ, Collada, .blend and more, through Blender if installed, else three.js loaders (.blend needs Blender). A folder of photos around an object becomes a model on macOS (Apple Object Capture).
2. `assets inspect`: size in meters (warns about centimeter/millimeter scale), triangles, textures, animations, phone weight, collision boxes for physics, whether three.js loads it.
3. `assets optimize`: Draco geometry and WebP textures, `textureSize: 1024` for phones. The result says how much smaller it got.
4. `create` `product` and put your .glb path in `MODEL_URL`: a turntable viewer with environment light.
5. `look` with `compare` and the path of your render: how much of the picture differs from your Blender render, with a difference picture. `views` shows all sides.
6. `export` `format: "mp4"` for a turntable video, `format: "png"` with `transparent: true` for stills, `format: "embed"` for a web page.
