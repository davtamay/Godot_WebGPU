# S25 timing in Stormbreak High

The motion output correction held on the S25. The gameplay performance change remains unproven. The latest phone session ran one game build. Its separate motion test measured correctness. There was no same-session stock gameplay run. The current recommendation is to use the engine’s recorded pipeline keys for coverage tests and keep experimental metadata specialization off by default.

## Forest

The new phone report contains one interval above 100 ms in 1,149 forest frames. The maximum was 1,143.709 ms. Excluding that one interval gives a mean of 16.693 ms, down from 17.674 ms. The p99 was 18.25 ms. No content wait or visibility interruption was reported.

The phase receipts matter. Render pipeline creations at the start of the forest, laboratory and extraction were 71, 73 and 73. Asynchronous counts were 65, 67 and 67. The shared metadata count stayed at 13 through all three boundaries. Two async requests arrived in the forest. The phase totals have no timestamps for those requests, no individual slow frames and no loading screen state.

An older instrumented S25 run on engine `46b3ce6fbe` used the same 1614 × 650 canvas, logical viewport, High Showcase settings and 4× MSAA. It recorded a 1,241.08 ms maximum. The longest interval between starts of callbacks acquiring the canvas was 1,231.97 ms, beginning 565 ms into the forest. Two asynchronous SceneForwardClusteredShaderRD requests began about 12 ms into that interval. Together the API calls returned in 0.09 ms. The preceding callback took 6.97 ms. The browser recorded no overlapping long task. The callback series omits callbacks that never acquired the canvas.

### Workstation reproduction

The [streaming runtime](../misc/webgpu_scripts/content_runtime/stream_world.gd) waits for graphics idle before activating the next cell. The [driver](../drivers/webgpu/rendering_device_driver_webgpu.cpp) can hold startup while first-use scene pipelines compile. The [web main loop](../platform/web/os_web.cpp) skips iterations during that hold. When the [preparing screen](../platform/web/js/libs/library_godot_webgpu.js) is gone, the normal compile-skip path ends startup holds. The benchmark can advance behind the screen.

The ordinary desktop route requested a 4× prepass (`rgba8unorm`, specialization word 13) and HDR pipeline (`rgba16float`, word 1293) together during warmup. We then deferred delivery of **three earlier depth-only pipeline promises** by 2,800 ms. The GPU work, game, quality and completion time of the target pair were untouched. The delay overlaps running frames. It does not block JavaScript. On the unprepared export the pair moved into the forest and the longest canvas acquisition gaps became 1,039 and 1,083 ms.

For a direct control, the same WASM and PCK with two recorded keys ran in on/off/off/on order. Only the engine’s `nopipelinekeys` query switch varied. Each run recorded the same three delayed promises. The first three legs cover the early forest through at least 10 route seconds. The fourth completed the 90-second mission.

| Recorded keys | Forest requests | Longest forest acquisition gap | Driver hold in gap | First acquisition without cover since navigation |
| --- | ---: | ---: | ---: | ---: |
| Enabled | 0 | 24.92 ms | none | 14.24 s |
| Disabled | 2 | 1,105.64 ms | 1,086.77 ms | 16.73 s |
| Disabled | 2 | 1,064.60 ms | 1,041.88 ms | 16.46 s |
| Enabled | 0 | 23.63 ms | none | 14.72 s |

Both disabled legs received browser callbacks throughout the gap, with the engine reporting a hold and no queue submissions in the interior. The preparing screen remained present. After the cover disappeared both disabled legs had forest gaps below 26 ms. With the keys enabled, both requests occurred before the mission. Six rescues completed with zero content wait, no reported errors and no forest engine interval above 33.33 ms in the full leg. One separate unforced, GPU-instrumented prepared run had a 76.13 ms acquisition gap. This is a targeted mitigation for a long startup hold. It does not eliminate all hitches.

A nonempty list also changes the driver’s general warmup policy. To isolate the entries, we kept that policy active and compared the same recording with and without the target pair. With 79 keys, both requests returned to the forest, the driver held for 1,178.46 ms and the longest acquisition gap was 1,202.69 ms. With all 81 keys the forest had zero requests and a maximum gap of 24.53 ms. Both runs delayed the same three earlier promises and kept rendering settings intact.

