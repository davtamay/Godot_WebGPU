# Separating the Forward+ lighting and fog compute work

**Keep the production path unchanged.** The largest measured component on the RTX 5080 was screen-space indirect lighting (SSIL). In a frozen WebGPU replay, one four-layer SSIL gather replaced four single-layer dispatches. It saved **7.680 µs** for the gather alone and **7.168 µs** when timed inside the original mixed compute pass. The latter amounts to about 0.043% of a 16.67 ms frame budget. No game or engine setting changed. This is an exported-shader prototype on the workstation.

The [earlier throughput investigation](webgpu-throughput-control.md) measured an average 0.871 ms **increase** in the mixed group on seven bracketed desktop samples. The new times below describe the **cost** of repeated work on warm inputs. Replaying it changes clocks, caching and scheduling. These times cannot tell us which operation caused that increase, the S25 slowdown, a hitch, or the performance difference between engines.

## What was isolated

The same stock `0ee58b21b6` WebGPU Forward+ export ran on the workstation with Chrome, the mobile user agent, 1614 × 650 pixels, scale 1, 4× MSAA and High Showcase. We sampled the first available status at or after replay seconds 14, 26, 32, 38, 44 and 54, including four laboratory frames per run. Each pass containing SSAO, SSIL, volumetric fog or the effects downsample was captured separately. A resolve scheduled inside a different pass is outside this scope. The other operations have the same counts in all selected frames. Each route stops after its last requested sample.

The recorder delays encoding the selected pass until its calls are known. It inserts private replays immediately before the native pass, on the same command encoder. Inputs stay live and unchanged until the native pass executes. The recorder adds copy-source usage for readback where needed. All replay writes go to private copies. Binding identities, dynamic offsets, subresources, workgroup counts and shader digests are in the archive. Every consecutive run of one pipeline forms a timing range. This preserves intervening fog work and respects changes of pass boundary.

For each original pass there are four timed rounds after warmup. Each round rotates the following measurements.

* **Full and duplicate** each repeat the complete pass 32 times without additional boundaries. The duplicate estimates repeat variability.
* **Split** repeats the same ordered sequence 32 times with one pass per contiguous range. Timestamps bracket the complete sequence.
* **Ranges** repeats each range 96 times before advancing to the next. The later range consumes the preceding result. Timings are GPU intervals per repetition. The timestamp step was 65.536 µs, equivalent to 2.048 µs per full pass or 0.683 µs per isolated range.

For each frame and round, sum all occurrences of a label across the selected passes before computing the median. Paired differences are computed before taking medians. The sum of the separately repeated ranges can differ from the whole pass because their working sets and access orders differ.

| GPU time in µs | Forward | Reverse |
| --- | ---: | ---: |
| Full passes | 204.800 | 200.704 |
| Split passes | 206.848 | 200.704 |
| Paired split minus full | 0.000 | 0.000 |
| Absolute difference between identical full measurements | 2.048 | 2.048 |
| Sum of separately repeated ranges | 202.069 | 197.632 |
| SSIL total | 94.549 | 93.867 |
| ↳ Gather | 53.248 | 52.907 |
| ↳ Four blur steps | 23.893 | 23.893 |
| ↳ Interleave | 17.067 | 17.067 |
| Volumetric fog, five dispatches | 51.883 | 50.517 |
| Screen-space ambient occlusion (SSAO) total | 46.080 | 43.691 |
| Resolve when included | 9.557 | 9.557 |
| Depth downsample | 2.048 | 2.048 |

SSIL accounted for 46.5% and 47.2% of the sum of repeated ranges. The gather alone was 25.8% and 26.5%. In the laboratory subset the SSIL totals were 94.549 and 94.208 µs. Split overhead was below the ability of this test to resolve a systematic median cost. A zero median does not imply free boundaries.

The first attempt at reversing the order changed the underlying order during warmup. It rotated in the opposite direction through four balanced positions. The verifier caught that difference. The archive keeps it separately as `rotation.json` (SSIL 94.549 µs). The table uses the original forward run and the corrected reverse run. The harness difference is checked to be only the copy of the warmup order array.

## Output checks

A single unbroken private replay supplies reference outputs. The split version supplies intermediate comparisons after each range. We check every written texture level with all of its slices and each writable buffer, including the first and last measured rounds and a comparison to the native pass. Reads from prior passes stay on the original inputs. A range cannot read its own output through a separate binding. For the read-write cases the captured SSIL edge shader must not read the output, and the writable fog buffers must still match their starting contents after the reference replay.

A preliminary check detected stale row padding from reused comparison storage. The final harness clears both padded buffers before copying. It compares every 32-bit word without a tolerance. The byte totals exclude padding. Each pass also sends one deliberately different word through the same comparison pipeline. Across the three range sessions and three in-pass sessions all 6,725 comparisons matched, including 561 native comparisons, and all 69 negative controls detected one mismatch. These counts include repeated checks on the same resources.

