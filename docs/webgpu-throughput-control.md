# Fixed GPU workloads alongside Stormbreak High

**Use the combined texture and buffer timing to detect a shared slowdown.** On the RTX 5080, the combined reference was slow on all 19 slow game samples and fast on all 86 fast samples where it ran. The arithmetic control barely changed. That tells us a game frame can become much slower even when an independent arithmetic control stays flat. It does not identify the S25's limiting resource.

The [previous S25 report](webgpu-lab-draw-cost.md) found a 12.94 to 24.05 ms rise in median GPU span around replay second 30. Those recordings have no fixed reference dispatches. The six workstation routes here did **not** reproduce a sustained step of that size. This checkpoint adds a diagnostic and preserves the stock renderer. It makes no performance claim against PlayCanvas.

## What changed in the measurement

The diagnostic wraps WebGPU in the benchmark host. It appends independent passes after the final screen blit on selected frames. The game's GPU span runs from the first timed pass through the end of the blit, excluding the controls. The engine, game, scene attachments, render scale and shaders are unchanged. The device still runs the extra commands. They can affect later frames, clocks and temperature.

* The arithmetic test updates 32,768 four-component integer vectors for 128 iterations, starting from deterministic data. The texture test draws 512 × 512 pixels with eight integer texture loads per pixel and a private output.
* The extended test adds a streaming compute pass that reads a private input buffer, applies an XOR and writes a separate output buffer. Each buffer is 64 MiB on NVIDIA and 16 MiB on other adapters. This exercises more data than the 1 MiB texture. It measures a mixture of compute, scheduling, cache and memory effects. It cannot measure external DRAM bandwidth in isolation.
* The first five samples tune repetitions of the two small tests. Seven startup samples are excluded. Counts and inputs then stay fixed within each session. Approximately every 620 ms the harness samples a frame. Each group of three has two controlled samples in opposite orders and one with timers alone. Starting order alternates. Comparisons are within sessions because calibration differs.
* Every controlled sample checks the first and last arithmetic vectors, three output texels and, when enabled, one word from each end vector of the stream. The offline check recomputes these values independently. This is a spot check of the private outputs. It does not compare gameplay pixels.
* Chrome 159 used a mobile user agent on the workstation, WebGPU Forward+, 1614 × 650 physical pixels, 4× MSAA, full scale and the unmodified High preset. The [pinned stock export](webgpu-specular-inputs.md) is based on `0ee58b21b6`. The earlier S25 trace was a different build. Each run completed the 64-second automatic comparison segment with six rescues and zero content wait.

## Same portions of the route

Replay time is interpolated from the saved status events. The early window is [24.5, 30) seconds and the late window is [30.5, 42). Values are median game GPU spans. The final column uses the game's own laboratory interval statistics.

| Workstation session | Frames sampled | Outputs checked | Early ms | Late ms | Lab mean interval ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Small controls, loopback | 103 | 71 | 0.918 | 0.918 | 18.42 |
| Timers only | 103 | 0 | 4.588 | 4.424 | 18.29 |
| Small controls, HTTPS | 104 | 72 | 4.653 | 4.620 | 18.48 |
| Small controls, clock log | 104 | 72 | 4.555 | 4.588 | 18.37 |
| Extended, clock log | 103 | 71 | 0.918 | 0.918 | 18.39 |
| Extended, HTTPS | 104 | 72 | 0.918 | 0.918 | 18.43 |

All 358 controlled samples matched their CPU references. Laboratory intervals stayed below 24 ms on these runs. The extended GPU controls themselves used 1.38 and 1.25 ms per second after warmup. That excludes CPU instrumentation and query overhead. In the extended runs, the median maximum of the next three canvas acquisition intervals with and without controls was 19.99 vs 19.77 ms and 19.36 vs 19.76 ms. The largest observed was 24.39 ms. Canvas acquisition and the engine's own intervals are both distinct from display presentation. These tests cannot guarantee zero impact on a different GPU.

## What the controls picked up