The two-key input was 1,384 bytes. A diagnostic repack increased the PCK by 47,088 bytes including padding and directory layout. The pack reader compared all 3,173 existing entries byte for byte. The WebAssembly, glue, audio worklets and other assets were copied unchanged. No pipeline descriptor pack was needed. Five other scene pipelines remained unlisted during startup. A broader recording also avoided the late pair. Generate coverage from the matching engine and export. The final two keys in this specific recording are an isolation control. Their positions and values are build-specific. Do not hardcode these IDs, remove the hold or skip required rendering to improve a benchmark.

This demonstrates an engine mechanism on the workstation. It strongly fits the phone evidence. The phone reports cannot prove the exact pipeline identity or whether that second was visible to the player. Canvas acquisitions are not presentation timestamps.

## Laboratory

The latest S25 mean was 25.729 ms (38.9 fps across the phase). The median was 19.50 ms, p95 60.25 ms and maximum 81.02 ms. Of 941 frames, 175 exceeded 33.33 ms, 120 exceeded 50 ms and none exceeded 100 ms. Those 175 frames account for more than 5.53 seconds above a 60 Hz budget, against a net excess of 8.53 seconds across all frames. The lower bound uses nearest ranks and the low edges of the reported 0.25 ms histogram bins. The benchmark clock continues through slow frames. These sums describe frame budget pressure. They do not measure extra mission duration.

No render pipelines were created in the lab. The older profile also shows no new shader modules or compute pipelines there. Its mean of 22.81 ms came from a different session with instrumentation. Comparing those means would confound build, measurement and device state.

### Earlier phone trace by replay position

The table uses medians in milliseconds. Times interpolate between status reports roughly two seconds apart. Each GPU sample covers the timed passes of one frame. Groups can overlap and independently computed medians do not add up to a frame. The copy group used ten dispatches per sampled frame. Tone mapping kept its full canvas dimensions.

| Route seconds | GPU samples | GPU span | Scene and sky | Lighting and fog compute | Copy + tonemap | CPU callback | Callback interval |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 24.5–30 | 4 | 12.94 | 4.72 | 2.92 | 1.47 | 11.93 | 16.65 |
| 30.5–36 | 4 | 24.25 | 8.98 | 5.47 | 3.08 | 14.73 | 25.17 |
| 36–42 | 5 | 24.05 | 8.78 | 5.57 | 3.08 | 15.45 | 25.43 |
| 42–48 | 4 | 21.89 | 6.95 | 6.03 | 3.08 | 14.38 | 23.04 |
| 50–60 | 7 | 17.63 | 4.98 | 5.31 | 3.08 | 11.46 | 18.78 |

The change starts near replay second 30, around player Z = −41, several seconds after laboratory entry and before the power interaction. The nearest samples go from 348 to 335 direct draws in the scene and sky pass. Shadow, copy, tonemap, depth and compute costs rise together. The fixed-size post-processing work stays elevated into extraction as the scene gets cheaper. This is consistent with a broad drop in available GPU throughput. The evidence cannot identify heat, clock policy, memory contention or another device load as its cause.

During seconds 30.5–42 the older run had 41 intervals over 50 ms between canvas-acquiring callbacks. Their median interval was 54.34 ms. The preceding callback took a median 15.00 ms, leaving 37.35 ms outside it. Subsequent callbacks took a median 27.27 ms. GPU pressure explains why steady rendering misses 60 Hz. The trace cannot assign the entire long tail to GPU execution, browser pacing or other work. No per-frame presentation trace was captured.

In the first workstation stock and candidate runs, median GPU spans stayed at 0.918 ms in both adjacent windows. Mean laboratory engine intervals were 18.516 and 18.533 ms. These are headless Chrome runs with an Android user agent on an NVIDIA GPU. They test the same renderer path and route, without simulating mobile hardware. A separate prepared run measured 4.52 ms on both sides and still averaged 18.47 ms per engine interval. Absolute GPU timings varied between runs.

