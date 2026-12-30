# Bounded add and remove work for WebGPU scenes

These optional helpers leave the render configuration, camera and content policy with the game. Copy the selected files into the export or project and include them in its digest manifest. Existing exports are unaffected.

## Spatial demand

Load `stream_reach.js` as a classic script. Call `godotStreamReach(tree, position, predicted, reach, retention)` with world-space triples, a finite radius and a larger retention radius. The function takes a previously validated additive hierarchy with center `c`, half extents `r` and either `children` or leaf `slots` with identifiers at index 1. It returns sets of current-or-predicted demand and currently retained identifiers. Apply your existing request and visibility priorities. This helper is for radial residency. Invalid camera inputs select all validated leaves conservatively.

## Scene work

Include `stream_slice.gd` in your project. Make one instance per main-thread queue and call `begin(max_units, target_usec)` once per frame. Require `take()` before attaching or releasing each node. Save the cursor and yield when it returns false. Share the same budget between construction and retirement. Keep in-progress geometry hidden, validate all dependencies, then acknowledge and apply the visual transition. Hide retiring groups immediately. Drain their nodes incrementally and clean up detached sources on world exit.

Choose budgets from real walking data. The timer is cooperative and a single operation can exceed its target. It does not divide an opaque resource load, scene instantiation or shader compilation. A low cap can make near detail arrive late. Track first visibility and completed cells along with slow frames.

## Cell admission

The WorldStream3D build plan can opt into cooperative admission. Use a new output directory. The example below assumes a scene with two independent root children. Substitute measured costs for each authored subtree.

```json
{
  "application": "trial",
  "settings": {
    "admission_mode": "combined",
    "upload_budget_bytes": 2097152,
    "frame_budget_ms": 2,
    "max_wait_frames": 8
  },
  "areas": {
    "area": {
      "scene": "res://area.tscn",
      "upload_bytes_by_root": {"West": 1048576, "East": 1572864}
    }
  }
}
```

The builder accepts exact subtree paths relative to the area root, including a container prefix when configured. Each estimate covers the root and its descendants. Derive it from a representative upload trace for the target device. Account for first use of shared dependencies. A compressed bundle size is a poor proxy for a decoded allocation. The builder only splits between independent subtrees, preserving existing node, band, container and dependency rules. It writes the sum as `cells[id].upload_bytes`. With an export byte limit, an unknown or oversized root gets its own cell. Check `provenance.json` under `admission` for both lists. Manually authored manifests can set `upload_bytes` directly.

| Mode | New checks before a scene operation |
| --- | --- |
| `off` or omitted | Existing host settings and scheduling |
| `time` | Forecast the next synchronous operation from observed durations |
| `bytes` | Charge the estimated upload at the threaded scene request |
| `combined` | Apply both checks |

All enabled modes share the existing unit, elapsed time, mesh, graphics and residency guards. The byte modes require a positive integer allowance of up to 4 GiB. Give the same allowance to the time trial to keep export layout identical. A missing cost spends one allowance. An oversized request may begin on a fresh turn and carries debt into later frames. Debt is capped at the starvation window. There is no accumulated idle credit. Forecasts use a moving average of the most recent synchronous mount, request, standby and activation costs by stage. Threaded resource completion, driver transfers and individual node callbacks retain their own timing.

Within each demand class, the planner favors the least time left after estimated transfer and preparation. Visibility, approach and gate ETA determine the preparation deadline. Earlier use or a job waiting `max_wait_frames` (1–600, default 8) may borrow the first turn of a frame. Age promotes pending jobs within their class on the next plan. Required work keeps precedence. A stalled transfer, memory pressure, blocked importer or sustained required demand can still delay background work. The mechanism cannot promise a maximum frame time.

Reversing course withdraws demand on the next committed plan. An unfinished consumer drops its claims and releases held dependencies at safe boundaries. Shared downloads may populate the disk cache and an active loader must return its token before release. Already visible cells keep their existing retention and retirement policy.

Compare `host.stream_metrics().admission` across matched trials. `estimated_bytes` and `peak_estimated_bytes` count scheduled costs, separate from actual GPU uploads. Also compare `byte_holds`, `time_holds`, `aged`, `early`, `cancellations`, `unknown_costs`, `max_queue_frames` and `deadline_misses`. A miss logs `ENGINE_STREAM_MISS` once per outstanding preparation with the ID and monotonic microsecond timestamps. Already required cells can miss immediately on cold entry. A prepared cell may still need activation, shader completion or presentation. Keep measuring visible arrival, movement readiness, worst frame and peak memory.