During seconds 10–60, the extended sessions had clear clusters of game GPU spans below 0.99 ms and above 3.27 ms. We used 2 ms to describe those clusters after seeing the data. The following table includes only frames with controls. The count in parentheses is the total number of samples including those with timers alone. Values are medians in milliseconds except for the final range.

| Session and game span | Checks (all) | Arithmetic | Texture + stream | All controls | Texture + stream range |
| --- | ---: | ---: | ---: | ---: | ---: |
| Clock log, below 2 ms | 43 (68) | 0.459 | 0.393 | 0.852 | 0.328–0.393 |
| Clock log, above 2 ms | 9 (11) | 0.459 | 2.687 | 3.146 | 2.556–3.080 |
| HTTPS, below 2 ms | 43 (65) | 0.262 | 0.459 | 0.655 | 0.393–0.459 |
| HTTPS, above 2 ms | 10 (14) | 0.262 | 2.851 | 3.080 | 2.556–3.211 |

The smaller tests alone missed the distinction. In the first run the two small controls together took 0.459 ms in both game span clusters. No threshold in this table is calibrated for another device. This is an exploratory within-run observation. Performance states can persist across samples.

**Attribution depends on order.** On the slow HTTPS samples, the median stream was 0 ms when arithmetic came first and 2.621 ms when the stream came first. The corresponding summed texture and stream medians were 2.884 and 2.621 ms. This is why the combined timing is the useful signal. The individual values include zeros at the browser's 65.536 µs timestamp granularity. The verifier retains zeros, flags the affected measures and suppresses their individual window ratios. It sums durations within each sample before taking medians.

**Clock association is suggestive.** On the extended run with read-only clock logging, 67 route samples had 7001 MHz memory and P3 readings on either side of canvas acquisition. Only three had 810 MHz and P5 on either side. The corresponding median game spans were 0.852 and 3.670 ms. Some slow frames also occurred between high readings. The two readings had to match memory frequency and state within a 400 ms gap. Polling at about 200 ms cannot establish clocks at GPU execution time. We did not change clock or power settings.

## Which game work got slower on the workstation?

To limit changes in scene content, take the 19 samples with combined reference times above 1.5 ms, a threshold chosen inside the observed gap. For each one, find the closest normal controlled sample on **each** side within two seconds of wall time, with matching benchmark phase, attachment dimensions, MSAA and pass count. Ten samples had both neighbors. Estimate a local baseline by time interpolation, then subtract that estimate from the measured game span and each timed group. Five of the ten fell between replay seconds 24.5 and 42. This reuses the same records and is exploratory. The camera, scene and GPU state can differ between nearby frames.

| Extra GPU time relative to neighbors | Mean of 10 samples | Mean of 5 lab samples | Share of lab increase |
| --- | ---: | ---: | ---: |
| Combined opaque and sky | 0.485 ms | 0.489 ms | 15.8% |
| Passes tagged SSAO, SSIL or volumetric fog | 0.803 ms | 0.745 ms | 24.1% |
| Single-label copy or tone map | 0.191 ms | 0.197 ms | 6.4% |
| Other passes and gaps between passes | 1.591 ms | 1.662 ms | 53.7% |
| Game GPU span | 3.069 ms | 3.092 ms | 100% |

Shares use sums before rounding. The remainder accounts for about 52% in each full session separately. It includes all ungrouped passes plus gaps, without enough data to identify either component. These are shares of **additional** time on this desktop. They do not estimate savings from removing effects.

## Follow-up with full pass accounting

Two additional workstation sessions kept each existing pass's start, end, pipeline labels and attachment description. There are no extra timestamp writes relative to the extended controls. The analysis uses the same bracketing rule and the existing 1.5 ms marker threshold. Every frame must reconcile to the nanosecond before rounding. The verifier separates the prepass, shadow maps and transparent HDR work by attachment because these passes can all carry the same scene shader label. Compute passes can combine several shader labels. Their timing belongs to the entire pass.

