# World streaming for Godot

This optional editor add-on connects the existing predictive world builder, content store and scheduler. It adds two node types and a manifest field on the export preset. A gate gives the loader an early destination hint for a portal or path junction. The scheduler still owns the activation, frame and residency budgets. The default configuration preserves geometry, shading, resolution and anti-aliasing. It does not ship a custom GPU driver.

## Install and build

1. In the fork, run `python3 misc/webgpu_scripts/install-world-stream.py /path/to/project`. The installer creates `addons/world_stream` and refuses to overwrite an existing installation. In a prepackaged distribution the same folder can be copied directly into a project.
2. Enable **World Streaming** under **Project Settings → Plugins**. Use a trusted project and a matching Godot editor. The build command requires Python 3.9+ on PATH, named `python3` on Linux/macOS or `python` on Windows. The game needs no Python runtime.
3. Save your source scenes and an input plan in your project. Choose **Project → Tools → Build streaming world from plan…** and select the plan. The command launches the supplied builder, runs the matching editor headlessly to measure bounds, then compares reconstructed nodes and stored resources. Use only a manifest announced as verified in Output. Existing output folders stay intact. A repeated build uses a new numbered folder. Keep obsolete generated directories out of staged exports.
4. Add **WorldStream3D** under the scene root at identity transform. Assign the generated `world.json` to **Manifest**, a player or camera to **Observer**, and an optional camera for visibility. Enable **Prioritize Required Cells** to protect actual demand at capacity in single-view mode. Leave scene loading to this node. Do not also instantiate the same authored areas.
5. Add **WorldStreamGate3D** as a direct child at each doorway. Choose the first cell on the far side. The Inspector suggests cell IDs for worlds up to 256 cells. An approach triggers the most urgent single hint when the estimated time to arrive fits the transfer estimate plus the safety margin. A hint does not force activation or keep an area pinned. Clearing it withdraws priority on the next plan. Already issued requests may complete. Disable **Enable Gates** for an A/B comparison.
6. Use **Run Project** to preview. In the export preset set **World Stream → Manifest** to the same JSON. Use **All resources** so the dynamically referenced scenes are present. The plugin embeds a validated copy in the pack. With an empty preset field no files are added. Before shipping, stage the intended run-time files, exclude authoring-only scenes and run the existing content preparation and partitioning workflow with the generated `content.json`. A regular Godot PCK exercises local scene loading. Network delivery still requires the fork's content store and partitioned Web export.

### Example input plan

```json
{
  "application": "walk",
  "max_unit_nodes": 32,
  "settings": {
    "activation_distance": 12,
    "required_distance": 5,
    "retain_distance": 25,
    "max_prepared_cells": 24,
    "frame_budget_ms": 2,
    "retention_seconds": 6
  },
  "areas": {
    "forest": {"scene": "res://forest.tscn"},
    "door": {"scene": "res://door.tscn"}
  }
}
```

Use plain Node3D roots with independent children, authored in their actual world positions. The builder rejects inherited scenes, cross-unit node paths, connections and unsafe resources. See `docs/webgpu-predictive-streaming.md` for explicit dynamic bounds. A portal hint gives the loader time to prepare the target. Gameplay must still respect movement, scene and visual readiness before revealing or entering it.

## Ownership and fallback

WorldStream3D owns one scheduler and a private content store. Use a single host per world. Connect to `started` or `startup_failed` before it enters the tree. At runtime `host.world` accepts additional named sources and area pins. `host.stream_metrics()` returns the current demand and residency counters plus `gate_target`. Use `host.world.blocking_cell(position, movement)` for gameplay collision guards. The host does not move the player or open doors.

Await `host.stop()` before removing the scene to drain pending preparations and finish deferred release. It detaches optional observers before freeing leases. Never cache borrowed roots past `cell_retiring`. The optional **GPU Bridge** field is for an external Node with `attach_world(world)` and `detach_world()`. It is unnecessary for a renderer that discovers mesh surfaces automatically. A consumer can inspect `world.cell_roots(id)` on `cell_activated`. The array is a copy, the nodes are owned by the lease. Retire references synchronously, fence queued work by generation and keep direct rendering available. There is no built-in geometry reduction. Extra gate prediction and forced capacity reclamation are disabled on XR viewports and XR cameras. Existing application stereo and visibility safeguards are still required.

## Large worlds

Three large-world settings on WorldStream3D default to off. When using the scheduler directly, put the corresponding booleans in the world manifest's `settings` object. The host uses its Inspector values.

- **Compact Plans** (`compact_plans`) still evaluates every authored cell in budgeted planning turns. Only current demand, recently requested cells and outstanding leases need the per-frame preparation and retirement loops. A one-plan overlap keeps late preparations visible across a handoff. Transfer priority still considers shared dependencies. On XR cameras and XR viewports, new plans use the complete set. Camera readiness during warmup checks all current bounds.
- **Index Movement** (`index_movement`) builds a 32 m XZ grid across frames after the first completed plan. This is a conservative filter for `blocking_cell` and `entry_ready`, independent of final visibility. Exact 3D distances, live lease state, invalidation and motion away from missing cells still decide access. Oversized entries remain in an ordered spill list. Missing, stale-radius or dense index queries fall back to the full scan. The index never owns scene nodes. Keep the manifest IDs, order and bounds immutable after configuration. Stop and rebuild the host to change the layout.
- **Index Leases** (`index_leases`) requires **Prioritize Required Cells**. For single-view plans larger than the prepared-cell cap, the scheduler indexes the priority order and counts visible, predicted and required rows when publishing each plan. It still chooses new demand from the full sorted plan. When the store fills, scanning only live slots for activation and retirement gives stale cells a chance to leave before the frame budget expires. The store owns every lease. The index owns only IDs and ranks. Current demand still protects eviction and the movement guard always checks readiness. XR, small plans and stores without `lease_ids()` keep the original walk. Disable the switch to roll back.

