# Automatic detail for one authored world

The installed helper uses frame intervals, the current camera and existing Godot mesh LODs. It never downloads a replacement, hides a cell, modifies a material or changes physics. A surface without native LODs keeps its geometry. Enable this only after checking LOD coverage, visual quality and frame times on target hardware.

## WorldStream3D

Install via `install-world-stream.py` and set `automatic_detail` on WorldStream3D. It defaults to off. Keep `detail_target_hz` at zero for automatic timing or set the intended 24–240 Hz cadence. The host registers activated cell roots and unregisters retiring cells. Pausing, losing the observer, disabling the option and stopping restore the original biases. Content verification and readiness gates remain with the loader. Detail reduction cannot make a missing cell ready.

For a large world, add `"index_native_lods": true` inside the plan's `settings`. Bake with the editor menu or `build-stream-world.py` with `--editor` pointing at the matching editor. The offline bounds pass inspects each distinct static ArrayMesh resource once and stores eligible resource paths in each cell's `native_lod_meshes`. An absent index when requested, an empty index, path mismatches and declared dynamic containers preserve authored detail. Rebuild on content changes. The index is a selection hint and grants no permission to load content.

## Ordinary scene host

Use the installed script directly without a WorldStream3D node. Call on the main thread for already loaded, trusted static content. Use non-overlapping roots in the camera's viewport. Exclude animated, dynamic or sensitive subtrees before registration with `node.set_meta("adaptive_detail_exclude", true)`. Skeleton subtrees, skinned meshes and blend shapes are skipped. Re-register on hierarchy changes. Avoid sharing a managed mesh instance between controllers.

```gdscript
extends Node3D
const Detail = preload("res://addons/world_stream/adaptive_detail.gd")
var detail := Detail.new()

func _ready() -> void:
    detail.track("room", [$StaticRoom])

func _process(_delta: float) -> void:
    detail.update(get_viewport().get_camera_3d())

func _notification(what: int) -> void:
    if what == NOTIFICATION_PAUSED or what == NOTIFICATION_APPLICATION_PAUSED:
        detail.suspend()

func _exit_tree() -> void:
    detail.clear()
```

- `track(key: String, roots: Array, eligible_mesh_paths: Variant = null) -> void` replaces a registration. With null the incremental scan considers static ArrayMeshes. Supply an Array or PackedStringArray of eligible `res://` paths from an offline scan to restrict work. An empty list registers nothing. No runtime mesh surface payloads are copied.
- `update(camera: Camera3D, target_hz: float = 0.0) -> void` runs once each process frame. Use a current perspective camera. An unavailable camera, unsupported projection or disabled viewport mesh LOD restores authored bias.
- `untrack(key: String) -> void` restores bias before replacing or freeing a root. External edits to the bias take precedence.
- `suspend() -> void` restores bias and resets timing while retaining registrations. Call on pause or backgrounding. `clear() -> void` also releases registrations.
- `metrics() -> Dictionary` exposes mode, views, cadence, sample counts, level, changes, groups, tracked and adjusted instances. WorldStream3D exposes these as `stream_metrics().detail` while active. Adjusted counts measure bias changes. The renderer makes the final LOD choice.
- `stereo_planes() -> Array` returns a pair of world-space plane arrays when available, otherwise an empty array. Test either eye independently.

## Selection and limitations

Flat timing uses the display rate limited by the engine cap. A platform without a reported display rate needs a coherent fast half of a 45-sample window to infer cadence. Set an explicit goal when sustained slow startup may distort calibration. XR requires a tracked XRCamera3D, an active XR viewport and both projections and eye offsets. Two valid views enable either-eye streaming demand and turn prediction. A missing second view, including a WebXR interface exposing one draw pass at a time, preserves the host's existing view selection and disables bias reduction. Unknown XR refresh also disables reduction unless an explicit cadence is supplied.

The controller samples elapsed process time. This includes simulation and CPU stalls. It cannot diagnose a GPU bottleneck. Gaps of 250 ms or more reset pressure. Each window spans about half a second of target frames with at least 18 samples. A frame is late above 120% of budget. Two consecutive windows at 20% or more late move one step towards 0.8 or 0.6 times authored bias. Six windows at 5% or fewer late restore one step.

Each evaluation preserves authored bias within six metres and outside both views. Visible bounds qualify below an estimated 80 pixels in the most demanding view and recover at 112 pixels. A camera jump over six metres clears pending reductions. Discovery and evaluation rotate over groups with up to 64 scan steps and 32 evaluations per update, a cooperative 350 microsecond work target and at most 256 adjusted instances. Reassessment can trail motion. Registration, synchronous restoration and retirement have separate costs. Measure with real content.

Run `python -B test-adaptive-detail.py /path/to/editor` from `misc/webgpu_scripts` for headless lifecycle, timing, bake and simulated asymmetric stereo checks. Validate headset tracking, binocular appearance and actual frame cost on hardware before enabling.
