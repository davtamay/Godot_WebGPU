# Preparing static interiors

These are independent, off-by-default helpers for an existing verified scene delivery chain. They add no network authority. The host still owns navigation intent, cancellation, mount verification, residency, demand requests and presentation.

## One detached instance

Use `detached_standby.gd` in a threaded Godot build only for a reviewed static PackedScene with no scripts, node behavior, shared-resource mutations or tree dependencies during instantiation. Keep all host calls on the main thread. The worker can only instantiate that PackedScene. Never mutate a scene or its resources while the worker is building it.

1. Authorize one target using the current generation and actual navigation intent. Finish verified mounting, threaded dependency requests and PackedScene loading. Release temporary staging references after the PackedScene owns its dependencies.
2. Call `slot.prepare(epoch, packed_scene, reviewed)` at most once per frame. A true result means the worker has joined and its output is available. The host must check the detached root type, required baked lighting and other scene-specific invariants before signaling readiness.
3. On demand, poll any running task with `slot.poll()`. If still running, retry on the following frame. Use `slot.take(epoch, packed_scene)` only after success. It transfers the instance once. On a miss, use the normal demand path. Cancel superseded work with `slot.cancel()` and poll until drained. Call `slot.close()` at shutdown. A canceled task may finish, but its output is discarded. The helper never removes a displayed node.
4. Keep at most one detached instance. A separately retained return PackedScene remains a host policy. Release explicit return leases when they are no longer useful. The slot count is a concurrency bound, not a byte or GPU-memory cap. Avoid speculation on constrained devices when active, retained and prospective resources exceed the application's allowance.

## Graphics proof

`prepared_group.mjs` checks one exact batch or return slot in the closure that owns the render groups. Bind its exported function as a pure query, for example `load.isPrepared = (name, n) => preparedGroup(name, n, batch, resident, valid, bounded, metrics)`. The engine's original `valid` callback must enforce device identity, liveness, cancellation, group digest, byte length and render context. Generate `n` from the verified row table and its matching manifest. Cumulative metrics alone cannot prove a specific group is ready. Run `node test_prepared_group.mjs` for negative checks.

Only offer the existing prepared crossing when both scene and graphics proofs are current, foreground input is authorized, the scene is mounted, and compilation is quiet. Recheck the normal demand promise. Preserve the existing timeout, attachment checks, frame-settle policy, validation and submitted-work fence. Hidden, failed, unprepared or immersive contexts use ordinary transitions. No work should be forced during an XR session.

## Sharing immutable textures

`static_texture_refs.py` is an optional offline pass for a narrow little-endian Godot 4.9 binary PackedScene variant with RSCC Zstandard compression. It uses Python 3.10+ and zstandard. After verifying immutable resources in permanently available packs, call `rewrite(scene_bytes, aliases, ids, reviewed=True)`. Supply a source-to-canonical map of absolute resource paths and the corresponding Godot ResourceUID integers. Require the same imported CompressedTexture2D backing on every supported target. Match dimensions, format, sampling requirements, full mip data and import settings. Do not share mutable textures, incompatible imports or optional dependencies. Keep a non-transformed control export.

The helper updates only reviewed external Texture2D paths and UIDs. It preserves the object payload and all internal offsets by adding one unused string-table entry. Unsupported layouts or identity mismatches raise an exception. The default returns the original bytes. Regenerate the containing PCK checksums, scene-stage dependency list, every affected transport block, manifest and release metadata. Do not alter existing cached bytes under an old key.

Verify cold and warm crossings, visual parity, cancellation, immediate returns and memory on real targets. Compressed texture byte counts and duplicate RID counts cannot prove a device-memory reduction. A fully prepared timing does not bound an immediate request while the transfer or pipeline group is still outstanding.