We therefore repeated the route with read-only NVIDIA clock sampling every 200 ms. The same two-key export ran twice with preparation enabled. In one run, 128 samples bracketed by matching P5 and 810 MHz memory readings had a median span of 4.39 ms. In the other, 109 samples bracketed by P3 and 7,001 MHz had a median of 0.85 ms. Their lab engine intervals averaged 18.44 and 18.54 ms. Ignoring the keys in the same export gave 0.85 ms for 112 P3 samples and a lab average of 18.47 ms. Neither clock nor power settings were changed. These are workstation correlations using the reported states around a sample, without direct per-draw frequency measurements. They show why comparing uncontrolled GPU durations across separate runs is unreliable. There is no clock telemetry for the S25.

At the older S25 lab median of 24.25 ms the GPU needs roughly 7.6 ms less work to fit 60 Hz. The full scene and sky group cost 8.98 ms. Recovering that entire deficit from this pass alone would require an 84% reduction. The next engine investigation should target sustained costs across passes, starting with repeated full-resolution attachment traffic. Check output equality and frame pacing with a fixed camera and unchanged effects. Separate loading-screen holds from visible frames, and record clocks when available. No evidence here justifies lowering quality or enabling a global performance change.

## Mobile correctness

On the separate [motion fixture](webgpu-forward-motion.md), all 520 scheduled passes had the expected draw count and target layout. All 48 sampled frames passed the center-pixel checks, including 24 velocity samples with the expected magnitude and direction. Two additional prepared stress pipelines exceeded the mobile limit of 16 inter-stage variables. This remains a portability failure. The game itself reported no errors and rescued six of six. Its TAA-off route does not validate the subsurface-scattering binding or every possible shader. The experimental shared metadata flag was active on 20 of 82 created game render pipelines. Creation counts do not measure how often a pipeline drew or the time saved.

## Verification

Run `python misc/webgpu_scripts/checkpoints/route-hitches/verify.py` from the engine checkout. The [verifier](../misc/webgpu_scripts/checkpoints/route-hitches/verify.py) reads the [local evidence](../misc/webgpu_scripts/checkpoints/route-hitches/evidence.zip) and regenerates the [timing results](../misc/webgpu_scripts/checkpoints/route-hitches/results.json) in memory. It checks the receipt counters, motion values, matching quality, callback intervals, pipeline holds, phase boundaries, pass groups and GPU clock sample alignment. The archive contains timing data and harness sources. Deployment URLs, identifiers, game assets, browser profiles and engine binaries are omitted. The raw captures remain in the local research workspace.

The workstation runner uses the release exports from the [draw metadata](webgpu-draw-shared.md) and [motion](webgpu-forward-motion.md) experiments. The candidate embeds `bc0bc84ec3` with the two archived corrections and uses the experimental metadata setting. The staged stock export embeds `261f526df5`. The two-key isolation keeps the candidate binary constant. Normal gameplay uses High, scale 1, 4× MSAA, TAA off, SSAO, SSIL, fog, glow, contact and spotlight shadows. No resolution or shading settings were changed. Matching settings, successful play and equal asset hashes do not prove per-pixel equivalence of different frames.

To reproduce the isolation locally use the staged `cross-engine/route-hitches` directory alongside `draw-shared`. The Node commands use the testbed Playwright installation and run one after another. Use fresh result names to preserve the original inputs. The harness binds only to loopback.

```powershell
$env:DIAG = '{"shadow":2800}'
node run.mjs repeat-on forest prepared-pair
node run.mjs repeat-off forest prepared-pair "&nopipelinekeys"
node run.mjs repeat-off2 forest prepared-pair "&nopipelinekeys"
node run.mjs repeat-on2 mission prepared-pair
node run.mjs repeat-minus forest prepared-minus
node run.mjs repeat-full forest prepared
Remove-Item Env:DIAG
```

The first baseline pair used `runner-initial.mjs` and `observer-initial.js`. The early reproductions used the frame-based selector in `observer-frame.js`. The on/off series and the list controls use the final observer, which selects the three earlier requests by descriptor and verifies the injected delay. The workaround is tested with normal compile behavior. Only the separate desktop recording session used `recordpipelines=fresh&nocompileskip` to capture fallback coverage. In a new build, use the [engine preparation tool](../misc/webgpu_scripts/prepare-startup.py) with representative coverage. Re-record after shader, template or project changes.
