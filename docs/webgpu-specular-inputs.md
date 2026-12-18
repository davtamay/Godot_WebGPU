# How much does the source of Forward+ lighting data cost?

**Keep the normal renderer unchanged.** On the RTX 5080 a compiled engine experiment saved a paired median of 1.536 µs per frozen opaque pass. That is about 24% of the [calibrated 6.400 µs sunlight gap](webgpu-material-chain.md). A 1.536 µs saving is 0.001536 ms. It cannot explain a multi-millisecond hitch by itself. The four High missions showed no repeatable gameplay gain. The candidate reached the first benchmark phase later in both orders and added 58,944 bytes to the uncompressed package.

The source and driver tests are on the separate local branch `codex/experiment-forward-plus-draw-uniform` at `9ef8f0cfe5`. The [evidence archive](../misc/webgpu_scripts/checkpoints/specular-inputs/evidence.zip) also contains the renderer patch as `line.patch`. No change to a game, quality preset or shipping default is needed for this checkpoint.

## What changed the result

The [previous investigation](webgpu-material-chain.md) located a gap in direct lighting, especially specular. This time we varied the inputs and the code that consumes them independently. All GPU costs below are for the fixed 2118 × 853 scene in Chrome 159 on the workstation, with 1,331,726 covered pixels. These tests measure GPU timestamps for a pass, excluding CPU packing, presentation and startup.

The sun-only control uses the same lighting equations in the PlayCanvas harness. Its full pass measured 12.032 µs against 18.432 µs for Godot. The isolated specular outputs measured 10.240 and 13.312 µs respectively. These are calibrated comparisons. The engines' complete native output paths still differ. The byte-exact comparisons here are always against the corresponding Godot image.

In the replay, a private copy of the directional-light uniform held six adjacent 16-byte vectors in spare space. The input values came from actual GPU buffers. Only the relevant layer, opacity and bake bits were shared. The experiment rejects inconsistent data. It keeps the texture samples, roughness limiter, DFG lookup, masks, precision and early light rejection. The spare-space trick applies only to this fixture.

| Single change from Godot control | Opaque saving, µs | Specular saving, µs |
| --- | ---: | ---: |
| Clone buffer with same layout | 0 | 0 |
| Compact sunlight alone | 0 | 0 |
| Compact material factors alone | 0.256 / 0.512 | 0.256 |
| Move flags and layer alone | 1.536 | 1.280 |
| Compact all inputs | 2.048 | 1.408 / 1.536 |
| Substitute the transplanted lighting implementation alone | 0 | 0 |
| Pass lighting arguments by value alone | 0 | 0 |

Each entry is the median paired saving over 52 rounds per order. A slash separates forward and reverse when they disagree. Both orders passed all 34 image comparisons including forced baked and excluded cases. Replacing verified-white textures was a diagnostic control only. Even compacting everything left **4.352 µs** of the matched full-pass gap. The results support a cost associated with how draw data reaches the shader. They do not distinguish generated instructions, scheduling, cache behavior or a particular translation stage.

## From replay to compiled engine

1. **Share compatible batches.** The previous experimental path stored lighting metadata in spare draw words for eligible opaque objects. The patch also accepts auto-batched objects when layer and flags agree, except for the per-instance normal-transform bit. In the two-draw scene this increased coverage from one draw to both. Across 36 rounds per order the incremental median saving was **zero** at every tested light count. Compared with the control, the storage path alone regressed at four and 14 lights.
2. **Change only the binding.** In a separate replay the same four words, offsets and GPU buffer were bound as read-only storage or dynamic uniform. The uniform saved **1.024, 1.536 and 2.304 µs** at zero, four and 14 points in both orders, winning every one of 40 comparisons per order at each count. These savings are relative to the extended storage path. They cannot be added to the first experiment.
3. **Compile and compare.** Both arms use the same WebAssembly binary and matching editor. The fixture keeps its existing single-sun and point-light texture settings. The candidate turns on shared draw metadata and uniform draw constants. Both draws used the new path and the native HDR, isolated specular and coverage hashes matched the reference. No shader replacement is used for the timed native opaque pass.

| Points plus one sun | Control, µs | Candidate, µs | Paired saving by order, µs | Faster pairs |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 18.432 | 16.896 | 1.664 / 1.536 | 47 of 48 |
| 4 | 24.064 | 22.528 | 1.536 / 1.408 | 45 of 48 |
| 14 | 33.792 | 32.512 | 1.536 / 1.408 | 45 of 48 |

