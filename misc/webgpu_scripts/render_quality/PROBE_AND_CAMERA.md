# Opt-in actor light and camera checks

These helpers consume existing Godot 4 resources. They require no renderer rebuild, network connection or live scene hooks. Add the selected files under your project and explicitly preload the corresponding script. Keep diagnostics out of shipping scripts unless needed. Nothing enables itself.

## Dynamic actors in a baked room

```gdscript
var field = preload("res://baked_probe_field.gd").new()
if field.load_volume($Light):
    var hit: Dictionary = field.inspect(global_transform.origin)
    if not hit.is_empty():
        print(hit.indices, hit.weights, hit.dc)
```

Call after attachment. The reader snapshots one static LightmapGI using the Godot 4.9 internal probe dictionary. It mirrors the six-word binary partition tree, tetrahedron lookup and clamped barycentric weighting used for camera-independent dynamic light capture. It rejects empty leaves, corrupt topology, ill-conditioned points and extrapolation. Recreate on re-bake or transform changes. The nine coefficients are in linear baked units. DC is luminance of the first coefficient. It is **not** face brightness. Interpolation, materials and direct light also affect pixels. Overlapping volumes, blend, occlusion/leakage and the renderer’s exact animated bounds are outside this check.

Use `field.inspect(part.global_transform * part.get_aabb().get_center())` for an approximate mesh center. Sample the expected route, including motion past doors, at body and face heights. Review the room with constant exposure, a fixed camera, unchanged animation and an existing-fill control. Select acceptable min/max DC from validated samples in that particular bake. Pass the reviewed world-space samples to `field.enable_for_room(parts, route, min_dc, max_dc)` once after instancing. This helper only touches an explicit array of currently-disabled MeshInstance3D parts. It preflights the full route and all parts, then opts them into dynamic GI on capable renderers. Leave current fill and GI settings intact on rejection. Never use the probe bounds to switch appearance every frame. Rerecord the pipeline profile and test first appearances before deploying a new GI permutation. A successful probe lookup alone cannot validate perceived lighting.

## Same-camera visual references

Use a dedicated active non-XR perspective camera and render scale 1. A route is a JSON array of eye XYZ meters, look-at XYZ meters and vertical FoV degrees in Godot axes. Use a nondegenerate target and Y up.

```gdscript
var gate = preload("res://reference_camera.gd")
var pose = [0.32, 1.51, -0.48, 0, 1.98, -3.63, 56.0]
if gate.apply(camera, pose, Vector2i(1920, 1080)):
    print(JSON.stringify(gate.receipt(camera)))
```

Verify the actual image, visible content and projection after the camera settles. The helper changes a diagnostic camera in place. It preserves the clip planes. It does not disable another script that may move the camera.

Run `python -B reference_pair.py pair.json` with Pillow installed. Supply top-level `route`, `reference` and `candidate` fields. Each side needs an image path relative to the manifest, its lowercase SHA-256 as `sha256`, a camera `receipt` from the captured frame and a `contract` dictionary. Record an independently verified SHA-256 of each shared canonical input named in `reference_pair.CONTRACT`. Use the same units, handedness, origin and viewport on each side. Missing metadata, image identity changes, scale differences, unequal raster sizes or camera deviations over 1 mm or 0.01 degrees block qualification. Exit 1 means blocked. Exit 2 means malformed input. Exit 0 only admits a manual review. This tool cannot authenticate supplied evidence or infer camera equivalence from the pictures alone.

Run `python -B -m unittest test_reference_pair` in this directory. For runtime controls put baked_probe_field.gd, reference_camera.gd and test_probe_field.gd together at the root of an empty project, then run `godot --headless --path . --script res://test_probe_field.gd`.
