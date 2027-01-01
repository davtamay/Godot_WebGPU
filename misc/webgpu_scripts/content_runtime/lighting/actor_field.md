# Visibility-weighted actor fill

This optional Godot Mobile helper approximates diffuse indirect light over a horizontal band of nearby actor heads. It leaves scene exposure, baked lightmaps and shadow settings untouched. It adds a shadowless diffuse point light per active actor, so it costs shading work, competes with other local lights and can saturate highlights. Keep it disabled until the intended route, mobile light cap, frame budget, receiver layers and material response have been measured. There is no XR path.

## Offline bake

Use a validated TriangleMesh made from static opaque room geometry. Include walls and dividers. Exclude glass, cutout cards, dynamic doors and actors. Do not use this single-state field where changing doors matter. Keep world coordinates and probe SH axes aligned. The bake expects the nine Godot LightmapGI coefficients per probe and a linear exposure of one. Reject unsupported transformed probes or normalize order, coordinate frame and exposure before baking.

```gdscript
const Bake = preload("bake_actor_field.gd")
var data = Bake.bake(tree, points, sh, origin, size_in_cells, 0.25, 2.25)
var encoded = Bake.encode(data)
```

Choose the origin height at head level. Generate separate grids for each floor. Avoid placing the grid boundary in the middle of an important shot. The visibility kernel casts a segment to each nearby sample. Four short crossing tests downweight wall-adjacent samples. Each grid point stores three DC channels, three signed first-order channels and a visibility weight in seven bytes. The encoded result can be serialized as JSON. Bind it to a verified content revision and rebake whenever the mesh, blockers or lighting change. No per-frame raycasts are required.

## Runtime

```gdscript
const Fill = preload("actor_field.gd")
var first = Fill.new()
var second = Fill.new()
if first.prepare(encoded) and second.share_from(first):
    if first.attach(room, meshes_a, 1 << 19, 0.5, allow_fill):
        if not second.attach(room, meshes_b, 1 << 18, 0.5, allow_fill):
            first.detach()
```

Call each controller's `tick(head_world_position)` after updating its animation. Call `detach()` on both before unload, hiding an actor, changing viewport, changing scene layers or entering XR. Explicit enablement is required. Reserve a different, unused receiver layer per actor. The initial collision check sees scene-tree geometry in the current viewport only. Keep these layers reserved across streamed geometry, server-side draws and shared worlds. Confirm unrelated lights, visibility masks and reflection captures do not gain new receivers by adding that bit. Never share actor geometry between controllers. Use unscaled, world-aligned room transforms and validate against first-person and third-person poses. Discard a controller after a failed setup.

For headless testing copy the three GDScript files together into a scratch Mobile project. Run the editor with `--headless --path . --script test_actor_field.gd` and check for the PASS message. The fixture exercises wall visibility, edge weighting, disabled state, independent layers, malformed data and restoration.