Run `python -B test-stream-builder.py`, `python -B test-stream-admission.py EDITOR` and `python -B test-world-stream-addon.py EDITOR --admission` from the engine tools directory. The last check reopens exported Linux and Web preset packs headlessly. Device performance and browser presentation require separate real-device trials.

## WorldStream3D export

Install the add-on from this release with `install-world-stream.py`. See [paced preparation](../world_stream_addon/README.md#optional-paced-preparation) for cell scheduling. Run `partition-content.py WORKFLOW PROFILE OUTPUT --verified-mount` on a verified native preparation, then open the resulting game with `?own_pack=1`. The export embeds the mount helper with the content store and pins that script digest in its release. Omit the switch or the query to use the ordinary copy path. Recording and XR-required shells retain the ordinary path.

Each consumer requests a token in its current store generation. After a verified disk hit or network transfer, the store keeps the buffer private until the consumer requests a synchronous mount. A joined transfer uses a copy. Device loss, active XR or an unavailable ownership API also use the copy path when the verified bytes remain available. A lost buffer fails the request. Stopping revokes pending leases. Shared downloads may finish and populate the disk cache. Compare `host.stream_metrics().residency.owned_mounts` and `copied_mounts` for successful pack installations. This feature only addresses the final file transfer. Digest verification, resource decoding, scene instantiation and renderer work still cost time.

From the engine tools directory run `python -B test-partition-content.py`, `node --test test-stream-store-mount.mjs test-stream-mount.mjs test-content-store.cjs` and `python -B test-stream-slice.py PATH_TO_GODOT_EDITOR`. The tests exercise the shell, transport and headless scene lifecycle separately. Verify device behavior on the final Web export as well.

## Verified pack handoff

Load [mount.js](../verified_pack/mount.js) with the [verified transfer contract](../verified_pack/README.md). Only call `GodotVerifiedMount.seal(bytes, manifest, generation)` **after** the producer verifies lengths and the complete SHA-256. The helper tracks that decision by byte-array identity and does no hashing. Keep the verified array private and immutable. Do not seal data supplied by an unverified callback.

A permanent mount consumer must check its current generation, remove the cached lease, then synchronously call `GodotVerifiedMount.claim(engine, path, ticket, manifest, generation)`. Pass a new temporary path and the original manifest object containing `size` and `sha`. On success mount that file before yielding. If the mount fails, delete the unmounted file and recover from a new verified request. On rejection restore `ticket.bytes` to the copy path. Never assume the old buffer is still attached. Avoid concurrent resource-loader startup while initial mesh packs are still being imported. Re-test a fast local connection as well as a slow one.

Run `node --test misc/webgpu_scripts/test-stream-mount.mjs` from the engine root. Also test the exported game with the intended browser, renderer, threaded loader and tracking flags.

## Sharing frame time across placement work

The installer includes `host_work_budget.gd` for a custom main-thread placement host. It is opt-in. The host owns node lifetimes and verifies assets. Instantiate one budget per host. Call `begin(max_nodes, target_usec)` once before updating visibility, growth and retirement, then `finish()` once after them. Repeated `request_update(key)` calls coalesce without resetting age. Walk `queue()` in stable order. Recompute target weights from the current view. Resolve unchanged targets through `unchanged(key)`.

Prioritize visibility crossings on their original scheduled turn using `take_group(key, members, true)`. Apply all members of a group together if accepted. Revisit ordinary refinements in a second pass with `take_group(key, members)`. Stop on rejection. A nonzero `blend_limit` is a soft cap. Crossings and refinements waiting three frames can borrow extra writes. The first group may be oversized. No admission starts after the deadline.

Use `can_poll()` for acknowledgments and `take(false)` or `take(true)` before each insertion or retirement. If a task cannot fit, keep its cursor for the next frame. Call `cancel(key)` before recycling a key and `reset()` on scene teardown. Inspect `metrics()` for lag, borrowing, queue size and overruns. This helper only controls admission. A whole operation can overrun. Compare visible membership, fade weights, late arrivals, CPU time and frame gaps on each real target before enabling it.
