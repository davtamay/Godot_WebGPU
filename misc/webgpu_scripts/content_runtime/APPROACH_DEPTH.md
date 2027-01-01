# Optional approach pipelines

Capture explicit depth-only WebGPU descriptors from a representative walk using the exact export that will consume them. Replace each opaque layout with an array of bind group entry arrays, and each opaque shader module with its original WGSL. Keep the native entry points, buffer layouts, constants, depth state and multisampling. Pass these descriptors to `approach_depth.depth_table` and set the destination render group's optional `approach` field to the result before encoding and hashing the group. Regenerate the manifest byte count and digest. No second URL or device-specific world is required.

The exporter interns layouts and modules and deduplicates descriptors. Limit a table to 24 pipelines, 32 modules, 16 layouts and 1 MiB. Keep the whole group within the render group size limit. Include only passes that will actually be needed before or near the transition. The optional work runs before destination preparation, so a large table can delay an immediate transition.

The web loader uses the existing verified render group, lifetime, device and shared queue. An eligible visible hint may prepare up to two depth pipelines concurrently. On a pressured screen the ordinary speculative queue drains to three slots. Direct requests bypass optional work. Only completed, validated exact matches can be reused. A canceled hint or invalid descriptor leaves the renderer's regular path available. The optional table does not count toward destination completeness. Inspect `__godotRenderGroupStats.approachPrepared` and `approachHits` separately.

# Repeat launch

A successful, stamped launch can record a bounded shared heap size. Verified worker launches on capable visible devices can reserve up to 1,792 total WebAssembly pages (112 MiB) before instantiation. The hint can be disabled with `no_launch_reserve`. The memory must be shared and unambiguous. A failed reservation retains normal growth. No heap contents are persisted.

Only exports with the parallel ETC decoder should set `__godotImageOrder.repeatEtcRows` to true. Verified desktop repeats with default pack arguments may then use idle workers. Explicit user arguments, a different stamp, worker failure and immersive sessions keep their original arguments.

Run `python -B content_runtime/test_approach_depth.py` and `node --test test-prepared-groups.mjs test-launch-worker.mjs` from `misc/webgpu_scripts`.
