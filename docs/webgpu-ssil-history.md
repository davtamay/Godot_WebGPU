# SSIL history on WebGPU

[Engine change](../servers/rendering/renderer_rd/effects/ss_effects.cpp#L424) · [Compute shader](../servers/rendering/renderer_rd/shaders/effects/copy.glsl#L76) · [Saved measurements](../misc/webgpu_scripts/checkpoints/ssil-history/results.json)

Engine commit `cc46e02412` adds `rendering/environment/ssil/fuse_history_copy`, disabled by default. Enable it before exporting to bake the extra shader variant. The desktop comparison measured a **3.755 µs median paired saving** for the complete SSIL history and glow pass in both orders. This is about 8% of that pass, or 0.0038 ms per frame. The [previous checkpoint](webgpu-forward-plus-dirty-light-rows.md) explains why these operations were selected.

## What changed

Each 16 × 8 workgroup copies 128 adjacent RGBA16F pixels, replacing non-finite channels using the original rules. Threads share 2 KiB of sanitized color values. After a workgroup barrier, 32 threads reduce that tile to 8 × 4 pixels using the original four-tap addition order. The source already has the precision of the saved history. Each output level has a separate storage view. No invocation needs a neighboring workgroup's results.

At odd dimensions, partial tiles still write the last row and column of the full-resolution image. Only complete 2 × 2 blocks produce a mip texel. The other four history levels and all four glow levels keep their existing shaders. The path requires WebGPU, a matching full-size RGBA16F source, both dimensions at least two and multiple history levels. Disabled, ineligible and missing-pipeline cases use the original operations.

At 1614 × 650 the change replaces two dispatches with one and removes 8,392,800 bytes of logical reads from the full-resolution history. Actual DRAM traffic depends on caching. The combined pass drops from ten to nine dispatches.

## GPU comparison

Windows workstation, NVIDIA GeForce RTX 5080, Chrome 159, Stormbreak Forward+ High Showcase, native scale, 1614 × 650 and 4× MSAA. The two arms share a release WebAssembly binary and JavaScript loader. All 2,979 content entries matched. The only pack differences after removing a stale baked variant were the project setting and the copy shader cache. The stock copy shader payload was byte-identical to the earlier unmodified export. The build identifies parent `6fab2ba03e` because it was compiled before commit. The archived source diff matched the committed change byte for byte.

GPU timings below are microseconds per pass. The replay executes the exported WGSL with the observed uniforms, resource bindings, texture formats and dispatch dimensions. The four timed inputs are frozen stock HDR frames from the forest, two lab positions and extraction. The second session reverses scene and starting engine order. Each session and scope includes 96 measured blocks across the four frames. Each block alternates stock/fused/fused/stock or its reverse, with 96 passes per timestamp interval. Warmup, readback, browser presentation and CPU work are outside the GPU intervals. A positive paired difference favors fusion.

| Scope | Stock, forward / reverse | Fused, forward / reverse | Median paired saving, forward / reverse |
| --- | ---: | ---: | ---: |
| First two operations | 11.264 / 11.264 | 6.827 / 6.827 | 4.437 / 4.437 |
| All six SSIL levels | 16.384 / 16.384 | 11.605 / 11.605 | 4.779 / 4.779 |
| SSIL history plus glow | 46.080 / 47.104 | 42.325 / 43.008 | 3.755 / 3.755 |
| Stock versus itself | 46.763 / 47.787 | 46.763 / 47.787 | 0 / 0 |

All 192 full-pass blocks favored the tiled path. These are repeated observations on four inputs. Each reported difference is paired before the median, so subtracting column medians can yield a different number. The scopes overlap and their savings cannot be added.

The first engine prototype assigned a 2 × 2 block to each thread. Its full pass cost 3.755 µs more than stock in both sessions. A six-layout screen selected the shared 16 × 8 tile. All results in the table use the new compiled export. The archive includes the rejected prototype and its measurements under `direct/`.

## Image and route checks

Both exports finished the diagnostic route. Stock recorded ten dispatches on 3,503 observed passes. Fusion recorded nine on 3,496. For each of the eight captured inputs, both paths replayed the same HDR image, and the results were also compared with the live engine's saved outputs. All six SSIL and four glow levels matched byte for byte on every input. The test poisoned the two destinations differently to expose missing writes. Deliberately skipping the fused write failed comparison as expected.

Eight more inputs checked the history chain at odd widths, odd heights, a tile boundary, two-pixel-wide or two-pixel-high textures, and varying HDR values. The 128 × 128 RGBA case covers every 16-bit pattern, including infinities, NaNs and subnormals. These tests check the data consumed by subsequent frames. They do not establish identical execution on other GPUs.

## Ordinary gameplay

Four additional runs used the original 64-second route without GPU hooks, readback flags or GPU timing. Order was stock, fused, fused, stock. All four saved six crew at extraction, completed with no content wait and reported no browser errors. Per-visit route intervals weight each phase by frames after warmup. The table gives both visits equal weight within each arm. All values are milliseconds per frame. A positive saving favors the fused path.

| Area | Stock | Fused | Saving, stock first | Saving, fused first |
| --- | ---: | ---: | ---: | ---: |
| Route | 18.015 | 18.026 | +0.010 | -0.033 |
| Forest | 18.028 | 18.007 | +0.034 | +0.010 |
| Laboratory | 18.011 | 18.038 | +0.006 | -0.061 |
| Extraction | 18.004 | 18.031 | -0.012 | -0.042 |

The route result changed direction with order. There is no repeatable gameplay speedup in these four desktop runs. Keep the setting opt-in. The pass improvement is small relative to the roughly 18 ms frame interval and does not explain the earlier phone slowdown.

## Reproduction

From the engine root run `python misc/webgpu_scripts/checkpoints/ssil-history/verify.py` to verify the [evidence archive](../misc/webgpu_scripts/checkpoints/ssil-history/evidence.zip) and recompute the measurements. This only needs Python 3. The verifier uses the saved timestamp observations and recorded image checks.

For a fresh GPU correctness check, extract the archive to a temporary directory and run `node replay.mjs synthetic` there. It reuses the captured engine shaders, requires Chrome with WebGPU timestamps, and loads Playwright relative to the workstation testbed. Set `PLAYWRIGHT_PACKAGE` to the absolute path of a package.json with Playwright installed for another workstation. The synthetic mode needs no game assets.

The [workstation folder](C:/Users/davta/work/perlight-20261214/cross-engine/ssil-history/CHECKPOINT.md) retains the raw HDR files, full exports, build logs and live test harness. No S25 measurements were taken for this change.
