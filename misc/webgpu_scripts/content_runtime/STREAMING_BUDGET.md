# Bounded add and remove work for WebGPU scenes

These optional helpers leave the render configuration, camera and content policy with the game. Copy the selected files into the export or project and include them in its digest manifest. Existing exports are unaffected.

## Spatial demand

Load `stream_reach.js` as a classic script. Call `godotStreamReach(tree, position, predicted, reach, retention)` with world-space triples, a finite radius and a larger retention radius. The function takes a previously validated additive hierarchy with center `c`, half extents `r` and either `children` or leaf `slots` with identifiers at index 1. It returns sets of current-or-predicted demand and currently retained identifiers. Apply your existing request and visibility priorities. This helper is for radial residency. Invalid camera inputs select all validated leaves conservatively.

## Scene work

Include `stream_slice.gd` in your project. Make one instance per main-thread queue and call `begin(max_units, target_usec)` once per frame. Require `take()` before attaching or releasing each node. Save the cursor and yield when it returns false. Share the same budget between construction and retirement. Keep in-progress geometry hidden, validate all dependencies, then acknowledge and apply the visual transition. Hide retiring groups immediately. Drain their nodes incrementally and clean up detached sources on world exit.

Choose budgets from real walking data. The timer is cooperative and a single operation can exceed its target. It does not divide an opaque resource load, scene instantiation or shader compilation. A low cap can make near detail arrive late. Track first visibility and completed cells along with slow frames.

## WorldStream3D export

Install the add-on from this release with `install-world-stream.py`. See [paced preparation](../world_stream_addon/README.md#optional-paced-preparation) for cell scheduling. Run `partition-content.py WORKFLOW PROFILE OUTPUT --verified-mount` on a verified native preparation, then open the resulting game with `?own_pack=1`. The export embeds the mount helper with the content store and pins that script digest in its release. Omit the switch or the query to use the ordinary copy path. Recording and XR-required shells retain the ordinary path.

Each consumer requests a token in its current store generation. After a verified disk hit or network transfer, the store keeps the buffer private until the consumer requests a synchronous mount. A joined transfer uses a copy. Device loss, active XR or an unavailable ownership API also use the copy path when the verified bytes remain available. A lost buffer fails the request. Stopping revokes pending leases. Shared downloads may finish and populate the disk cache. Compare `host.stream_metrics().residency.owned_mounts` and `copied_mounts` for successful pack installations. This feature only addresses the final file transfer. Digest verification, resource decoding, scene instantiation and renderer work still cost time.

From the engine tools directory run `python -B test-partition-content.py`, `node --test test-stream-store-mount.mjs test-stream-mount.mjs test-content-store.cjs` and `python -B test-stream-slice.py PATH_TO_GODOT_EDITOR`. The tests exercise the shell, transport and headless scene lifecycle separately. Verify device behavior on the final Web export as well.

## Verified pack handoff

Load [mount.js](../verified_pack/mount.js) with the [verified transfer contract](../verified_pack/README.md). Only call `GodotVerifiedMount.seal(bytes, manifest, generation)` **after** the producer verifies lengths and the complete SHA-256. The helper tracks that decision by byte-array identity and does no hashing. Keep the verified array private and immutable. Do not seal data supplied by an unverified callback.

A permanent mount consumer must check its current generation, remove the cached lease, then synchronously call `GodotVerifiedMount.claim(engine, path, ticket, manifest, generation)`. Pass a new temporary path and the original manifest object containing `size` and `sha`. On success mount that file before yielding. If the mount fails, delete the unmounted file and recover from a new verified request. On rejection restore `ticket.bytes` to the copy path. Never assume the old buffer is still attached. Avoid concurrent resource-loader startup while initial mesh packs are still being imported. Re-test a fast local connection as well as a slow one.

Run `node --test misc/webgpu_scripts/test-stream-mount.mjs` from the engine root. Also test the exported game with the intended browser, renderer, threaded loader and tracking flags.
