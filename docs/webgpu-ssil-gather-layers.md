# Forward+ WebGPU SSIL gather batching

**Follow-up.** The [separate depth correction and validation](webgpu-depth-mip-validation.md) landed on the experimental branch after this checkpoint. The original measurements below describe the earlier builds.

**Keep the option off by default.** The engine's exported shader saved 7.68–8.19 µs per four-layer gather on one workstation. The change is too small to establish a gameplay speedup. One of two enabled runs had an 84.055 ms frame in the forest. Its cause remains unknown.

## Implementation

Commit `8f5aae8dba` implements the [four-layer prototype](webgpu-compute-ranges.md) in the renderer. The restart setting `rendering/environment/screen_space_effects/batch_ssil_gather_layers` must be enabled before shader baking and export. Turning it off and re-exporting restores the original path. No game changes are needed.

- Forward+ WebGPU at Low, Medium and High now has an optional single dispatch with Z = 4 per view. The shader uses the Z index for the depth slice, pixel offset, sampling rotation and both storage outputs. The existing four-slice views start at four times the eye index. The final barrier remains.
- Very Low writes only slices 0 and 3. Ultra still runs the base and adaptive passes. The original shader stays available. The specialized slice and array pipelines use separate caches because Very Low and Low share a quality index.
- The Vulkan editor bakes the extra variant when requested. Runtime selection is limited to WebGPU. The blur batching and gather specialization switches remain independent. Sample counts, resolution, formats, history, filtering and the content budget are unchanged.

## Real exports on the workstation

The Windows editor and threaded release WebAssembly template built successfully. Two fresh Web exports from the same staged Stormbreak source used identical JS and WASM. The off arm used the ordinary shader, whose WGSL matched the archived baseline. The on arm used the new shader captured from a running export. The two packs shared 2,979 identical non-cache content entries. Only `project.binary` and one SSIL cache file differed. Uncompressed pack sizes were 24,493,364 and 24,519,076 bytes (+25,712). Both exports identify the build parent `2a47991b5d` because they were built before the source commit. The recorded patch matches the engine commit.

### Isolated GPU timing

Headless Chrome WebGPU on NVIDIA Blackwell replayed the [eight previously captured inputs](../misc/webgpu_scripts/checkpoints/gather-quality/). Each result compares the two **actual exported** WGSL modules. The fused-history captures are additional inputs only. Neither arm enables history fusion. Every 404 × 163 color and edge image matched byte for byte across four slices, for 64 distinct comparisons. Deliberately omitting the fourth write changed that slice in every case.

| Run | Stock median µs | Second median µs | Median paired saving µs | Faster / tied / slower |
| --- | ---: | ---: | ---: | ---: |
| Forward | 52.224 | 44.800 | 8.192 | 192 / 0 / 0 |
| Reverse | 51.712 | 44.544 | 7.680 | 192 / 0 / 0 |
| Stock vs stock | 51.712 | 51.712 | 0.000 | 49 / 80 / 63 |

Each input had five warmups and 24 alternating ABBA/BAAB blocks. Each reading amortized quantized timestamps over 64 repeats. Reverse flipped the first arm and input order. The paired savings are medians of within-block differences. Repeats share warm inputs. The 14–15% saving applies only to the gather. The earlier in-pass measurements were for the prototype.

### Quality switches and WebXR

The exported fixture stepped through Very Low, Low, Very Low, Medium, High, Ultra, High, Low, Medium. Every tier ran 14 frames each with half size enabled and disabled. Recorded bindings verified workgroup counts, texture types, mip levels, per-slice fallback, specialization constants and blur dispatch depth. Flat tests ran at 385 × 243 with batching alone, with specialization and batched blur, and with the latter two alone.

The WebXR session used IWER and the testbed XRGPUBinding shim at 513 × 337 per eye. The two simulated views rendered sequentially through four-layer work textures. Both exports produced XR subimages and twice the flat gather count. The simulator does not establish native headset support, visual comfort, compositor timing or physical XR performance.

### A separate depth reduction race

The final SSIL image was read after interleaving, on frames 1 and 14 of every setting. The compared exports have identical quality specialization and batched blur settings. These checks use the actual 16-bit float SSIL output, before later scene composition.

| Export check | Original downsampler | Corrected downsampler |
| --- | ---: | ---: |
| Flat, separate vs batched gather | 36/36 matched | 36/36 matched |
| Simulated stereo, separate vs batched gather | 58/72 | 72/72 |
| Stereo, separate vs itself | 57/72 | 72/72 |
| Stereo, batched vs itself | 57/72 | 72/72 |
| First-eye depth arrays, both gathers, High and Ultra | 24/36 | 36/36 |