All 209 spans reconciled and all 145 controlled outputs passed. Five frames in the first run and two in the second had both neighbors. Only one was in the [24.5, 42) laboratory window. These numbers describe the **route**, with the seven samples weighted equally. They cannot establish the laboratory breakdown on their own.

| Mean extra time in ms | First run | Second run | Combined |
| --- | ---: | ---: | ---: |
| Compute passes tagged SSAO, SSIL or volumetric fog | 0.966 | 0.634 | 0.871 |
| Opaque and sky | 0.524 | 0.426 | 0.496 |
| Between passes | 0.382 | 0.612 | 0.447 |
| Full-size 4× RGBA8 prepass | 0.393 | 0.393 | 0.393 |
| Other compute excluding copy | 0.309 | 0.284 | 0.302 |
| Copy and tone map | 0.209 | 0.164 | 0.196 |
| Final blit | 0.188 | 0.197 | 0.190 |
| Depth passes at 2048 and 4096 | 0.174 | 0.164 | 0.171 |
| Cluster raster, HDR load pass and canvas | 0.096 | 0.109 | 0.100 |
| **Game span** | **3.241** | **2.982** | **3.167** |

The largest group accounts for 27.5% of the increase. Its passes also include work such as resolve and downsampling. Gaps contribute 14.1% and can include synchronization, query overhead and other commands. There is no basis to label them idle time. One engine laboratory interval reached 36.715 ms in the first run. Neither run recorded an acquisition interval above 33.33 ms in the three intervals following any route sample. The interval's cause remains unknown. Early and late GPU medians were equal in both sessions.

**Next workstation step.** Capture the mixed compute passes once with immutable inputs. Replay the full pass and time contiguous dispatch ranges on private outputs. Measure split overhead with an unchanged control and require identical output before assigning cost to individual effects. This targets different work from the [previous history-copy experiment](webgpu-ssil-history.md). Keep all effects enabled.

## Decision for the S25

The earlier phone data cannot fill in missing measurements. The extended diagnostic can obtain both windows in one route. Inspect game span, arithmetic and the sum of texture and stream in the same session. Check both orders and adjacent acquisition intervals. Do not apply the desktop split or compare absolute times across devices.

* If the game slows with both references, investigate shared GPU availability. If only the combined reference follows it, prioritize memory-sensitive work across the whole frame. Neither observation establishes a thermal cause.
* If the game slows while both references remain stable, isolate the changing engine work across the affected passes and compare resource sizes, counts and shader paths. Stable controls cannot rule out all shared causes.
* If the broad slowdown does not recur or the timings are unresolved, keep the issue open. No feature reduction or renderer change follows from this checkpoint.

## Verification

Run `python -B misc/webgpu_scripts/checkpoints/throughput-control/details.py` for the [full pass measurements](../misc/webgpu_scripts/checkpoints/throughput-control/passes.json). This checks the [additional receipts and harness](../misc/webgpu_scripts/checkpoints/throughput-control/passes.zip) against the extended control source and verifies the interval sums.

Run `python misc/webgpu_scripts/checkpoints/throughput-control/verify.py` from the engine repository. Add `--report FILE` to analyze an additional launcher result. The [verifier](../misc/webgpu_scripts/checkpoints/throughput-control/verify.py) checks the [archive](../misc/webgpu_scripts/checkpoints/throughput-control/evidence.zip) and its parent manifest, recomputes [the summary](../misc/webgpu_scripts/checkpoints/throughput-control/results.json) and rejects nine altered reports. The archive includes the diagnostic source and recorded workstation data. It excludes game exports, credentials, server configuration and private launch links. The checks audit saved measurements and do not replay GPU commands.

The extended HTTPS test blocked two final uploads, confirmed the complete local record, reloaded the launcher and compared the received record with the saved one. A completed capture can be sent again from the same launcher and browser without replay. See the [workstation checkpoint](C:/Users/davta/work/perlight-20261214/cross-engine/throughput-control/CHECKPOINT.md) for local operation.
