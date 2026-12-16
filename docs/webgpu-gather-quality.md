# WebGPU gather quality in Forward+

[Engine code](../servers/rendering/renderer_rd/effects/ss_effects.cpp) · [Verified results](../misc/webgpu_scripts/checkpoints/gather-quality/results.json) · [Earlier history-copy experiment](webgpu-ssil-history.md)

**Keep this opt-in.** Specializing the non-adaptive ambient occlusion and indirect lighting gathers saved 4.608 µs combined on frozen workstation inputs. That is about 6.2% of these two operations, or 0.0046 ms per frame. The desktop result gives no basis for a phone speedup or a general comparison with another engine.

## Engine behavior

Enable `rendering/environment/screen_space_effects/specialize_gather_quality` before export. The default is off. In [SSAO](../servers/rendering/renderer_rd/shaders/effects/ssao.glsl) and [SSIL](../servers/rendering/renderer_rd/shaders/effects/ssil.glsl), the selected quality determines the loop bound and several conditional branches. With the setting enabled, the editor bakes one specialization constant into the normal gather of each effect. WebGPU passes the current quality index at pipeline creation, so the compiler can simplify these branches. The timing experiment isolates the quality override. It cannot tell us which machine instructions the compiler removed.

Each effect caches its pipelines independently on first use. Very Low and Low share the three-pair gather. Medium uses five pairs and High uses twelve. The original Very Low slice selection stays in place. Ultra still uses the existing base and adaptive shaders. The default override value of −1 preserves the push-constant path for other backends and when an override is absent. Selecting a new quality can incur first-use compilation. No new texture, binding, dispatch or per-frame upload is needed.

## Why these operations

A prior workstation profile grouped several effects into one expensive compute pass. A diagnostic capture of the original stock export recorded 853 selected passes at 1614 × 650. For two out of three samples it split the command stream at shader changes and measured the groups with GPU timestamps. SSIL gather averaged 67.4 µs in the forest and 61.7 µs in the lab. SSAO gather averaged 30.7 and 37.8 µs in sampled passes that included it. The split changes scheduling and timestamps were quantized. Use those numbers to pick work for isolation only.

Moving the shared sample pattern into a uniform buffer gave little benefit. Unrolling the complete loop produced a byte difference on one extraction output in the prototype. Neither change is in the engine. Supplying the existing quality at pipeline creation gave a repeatable saving without changing the sampling pattern.

## Frozen comparison

Windows, NVIDIA RTX 5080, Chrome 159, Stormbreak High Showcase, native scale and 4× MSAA. Stormbreak High uses quality index 1 for each gather, the engine's Medium setting. The settings for shadows, blur, temporal history, normals, and depth stay the same. The previous SSIL history experiment stayed off in both arms. The builds report parent `5b0839e6a2` and share one release WebAssembly module and loader. After removing stale shader cache entries and aligning unrelated scene shader cache data, the 2,979 content entries match. The only differences are the project setting and the two shader caches. The stock gather payloads match the preceding export byte for byte. The two new cache payloads together grew by 144 bytes.

The capture saved a forest frame, two lab frames and an extraction frame from each build. For every one of these eight inputs, the replay ran **both exported shaders** on the identical four-level depth array, full-resolution normal map, six-level HDR history, projection, rotation constants, push constants and sampler settings. Each effect dispatched four 51 × 21 workgroup grids. The two builds can reach slightly different gameplay states, so the comparison is always within the same frozen input.

All 96 output images matched byte for byte across 33,716,224 bytes. Each input produced four RGBA8 occlusion images, four RGBA16F indirect lighting images and four R32F edge maps. Output buffers were filled differently before each arm. The same checks passed with quality indices 0 and 2 substituted into both arms and with the override omitted. Those substitutions exercise the shader on the existing inputs. Gameplay used the High preset throughout. A deliberately wrong push constant changed the stock output. The specialized path kept the requested quality and the fallback followed the changed push constant.

## Workstation timings

Each order contains 192 paired blocks per scope, with 24 blocks per input. Each block alternates ABBA or BAAB with 64 passes per timestamp interval. The second session reverses input and initial engine order. A separate stock-versus-stock session measures timing noise. GPU times exclude startup, readback and presentation.

