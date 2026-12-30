# Native Godot WebGPU indirect instances

## Scope

Opt-in optimization for immutable identity-space MultiMeshInstance3D batches. Godot retains its mesh, material, vertex and index buffers, scene uniforms, whole-group culling, render bundles and native indexed draw path. One additional compute submission filters original transform rows and writes the destination MultiMesh and its native indexed argument buffer. Both remain GPU-resident. This feature carries extra cost for the dispatches and submission and uses a second transform buffer. Qualify it on each device before enabling it.

Use this only for registered, immutable transform-only geometry with indexed surfaces, one or two surfaces per mesh, and 2–2,048 instances per group. Review the materials to exclude ordinal-dependent effects, mesh deformation outside its AABB, transparent sorting dependencies, overrides, world-origin changes, visibility fades, motion vectors and custom data. A registered group must have no separate shadow, GI, reflection, secondary camera or other off-screen consumers. A group with Godot LOD indices must stay direct because its indirect command has a fixed per-surface count.

## Integration

1. Include `anchored_indirect.gd` in the project and use a WebGPU template with native indirect MultiMesh support and `RenderingDevice.DRIVER_RESOURCE_BUFFER` handles. The helper is optional. A missing or unsupported bridge leaves the original nodes in place.
2. At export, call `install_anchored_indirect.install(text)` on the generated engine JavaScript before hashing, compression or signing. It matches one supported Emscripten WebGPU ABI and returns its input on an unknown ABI. Keep the Python helper, JS bridge and WGSL together. The generated bridge uses the same GPUDevice as the renderer and keeps its private handle resolver inside the engine closure. No browser prototypes or materials are patched in the export.
3. The application must opt in by setting `window.requestGodotFieldCompaction = true` before engine startup. For a test switch, read the initial query before any session script rewrites the URL. This alone creates no compacted draws. The application controls registration and camera updates.
4. Wait for the initial authored upload before registering. Register each batch once, before the first call to `update()`. Pass true to `add()` only for the reviewed, unshadowed cases described above. Keep the originals stable. The first native render completes allocation and a separate validation dispatch must pass before any node switches to indirect rendering.
5. Call `update()` on the scene thread every frame after camera movement, prior to drawing. Never leave yesterday's culled rows bound when rendering from a different eye or after pausing the selection pass. Use `direct()` before parking, any untracked view or changing camera ownership. Use `close()` before freeing the registered scene. The provider owns one scene lifetime. Use the original path when the provider has closed.

```gdscript
const FieldSelector = preload("anchored_indirect.gd")
var selector

func after_camera_motion(reviewed_static_parts: Array):
 if not OS.has_feature("web"):
  return
 if not selector:
  var window = JavaScriptBridge.get_interface("window")
  var bridge = window.__godotFieldCompaction
  if not bridge or not bridge.ready():
   return
  selector = FieldSelector.new(bridge)
  for part in reviewed_static_parts:
   selector.add(part, true)
 selector.update(get_viewport().get_camera_3d())
```

The mono helper switches back to direct drawing on XR, missing camera or invalid data. A host that owns both exact, conservative eye frusta can instead call `submit([left_planes, right_planes], true)` before the draw. Both eye arrays must contain six normalized, outward-facing world-space planes. Pad for head movement and late pose corrections. The shader keeps the union. Use `direct()` whenever the eye set cannot be guaranteed. The reference WebGPU world uses direct rendering for XR.

## Tests and evidence

Run `node test_anchored_indirect.mjs` for bridge and lifecycle checks. Run `test_anchored_indirect.gd` in a headless debug project containing the helper to exercise real MultiMesh resources, direct fallback, shadow exclusion, transform checks, and LOD rejection.

The isolated M670 implementation used the actual 62 unshadowed ridge and thicket groups. The desktop Blackwell WebGPU probe checked 21,224 original transform rows, including stable ordering and bitwise preservation of surviving rows, plus 868 indexed command records against CPU visibility tests. All 3,600 recorded indirect draw calls bound the matching output transform buffer and a Godot material. Across six frame samples after whole-group rejection, the affected draws went from 1,806,714 triangles at their original instance counts to 1,126,168 after compaction. This is a 37.668% reduction for those draws only. Four asynchronous screen comparisons had a maximum mean absolute channel difference of 0.028/255. This result does not demonstrate identical pixels or a frame-time improvement. The test observed buffers in a separate diagnostic harness. The exported helper performs no CPU GPU-buffer reads.

## Reuse on repeated full and empty batches

The dense-field revision passes each reviewed group's original world AABB to the host once. The conservative test uses an extra margin. A complete or empty output remains valid while the static batch remains fully inside or outside respectively. Every transition, intersecting box, invalid box and stereo view recomputes the output. Ensure the engine AABB encloses all transforms, including any legal vertex displacement. Keep source and destination resources alive and immutable for the life of the registration. The host never assumes that an earlier partial selection still applies.

A second four-view desktop probe with 604 dense batches involved 14,802 transforms. Of 93,016 possible dispatches over 154 updates, 75,096 were safely skipped. All 26,228 recorded indirect draw calls used the expected output buffer and material. The CPU oracle verified 103,614 transform rows and 5,530 native command records. This is static-view work reduction. Test actual moving-camera costs before promotion.
