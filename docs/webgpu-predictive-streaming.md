# Predictive scene streaming

This optional engine-owned export/runtime layer builds smaller scene units,
predicts preparation deadlines and schedules activation and retirement. A game
declares area layout, independent dynamic containers and workload/state hooks.
Transport, shared pack lifetime, prediction, memory policy and scheduling live
in this repository. Native renderer binaries and fidelity settings are unchanged.

## Build and verify

Run `build-stream-world.py PROJECT PLAN NEW_PROJECT_RELATIVE_OUTPUT --editor EDITOR`.
The matching editor measures bounds from meshes, collision shapes, light ranges
and particle bounds; moving containers use their declared movement envelopes.
This tool requires a new output directory and preserves original source scenes.
It externalizes shared embedded resources once, splits independent subtrees into
units capped by `max_unit_nodes`, and writes `world.json`, `content.json` and a
provenance receipt. Scene properties and resources are retained at full fidelity.
The cap applies to nodes per atomic unit, not to a guaranteed execution time.

Run the matching editor headlessly with
`--script misc/webgpu_scripts/content_runtime/check_stream_fidelity.gd -- res://OUTPUT/world.json PLAN`.
It compares the reconstructed hierarchy, stored node/resource properties and
shared resource identity against the original scenes. Run native gameplay and
the normal record/prepare/verify workflow before partitioning its final export
with the generated `content.json`. Partitioning still conserves every native
export resource byte, including prepared pipeline data and all texture payloads.
Pass that same profile to `prepare-startup.py --content-profile`: it includes the
runtime manifest and excludes redundant original authoring scenes in the staged
export only. Original project sources/settings remain intact. The partitioner
rejects accidentally shipped authoring-only scenes and reports per-pack decoded,
Brotli and texture byte counts so packaging decisions can be measured.

The conservative builder supports plain Node3D area roots, independent subtrees,
and explicitly declared resource-free Node3D split containers. Inherited scenes,
connections, local-to-scene resources, cross-unit node paths and oversized atomic
subtrees require an explicit authoring boundary and are rejected. Scripts must
keep references inside their unit or use application-owned state hooks. This
is not an automatic dependency/behavior inference tool for arbitrary projects.

## Runtime contract

Vendor `stream_content.gd` as the `StreamContent` autoload and `stream_world.gd`
as an owned child of the workload. Call `configure(world_manifest, area_parent)`
and update `source(id, position, velocity)` for each player or actor whose nearby
content must remain resident. Set `activating` when the workload can start;
preparation can proceed beforehand. An optional `visibility_camera` demands
preparation and activation of units intersecting its frustum even beyond the
proximity range, and prevents their retirement. Camera demand takes priority over
speculation in the travel direction; nearby gameplay demand remains first.
Use additional actor sources
for gameplay occupancy, and explicit pins only for workloads that require them.

Menus may opt into `prepare_view(variant_key)` after configuring their camera and
sources. The engine activates the current visible/nearby units while gameplay is
still stopped. `view_status()` reports resident/required counts and becomes ready
only when those units are active and graphics compilation has settled across
frames. It checks the current camera, so camera motion can revoke readiness.
The application decides when to start its clock/input and how to display progress.
It must also supply the intended opening camera before accepting readiness.
For interactive play, prefer `entry_ready()`: this checks the occupied gameplay
volumes using `required_distance`, while distant visible content continues to
stream. A wide open camera can classify an entire map as visible; gating input
on strict view readiness then merely moves network waits into the menu. Track
both entry latency and missing visible units rather than counting zero in-play
blocking as a speedup. Entry readiness is a residency check, not a renderer-wide
shader completion fence; the normal engine startup graphics gate still applies.
Changing the key incrementally retires previously filtered instances and rebuilds
them with the current `accept_node`; verified downloads and prepared resources
remain reusable. Same-key requests do not invalidate content. Do not use this
selection mechanism to discard live gameplay state without application hooks.

Camera prediction samples angular motion and prepares/activates a bounded future
view plus a small side margin. Defaults are `camera_lookahead_seconds=0.5` and
`camera_margin_degrees=10`; both can be disabled with zero. Projection and draw
distance are unchanged. Current visible/nearby content has priority; speculative
camera content is subject to memory budgets and does not gate opening readiness.
During menu warmup it prepares resources only; speculative activation starts when
the application enables `activating`, leaving the opening-view graphics gate clear.
`visible_missing`, `predicted_cells` and `ENGINE_STREAM_VIEW` events expose the
result. Sudden turns, occlusion and network capacity still limit prediction.