| Scope | Stock µs, forward / reverse | Specialized µs, forward / reverse | Median paired saving µs |
|---|---:|---:|---:|
| Both gathers | 73.728 / 74.240 | 69.376 / 69.376 | 4.608 / 4.608 |
| SSAO | 21.504 / 21.504 | 19.968 / 19.968 | 2.048 / 2.048 |
| SSIL | 51.456 / 51.456 | 49.408 / 49.664 | 2.048 / 2.048 |
| Both, stock control | 75.520 | 75.520 | 0.000 |

All 384 combined blocks favored specialization. Median savings on individual frames ranged from 4.096 to 5.120 µs. The paired median is calculated from each block's difference. Independently timed medians need not add up. This replay measures repeated gather workloads on warm data, without other game passes interleaved.

## Gameplay and runtime behavior

The uninstrumented game ran stock, specialized, specialized, then stock. All four runs used 1614 × 650 at native scale, 4× MSAA, High Showcase, six rescues, the extraction endpoint and zero content waits. The table uses engine main-loop intervals in ms. Route means weight the forest, lab and extraction by their frame counts within each run. Warmup is excluded.

| Phase | Stock 1 | Specialized 1 | Specialized 2 | Stock 2 |
|---|---:|---:|---:|---:|
| Route | 31.467 | 31.350 | 31.283 | 31.283 |
| Forest | 31.507 | 31.558 | 31.352 | 31.352 |
| Laboratory | 31.493 | 31.251 | 31.250 | 31.251 |
| Extraction | 31.375 | 31.246 | 31.249 | 31.245 |
| Route frames over 50 ms | 13 | 6 | 2 | 2 |

The first pair saved 0.117 ms per frame. The second pair lost 0.0004 ms. The first stock run had the most long intervals, and their count also fell on the second stock run. This does not establish a gameplay speedup or an improvement to sprint stutter.

A standalone test scene using the same WebAssembly module exercised seven changes of SSAO and SSIL quality, with the effects moving in opposite directions. At each step the final 16 dispatches used the expected constants. Each effect reused three pipeline identities across the four fixed quality settings. Ultra used two different pipelines per effect without overrides. No WebGPU errors were recorded.

## Browser timing control

The earlier SSIL run averaged roughly 18 ms. In this session even an empty visible page in headless Chrome received animation callbacks roughly 31.25 ms apart. A separate diagnostic in the forest measured these median wall-time intervals with a lightweight animation callback and canvas acquisition counter.

| Sample | Callback interval (ms) | Browser frames | Canvas acquisitions | Median application callback (ms) |
|---|---:|---:|---:|---:|
| Empty before | 31.248 | 95 | 0 | — |
| Stock | 31.267 | 191 | 191 | 7.125 |
| Specialized | 31.237 | 193 | 193 | 7.485 |
| Empty after | 31.275 | 101 | 0 | — |

Both arms acquired a canvas texture as often as the browser delivered a callback. This identifies a roughly 32 Hz scheduling ceiling in this test session. The callback duration excludes asynchronous GPU execution. These counts cannot establish physical display presentation, the source of the browser's cadence, or the cause of individual long frames. A future throughput comparison should measure the empty page before starting, use a stable refresh rate with headroom, and keep GPU timestamps separate from capped gameplay results. No device run is required for that check.

## Reproduction

The engine change is `4bcc66cfcd` on `codex/forward-plus-light-reads`. The [offline verifier](../misc/webgpu_scripts/checkpoints/gather-quality/verify.py) checks the archive and recomputes [the summary](../misc/webgpu_scripts/checkpoints/gather-quality/results.json). From the repository root run

```sh
python misc/webgpu_scripts/checkpoints/gather-quality/verify.py
```

The adjacent evidence archive contains the measured source diff, shader captures, paired raw timings, route data, browser control, quality-switch fixture and local scripts. It excludes game assets, raw texture binaries and executables. The raw inputs remain in the workstation checkpoint directory `cross-engine/msaa-bandwidth` under the per-light workspace. The harness uses `fused` as its second-arm directory name inherited from the earlier test. In this checkpoint it always means gather specialization. The archived scripts use workstation paths. To collect new data, build the editor and release template from the same revision, stage and align the exports in a fresh directory, then run capture, replay, reverse, control and normal gameplay separately. Compare future GPU measurements within a session.