The differences also arose with the old gather against itself. They were concentrated at full-size High and Ultra and could carry over into the following frame through history. Reading the depth pyramid showed **only the coarsest two reductions varied**. A half-size run begins at level 1, so its third reduction lands at level 4. Finer levels matched across the independent builds.

The bug is in `ss_effects_downsample.glsl`. The third reduction tested the Y offset modulo 8 against itself. With 8 × 8 workgroups, four invocations per layer could write the same texel. Some computed shared-memory row indices beyond 7. For the optional fourth reduction, a local test also allowed several workgroups to write the same output. The separate patch tests the Y lane, keeps one writer per layer for the third reduction, and uses the upper-left workgroup's computed average once per 2 × 2 group of mip 3 texels for the fourth. This preserves the shader's single-sample shortcut. A full four-sample reduction would require different synchronization.

To isolate the effect of the rebuild, a separate diagnostic loaded the original exports and replaced only the three changed depth compute modules with those from the corrected build. The untouched control differed from the corrected reference on 15/72 stereo images. Both shader swaps matched all 72 reference images. The original gather modules and other pipelines were left in place. The race explains the unstable SSIL images under these conditions. It does not establish a frame-time cause.

**The depth correction is a separate candidate.** It changes a shared shader across backends and deliberately changes values where competing writes had no stable result. The checkpoint archive includes `depth-mip-writers.patch` against `8f5aae8dba`. The checked-out engine and rebuilt binaries retain the existing depth shader. Before adoption, test the corrected depth pyramid against an independent reduction reference, including border tiles, SSAO-only scenes, mixed resolution and native renderer coverage. The performance numbers here refer to the gather experiment with the original depth shader.

### Per-eye isolation

A synthetic check bound two four-layer ranges of a shared eight-layer texture at offsets 0 and 4. With different eye inputs it compared both output formats to the slice path and checked the untouched eye's sentinel bytes. All 72 cases passed across three odd sizes (385 × 243, 513 × 337, 129 × 65), two eyes, both size modes, three eligible qualities and both specialization modes. Eye colors differed in all pairs. Low uses constant edge weights.

## Gameplay and the long frame

Two full stock and two enabled automatic routes ran in stock, enabled, enabled, stock order on desktop Chrome at 1614 × 650 with the mobile user agent, High Showcase, scale 1, 4× MSAA and standard effects. No added GPU timing or readback hooks ran during these routes. Every run finished in about 64 seconds of route time with all six rescued, zero reported content wait and no captured errors. These are frame-weighted engine main-loop intervals excluding startup and warmup.

| Phase | Stock mean ms | Enabled mean ms | Stock max ms | Enabled max ms |
| --- | ---: | ---: | ---: | ---: |
| Forest | 18.494 | 18.441 | 31.391 | 84.055 |
| Laboratory | 18.474 | 18.432 | 24.440 | 29.205 |
| Extraction | 18.348 | 18.362 | 22.775 | 22.414 |
| All gameplay | 18.448 | 18.417 | 31.391 | 84.055 |

The 6,371 stock frames had no intervals over 33 ms. The 6,377 enabled frames had one. The other enabled forest run peaked at 22.875 ms. Eight additional runs stopped at laboratory entry, four per arm in balanced order. An independent browser animation callback observed 4,170 stock gaps (maximum 20.175 ms) and 4,181 enabled gaps (maximum 23.005 ms) within the forest. No long task or long animation frame was recorded with a start time inside that interval. These callback gaps are a separate signal from engine frame intervals and GPU presentation. The isolated 84 ms event remains unexplained.

There is no handset result, PlayCanvas comparison or evidence that this change fixes a sprint hitch. Keep the switch experimental. For the independent pacing question, a useful next step is a workstation trace that retains the last few seconds of CPU, submission and browser presentation events when a long main-loop interval actually occurs. Avoid repeating short isolated gather measurements to explain a rare hitch.

## Audit

Run `python -B misc/webgpu_scripts/checkpoints/ssil-gather-layers/verify.py` from the engine root. The [verifier](../misc/webgpu_scripts/checkpoints/ssil-gather-layers/verify.py) checks the sealed [archive](../misc/webgpu_scripts/checkpoints/ssil-gather-layers/evidence.zip), input digests, binding schedules, comparison coverage, negative controls, timing order, route outcomes and [summary](../misc/webgpu_scripts/checkpoints/ssil-gather-layers/results.json). It also rejects deliberately damaged receipts. It audits recorded comparisons offline. Re-running the GPU tests requires the source exports, Chrome, Playwright, earlier input dumps and the testbed XR dependencies. The archive contains the small fixture, scripts and receipts. Game assets, binaries, third-party simulators and full texture dumps are excluded.