The game owns collision policy and persistent gameplay state. `blocking_cell`
reports missing content in the required volume and permits movement away;
`cell_activated` and `cell_retiring` let the game restore and drop its references.
`accept_node` applies declared workload variants at activation. Never retain a
node or resource beyond its lease. `release_all` drains preparation before cleanup.

Preparation acquires reference-counted scene/shared-asset packs, uses a background
ResourceLoader request, and retains a PackedScene separately from activation.
Sub-thread fan-out is disabled for these already-small units: two outer loads
provide overlap, without recursively scheduling every resource dependency.
Activation preserves the original parent hierarchy and clears editor ownership.
Retirement queues one small unit, waits for deletion frames and drops each shared
pack only after its last consumer. Verified browser objects remain cached.

## Scheduling and limits

The scheduler combines distance, heading, speed, measured transfer throughput,
remaining verified bytes, bounded preparation estimates and a safety margin.
Queued network work can be reprioritized on direction changes; active transfers
finish and remain reusable. Two transfers and two preparation tasks are permitted.
Shared demand joins existing work.
At configuration, the world planner pauses speculative network admission until
it has published the first complete dependency-priority set. Verified cache
reads continue during planning; a two-second fallback releases the pause if
initialization stops. This prevents the initial prefetch list from occupying
both slots with large distant assets before nearby demand is known. Active
downloads still finish normally and retain their verified bytes.
Disk verification has its own two-reader queue so an available bundle can enter
the engine while both download slots are occupied. Misses join the prioritized
network queue; cache checks and transfers retain the same per-bundle deduplication.

Partitioned PWA startup also coalesces worker-script requests into one complete
buffered response. Emscripten can create workers before installing their error
handlers; an interrupted script could otherwise silently strand initialization.
Scripts retry up to four times with a 30-second no-progress timeout per attempt;
only complete responses enter the cache. Exhaustion reaches the export's startup
error UI, allowing a reload. Large WASM/PCK transfers retain streaming behavior.

Resource preparation is admitted only after the unit's dependencies have been
verified by the content store. Transfer-only demand does not occupy either of
the two resource-preparation slots or allocate a temporary MEMFS pack. Available
units may proceed while a higher-priority unit awaits a large texture. A later
cache miss or eviction remains recoverable by the normal verified request path.
Shader compilation defers activation only: planning and other resource preparation
continue within the frame-work budget.

CPU planning is incremental, and activation
and retirement are limited to one unit of each per frame within a soft time budget.
The existing prepared pipeline workflow still prepares recorded shader pipelines
ahead of use; resources/scene work is overlapped during lookahead.
When the WebGPU compilation signal is available, activation waits for it to
settle across frames before adding another unit. This prevents later particle
activation from overlapping synchronous compilation with earlier background
pipeline work; `graphics_wait_frames` records the delay. Transport and resource
preparation remain independent of this activation gate.

Retention distance and time prevent rapid release/reload at a boundary. Observed
texture/buffer and temporary-pack budgets suppress speculative preparation and
retire distant units first. Learned allocation estimates reserve capacity for
in-flight preparation; retirement cooldown prevents memory-pressure thrashing.
Required or visible content remains pinned even if a configured budget cannot be
met. `budget_pressure` reports that condition rather than reducing visual quality.

An individual texture creation, scene unit or destructor cannot be preempted by
GDScript. This is a measured soft scheduling budget, not a hard GPU upload or
frame-time guarantee. Counters expose the maximum scheduling work and overruns;
frame-time and GPU-memory measurements remain required on the target device.
Cold content on an insufficient/disconnected connection can still require a wait.
Browser cache eviction can also require a future download. No universal seamless
streaming or arbitrary-project fidelity claim is made.

## Regression coverage

`test-stream-builder.py` checks boundaries, unchanged source and shared resource
ownership; `test-partition-content.py` covers asset-only and multi-scene packs;
`test-content-store.cjs` checks priority, concurrency, integrity and demand joins.
`test-stream-world.py EDITOR` exercises prediction, reversal, retention, pressure,
activation separation, shutdown and real shared dependency leases. These run in
local gates and CI. Workloads additionally verify reconstruction, all quality
profiles, repeated resource return, offline/reconnect, cold/cached bandwidth and
forward/backtracking frame behavior. Desktop results do not establish S25 timing.