The index costs memory per scheduled row and work at publication. A camera can see more required cells than the limit permits. This change cannot make that entire view ready or guarantee a hard time bound for publication. Check first movement, view readiness and budget overruns separately when sizing a world.

Compare `scheduled_cells`, `indexed_cells`, `compact` and `budget_overruns` from `stream_metrics()` alongside actual frame intervals and memory. The grid costs memory and build time. On small maps or dense stacks of floors the full scan may be cheaper. All three options preserve content, texture quality and draw distance.

## Publication, gate prediction and diagnostics

When using **Index Leases** with **Prioritize Required Cells**, enable **Incremental Publication** to spread preparation of the next plan across scheduler turns. Measure time to readiness as well as worst frame duration. A positive trace_capacity retains a bounded history of streaming transitions. The default is zero.

Set a WorldStreamGate3D node's pipeline_group to a group from your Web build. Leave it empty to keep ordinary rendering. WorldStream3D emits pipeline_sample and pipeline_demand for custom integrations. The matching Web engine can consume these events through the built-in browser bridge. See [WebGPU export and capture](../REUSABLE-WEBGPU.md) for the recording and calibration steps.

## Optional automatic detail

Set `automatic_detail` on WorldStream3D for static meshes with native LODs. Leave `detail_target_hz` at zero for automatic cadence detection or supply a 24–240 Hz target. Set `settings.index_native_lods` to true and rebake with the editor to limit tracking to known eligible mesh resources. Exclude dynamic or sensitive subtrees with `adaptive_detail_exclude` metadata set to true. See the [standalone API, stereo requirements and limitations](../content_runtime/ADAPTIVE_DETAIL.md).

## Optional paced preparation

Set **Scene Units Per Frame** to 1 before starting WorldStream3D to try paced preparation on independent cells. Zero preserves the original load and activation policy. With pacing enabled the store serializes threaded scene requests. It prepares each instance outside the tree and hands it to the scheduler for attachment on a later turn. Construction, resource starts, activation and retirement share the same per-frame allowance across all cells of this host. A deferred pack handoff also consumes a turn. The time target comes from `settings.frame_budget_ms` in the world manifest.

Call `set_mesh_busy(true)` before starting an external mesh import and clear it on both success and failure. With pacing enabled this holds new scene turns and resource preparation. Existing jobs may finish. Use `cell_ready(id)` to check current residency, invalidation, pause state, mesh contention and two settled scheduler frames. Where the renderer exposes pending compilation, that count must also clear. This check cannot guarantee GPU completion. Keep existing coverage and gameplay gates. Call `await host.stop()` before discarding the host, even if a load or import is pending.

Each cell is indivisible. Subdivide expensive cells at authoring time, especially those with many children or large material sets. Check scripts for side effects in `_init()` and property setters, which now run during preparation. Detached instances can increase memory and paced work can delay visibility. Compare the same camera path, peak memory, worst frame and readiness before shipping.

For optional browser pack ownership see [the export switches and tests](../content_runtime/STREAMING_BUDGET.md). A normal export retains the copy path.

### Optional admission control

For static cells safe to instantiate outside the tree, add `"admission_mode": "combined"`, `"upload_budget_bytes": 2097152` and `"max_wait_frames": 8` to the build plan's `settings`. Use the same target `frame_budget_ms` across trials. Provide measured upload estimates in each area's `upload_bytes_by_root` table, then bake a fresh world and select its manifest on the host and export preset. The example values are test inputs. See [budget modes, estimation and limits](../content_runtime/STREAMING_BUDGET.md#cell-admission) before choosing a device profile.

Any enabled mode uses paced preparation. When **Scene Units Per Frame** is zero, admission control uses one unit. Disable the mode and set the unit count to zero to restore synchronous instantiation. Keep the previous generated manifest for rollback if a new bake changed cell boundaries.

## Optional interior lighting

For rooms with static baked light and moving actors that receive insufficient indirect light, use a room-local Environment copy and explicitly select actors. Keep the helper alive for the visit. Tune the ambient values for the room. This changes ambient lighting for the whole environment and disables GI only for the selected meshes.

```gdscript
var lighting = preload("res://addons/world_stream/interior_light.gd").new()

func enter_room(room: WorldEnvironment, actor: Node3D) -> void:
    if lighting.enter(room, Color(0.91, 0.83, 0.73), 0.55):
        lighting.include_actor(actor)

func leave_room() -> void:
    lighting.release()
```

Include newly spawned actors separately. Call release() before unloading or replacing the room to restore the original environment and actor settings.

## Reproduce

Run `python3 misc/webgpu_scripts/test-world-stream-addon.py /path/to/godot` and `python3 misc/webgpu_scripts/test-stream-world.py /path/to/godot`. The first uses disposable projects, measured bounds and a fidelity check. It exercises the editor menu callback, the gate, external pause, retirement, ID reuse and setting errors. It also uses Linux and Web preset pack exports and reloads each standalone pack in a headless editor after removing the temporary source project. Test the actual browser and GPU separately.
