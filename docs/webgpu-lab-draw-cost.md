# Laboratory draw cost on the WebGPU High route

**Keep the uniform draw experiment isolated.** On this RTX 5080 the eligible draws account for about 92% of the GPU cost of the opaque-and-sky pass. The change to their data access saved just **0.00273 ms** per pass. Changing all affected draws together saved **0.00205 ms**. Increasing coverage has little room to help this route. This closes the question left by the [matched shader investigation](webgpu-specular-inputs.md). There is no new game setting or production change.

## What qualified

We reused the two saved Stormbreak High exports and their recorded gameplay route. Earlier reports preserved measurements and hashes. The GPU commands existed only in memory. We therefore captured live command lists again during the laboratory phase, on the workstation only. The two sessions each sampled 24 frames through the crew rally. Neither session was used for gameplay frame rate or presentation timing.

| Work in the laboratory | Measured result |
| --- | ---: |
| Shared metadata and uniform binding | 15,852 of 16,044 geometry draws (98.8%) |
| Uniform binding alone | 4 geometry draws per frame |
| Eligible share of instances, median | 60.6% |
| Eligible share of submitted triangles, median | 63.3% |
| Candidate pass including sky, median | 131.41 µs |
| Same pass with eligible geometry omitted, median | 10.24 µs |
| Sky alone with the captured depth buffer, median | 5.46 µs |
| Within-frame cost of eligible draws, median | 120.83 µs (92.2%) |

The last row measures how much faster a temporary target rendered when the eligible draws were omitted. The live image and depth prepass were untouched. This diagnostic includes geometry processing, rasterization, lighting, texture reads and interactions with other draws. It cannot attribute 92% of the pass to reading metadata. Neither omission was included in a fidelity or performance claim for the candidate.

## What the engine change saved

All comparisons use the entire opaque-and-sky pass with the same depth, camera, geometry, material bindings, lights and render order. Positive paired differences favor the candidate. We average two symmetric timing batches per arm within each frame before taking paired medians.

| Which draws used the original export's pipelines in the control | Forward | Reverse | Pooled | Candidate faster / tied / slower |
| --- | ---: | ---: | ---: | ---: |
| Only draws eligible for shared lighting metadata | 2.731 µs | 2.731 µs | 2.731 µs | 44 / 3 / 1 |
| All geometry, including the four other draws | 2.048 µs | 2.731 µs | 2.048 µs | 38 / 7 / 3 |
| Identical candidate repeat for comparison | 0.683 µs | 0.000 µs | 0.000 µs | 23 / 6 / 19 |

The full change saved a median 1.53% of this pass. The median absolute gap between duplicate candidate measurements was 1.365 µs. The small difference between the first two rows is within that variation. The magnitude, previous [four missions](webgpu-specular-inputs.md#stormbreak-high) and export cost argue against adoption.

Each batch has a warmup and 48 timed replays. Six modes rotate and run in mirrored order. The second session reverses the starting order. One 65.536 µs timestamp step corresponds to 1.365 µs per batch average. The first captured frame in each session had unusually high timings in some batches while the diagnostic pipelines were being prepared. The next sample was about ten seconds later in wall time. All 48 frames are included. Excluding the two first frames leaves the same pooled median savings. None of these recorder delays are evidence of a gameplay hitch.

### Fidelity and control identity

* The saved manifests are pinned to the [previous experiment](webgpu-specular-inputs.md). Both arms used Chrome 159, WebGPU Forward+, 1614 × 650 physical pixels, 4× MSAA and the original High preset. Chrome used the mobile user agent on the workstation GPU. No handset was connected.
* We matched 16 compiled pipeline pairs, 13 eligible for shared data. Nine pairs appeared in the sampled frames. The original vertex modules are byte-identical after normalizing the draw binding. The control uses the original fragment modules, original constants, original binding type and stage visibility. All other pipeline state must agree. The original fragment modules do not read the reused draw words. Both paths consume the same ring contents at the same offsets.
* For each sampled frame the native multisampled HDR attachment was copied into a bitwise reference before timing. Each of four complete replays had to match every channel of every sample. All 192 comparisons passed at 4,196,400 samples each. No reported device loss, WebGPU validation error, page error or missing shader occurred. The replay isolates GPU execution. It cannot measure the CPU cost of building the draw list or presenting it.

## S25 frame budget from existing data

This is a separate calculation on the [archived S25 profile](webgpu-route-hitches.md#laboratory), engine `46b3ce6fbe`. There is no measurement of the candidate on this phone. The earlier phone timings are not scaled from RTX results.

| Replay seconds | Samples | GPU span | Opaque and sky | Outside that pass | If the pass took half as long |
| --- | ---: | ---: | ---: | ---: | ---: |
| 24.5–30 | 4 | 12.94 ms | 4.72 ms | 8.19 ms | 10.58 ms |
| 30.5–42 | 9 | 24.05 ms | 8.78 ms | 15.14 ms | 19.63 ms |

For each sample we locate the single scene-and-sky pass, check that pass intervals do not overlap, and subtract its measured time from the GPU span. The remainder includes time between passes. The last column subtracts half the pass duration, holding all other work fixed. Only then do we take medians. Columns need not add up. The calculation describes sampled GPU time, excluding display timing and any effect of changing GPU load on clock speeds.

All nine slow-window samples still exceed 16.67 ms in the half-cost scenario. To reach that budget through this pass alone, the median required reduction across frames was **84.7%**. At replay second 39.01 even the time outside it was 17.43 ms. Both the work before and the work after the pass grew substantially. The earlier trace cannot distinguish heat, GPU clocks, bandwidth contention or another load.

**Stop expanding draw eligibility for this route.** The remaining question concerns the phone's broad throughput drop near replay second 30. The useful discriminator would be a fixed amount of identical GPU work timed on both sides of that transition, alongside the already timed rendering passes. Another static shader comparison cannot establish why several passes slowed down together.

## Verification

Run `python misc/webgpu_scripts/checkpoints/lab-draw-cost/verify.py` from the engine repository. The [offline verifier](../misc/webgpu_scripts/checkpoints/lab-draw-cost/verify.py) checks the archive and both parent archives, matches the captured shaders and pipeline state, validates the saved HDR counts and recomputes the [results](../misc/webgpu_scripts/checkpoints/lab-draw-cost/results.json). The [evidence](../misc/webgpu_scripts/checkpoints/lab-draw-cost/evidence.zip) excludes game assets, executables and full images. The verifier audits recorded comparisons and cannot regenerate the pixels. See the [workstation notes](C:/Users/davta/work/perlight-20261214/cross-engine/lab-draw-cost/CHECKPOINT.md) for the original harness.