## One change to the SSIL gather

The [gather-quality experiment](webgpu-gather-quality.md) had already tested specializing the quality. The [blur experiment](webgpu-blur-layers.md) grouped four layers when filtering. This prototype tests batching the earlier **gather**. In the [engine's normal SSIL path](../servers/rendering/renderer_rd/effects/ss_effects.cpp#L709) the same kernel runs four times with different pass indices, coordinate offsets and output views.

The [prototype](../misc/webgpu_scripts/checkpoints/compute-ranges/layers.mjs) derives the layer from the workgroup grid's Z dimension. The x and y offsets are the low two bits of that index. It addresses the appropriate depth layer and rotation entries, then writes the corresponding color and edge layers through array views. The 51 × 21 × 4 dispatch covers the same 4,284 workgroups as four 51 × 21 × 1 dispatches. Workgroup size, sample pattern, precision, texture formats and the tap loop stay unchanged. The test uses one view.

### Isolated and in-pass timings

The isolated replay reuses the eight archived depth, normal, HDR history, projection and parameter snapshots from the gather-quality comparison. Both sets of inputs use the same stock WGSL in this test. Its SHA-256 matches the live export. Stock and layered outputs start with distinct fill values. All 64 images, totaling 25,287,168 unpadded bytes, match. A deliberate three-layer run differs on exactly the last color and edge layers of every input.

The in-pass replay takes new live snapshots, retaining only the complete compute pass containing the normal SSIL gather. It checks the four headers, dynamic offsets, slice bindings and identical shared parameters. It swaps only those four dispatches, retains the adjacent work and checks both the direct gather outputs and the complete pass. The engine still executes its own original pass afterward.

| Measurement | Stock µs | Second arm µs | Median paired saving µs | Faster / tied / slower |
| --- | ---: | ---: | ---: | ---: |
| Gather alone, forward | 51.712 | 44.032 | 7.680 | 192 / 0 / 0 |
| Gather alone, reverse | 52.736 | 45.056 | 7.680 | 192 / 0 / 0 |
| Gather alone, stock control | 52.992 | 52.480 | 0 | 75 / 59 / 58 |
| In the original pass, forward | 141.824 | 135.168 | 7.168 | 70 / 0 / 2 |
| In the original pass, reverse | 140.800 | 135.168 | 7.168 | 69 / 0 / 3 |
| In the original pass, stock control | 142.336 | 142.336 | 0 | 24 / 26 / 22 |

Each block averages the two readings per arm in ABBA or BAAB order. The isolated test uses 64 repetitions per reading, five warmup blocks and 24 measured blocks per input. The in-pass test uses 32 repetitions, two warmups and 12 measured blocks per frame. Reverse swaps the starting arm. The isolated reverse session also reverses the snapshot order. Control timings execute stock on both sides. In the laboratory subset 94 of 96 paired blocks favored layering. The other two favored stock. Median paired savings were 7.168 µs in each order. Adjacent blocks on the same inputs share a gameplay frame.

### Decision

Keep this as evidence for a narrowly scoped engine change. The exported-shader prototype runs inside the diagnostic only. Gameplay FPS, startup time, real mobile GPU behavior and WebXR were not measured. A production implementation would need to select compatible array layouts at bake time and runtime, preserve the two-slice Very Low path and adaptive Ultra shaders, and use a four-layer slice per eye. Test odd dimensions, changing quality and multiple views before any rollout. The measured saving alone does not justify a default change or a new user-facing quality setting.

## Verification and reproduction

Run `python -B misc/webgpu_scripts/checkpoints/compute-ranges/verify.py` from the engine root. The [offline verifier](../misc/webgpu_scripts/checkpoints/compute-ranges/verify.py) checks the new and parent archive hashes, source identity, workgroup layouts, output check coverage, order and timings. It also tries eight deliberately damaged reports and recomputes [the results](../misc/webgpu_scripts/checkpoints/compute-ranges/results.json). It audits recorded GPU comparisons. It cannot recreate images from checksums.

The [archive](../misc/webgpu_scripts/checkpoints/compute-ranges/evidence.zip) contains the measurement sources, generated WGSL and raw timing reports. It excludes game files, executables and texture dumps. The standalone prototype needs Playwright, Chrome WebGPU and the earlier snapshot folder specified by `GATHER_DATA` with a trailing slash. Run `node layers.mjs quick` from a scratch directory for pixel checks. Use `forward`, `reverse` and `control` in separate sequential invocations for timing. The script writes results in its current working directory. See the [workstation notes](C:/Users/davta/work/perlight-20261214/cross-engine/compute-ranges/CHECKPOINT.md) for replay commands and file locations.