The middle columns are pooled medians. The median of paired differences was 1.536 µs at each count, which can differ from subtracting the two medians. Repeated control medians differed by zero. Each sample spans 256 passes, with 0.256 µs effective timestamp steps. The PlayCanvas comparison and compiled validation are separate sessions with matching Godot baseline images. The fraction of the gap closed is an estimate.

## Fidelity and device limits

* The driver uses the existing 256-byte ring slots. It requires the exact four-word Forward+ declaration on both stages, a compatible offset alignment, binding size and room for the extra dynamic uniform. The pipeline hash uses the actual emitted bytes. Other shaders retain storage. A change to the generated WGSL spelling can disable the optimization. A first attempt fell back on Windows line endings and was discarded. A cross-version editor and template combination failed to load shaders and was excluded.
* The extended path preserves the transform bit per instance. Different layers and incompatible flags use the existing fallback. No sampler, varying or render pass was removed. The CPU has to check the remaining records of a batch. This work is outside the frozen GPU timings.
* Six additional scene pairs matched for light exclusion, directional shadows, local shadow enablement, spotlight, decal and no light. The excluded result equaled the unlit one. Directional shadows changed the image. The local shadow toggle alone gave the same image, so its visible shadow coverage is inconclusive.
* Six more pairs of 2,048 instances matched, including a nonconstant sampled texture, nonuniform scale, mixed layers, wide varying payload and MultiMesh. Changing the scale changed the reference image. Device-limit and layout tests covered 17 cases. Metadata, push constant overflow, uniform-set lifetime and bundle lifetime tests passed.

## Stormbreak High

The game remained a benchmark. The unmodified mission used Forward+, 1787 × 720, full render scale, 4× MSAA, fog, glow, contact shadows, directional and spot shadows, SSAO and SSIL. Both exports used the same executable and identical nonshader assets. The candidate enabled only the two draw settings relative to the control. A reused project left 144 Forward+ cache entries in the candidate compared with 104 in the control. A fresh bake and asset alignment brought both to 104 before timing. Package sizes were 24,493,364 and 24,552,308 bytes.

| Run order | Ready, ms | First phase, ms | Forest mean, ms | Laboratory mean, ms | Extraction mean, ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Control first | 1,142 | 6,475 | 18.237 | 18.284 | 18.334 |
| Candidate second | 1,191 | 6,663 | 18.538 | 18.503 | 18.524 |
| Candidate first | 1,262 | 6,777 | 18.457 | 18.447 | 18.514 |
| Control second | 1,215 | 6,466 | 18.457 | 18.503 | 18.424 |

All four visible 90-second missions completed with six rescues, 82 render pipelines, 76 asynchronous creations and no reported engine, page or WebGPU errors. Twenty candidate pipelines used both metadata sharing and the uniform binding. Those are creation counts. They do not establish the fraction of GPU time that used the new path.

The first two timing columns are page-relative times for the game-ready signal and first benchmark phase. The candidate started that phase roughly 189 and 312 ms later. Warmup then had a shorter maximum interval in both candidate runs. Two pairs cannot establish startup causality. Forest and lab means showed no reliable benefit. Extraction averaged 0.191 and 0.090 ms slower, with a 95th percentile of 20.25 ms against 19.75 and 20.00 ms. The worst candidate lab frame was 31.151 ms. No measured post-warmup phase crossed 33 ms.

The game histogram covers engine intervals through about route second 64. For the remaining route, the reverse pair recorded 1,403 browser animation intervals per arm with no interval over 50 ms. Those timestamps cannot prove actual display timing. Exact HDR equality is established for the captured test passes only. There was no new phone test and there is no handset performance claim.

## Decision and next measurement

Do not enable this by default. The result is a small and reproducible GPU saving under controlled conditions with no repeatable end-to-end benefit. No evidence here attributes the remaining cost to a WGSL translator bug.

Before changing the renderer again, take an existing laboratory frame with real materials and shadows. Count the opaque draws that qualify and time a matched whole-pass replay switching only their draw-data path. Preserve ordering, coverage, precision and native HDR. Compare the absolute opportunity with the frame budget and the control repeat variation. If it is negligible, stop working on this path. A new broad light-count or phone sweep would not answer this question.

Run `python misc/webgpu_scripts/checkpoints/specular-inputs/verify.py` from the engine root. It validates archived receipts, shader selection, matched image hashes, paired timings and gameplay outcomes against [the summary](../misc/webgpu_scripts/checkpoints/specular-inputs/results.json). It does not regenerate the images. The [workstation notes](C:/Users/davta/work/perlight-20261214/cross-engine/specular-inputs/CHECKPOINT.md) locate the full captures, executables and scripts.
