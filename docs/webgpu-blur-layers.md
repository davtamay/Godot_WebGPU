# Forward+ blur layers and the workstation benchmark

[Implementation](../servers/rendering/renderer_rd/effects/ss_effects.cpp) · [SSAO shader](../servers/rendering/renderer_rd/shaders/effects/ssao_blur.glsl) · [SSIL shader](../servers/rendering/renderer_rd/shaders/effects/ssil_blur.glsl) · [Results](../misc/webgpu_scripts/checkpoints/blur-layers/results.json) · [Previous experiment](webgpu-gather-quality.md)

## What changed

**The batched blur saved 16.896 µs on identical inputs, with matching output at every pass.** Both builds sustained 60 updates per second in the controlled test. The optimization remains optional.

The opt-in project setting `rendering/environment/screen_space_effects/batch_blur_layers` groups the four independent layers of each edge-aware blur into a single compute dispatch. The renderer binds the existing four-layer view of the current eye. The shader uses the Z invocation index for the layer in sampled reads, integer reads and storage writes. The next blur pass still waits for the previous writes and swaps the source and destination. Very Low keeps its two original single-layer dispatches. No layer from another eye is included.

The default is off. Enable it before export so the baked shader declarations and the runtime views agree. This is a shared Forward+ setting. The performance evidence here covers the WebGPU export only. It requires no game code, new buffers, image allocations or changes to blur radius, precision, sampling, pass count or resolution. The earlier history and gather experiments stayed off in both arms.

Stormbreak High uses two SSAO and four SSIL blur passes at 404 × 163 per layer. Each dispatch grid originally had 51 × 21 × 1 groups. Changing to 51 × 21 × 4 cuts the number of dispatches from 24 to six, with the same total of 25,704 workgroups. That removes 18 dispatch commands and their per-layer binding and push-constant setup. It also gives the GPU more work in each dispatch. The timings do not isolate a particular hardware mechanism.

## Experiment design

This run used Windows, Chrome 159 headless and an NVIDIA RTX 5080. Stormbreak ran the Showcase profile at High with native resolution, a 1614 × 650 canvas and 4× MSAA. The initial profile sampled 236 frames using timestamp pairs on native passes, without splitting them. The laboratory averaged 0.938 ms in the groups containing screen-space effects and volumetric fog, 0.808 ms in opaque rendering, 0.630 ms in shadows and 0.588 ms in the normals prepass. Pass membership can change with frame scheduling. These measurements motivated investigating the repeated work inside the first group.

The paired builds share the JavaScript loader, release WebAssembly module and all 2,979 exported content entries. The binaries report the parent revision `d336636ca7`. The measured engine diff is saved in the evidence. The disabled blur shader payloads match the previous export byte for byte. After excluding stale shader cache entries and aligning unrelated scene shader caches, pack differences are confined to the project setting and the two blur programs. Their combined cache payload grew by 560 bytes. The harness retains the directory label `fused` for the batched arm.

### Frozen GPU replay

Eight real inputs came from the previous checkpoint's forest, two lab positions and extraction captures in each of two runs. Regenerating the gather outputs reproduced all 96 stored input hashes. Each comparison uses the exact same occlusion, HDR lighting and edge maps. The new exports supplied the actual WGSL, sampler, texture formats, active push constants, layer ranges and dispatch dimensions.

For each input the verifier compares all four layers after every one of six passes. All 192 resulting layer images, totaling 84,290,560 bytes, matched exactly. Each comparison initialized destinations with different values. Additional cases included 1 × 1, narrow, odd and workgroup-boundary dimensions and both four-layer ranges of an eight-layer texture. The other view retained its sentinel bytes. A deliberately omitted fourth layer failed the comparison as expected.

Each timing interval contains 64 repetitions of the selected blur sequence on warm data. Replay uses an immutable first input so repeated sequences cannot consume an earlier repetition's output. Every block times ABBA or BAAB. There are 24 measured blocks per input after warmup and 192 per order. The second order reverses the input sequence and first arm. The control dispatches stock on both sides. Uploads, compilation, parity checks, readback and presentation are outside the GPU intervals.

| Scope | Stock µs | Batched µs | Median paired saving µs |
|---|---:|---:|---:|
| All six blur passes | 34.304 | 17.408 | 16.896 |
| SSAO only | 10.752 | 5.632 | 5.120 |
| SSIL only | 23.040 | 11.776 | 11.264 |
| Stock control | 34.304 | 34.304 | 0.000 |

Both orders produced the same medians. All 384 combined blocks favored batching. These are separate measurements whose medians need not sum. The browser timestamp increment was 65.536 µs, so timing batches of passes was necessary. A block averages 128 repetitions per arm, giving a 0.512 µs measurement step. The 49.3% saving applies to these blur passes. Avoid scaling it to the whole frame.

## Separating engine work and browser scheduling

Empty-page and WebGPU-clear probes measured roughly 18–19 ms between Chrome callbacks in this session. Neither disabling GPU vsync nor removing the browser frame limit produced a stable 60 Hz clock. In the previous session the same empty-page control was near 31.25 ms. A message loop reached 60 Hz with thousands of idle callbacks per draw. Browser timers and worker sleeps showed uneven pacing.

The controlled harness uses a loopback-only event stream from a Python monotonic timer. It schedules up to one batch of game callbacks per 60 Hz tick, ignores stale bursts and supplies the actual current browser time. It does not synthesize elapsed time or change the engine cap. A separate observer uses the browser's original animation callback. This is a benchmark-only scheduling substitution and is never shipped. Treat these runs as an engine workload at 60 Hz. They cannot measure how many frames the display presented.

## Full controlled routes

All four runs ended at extraction with six rescues and no wait for streamed content. The table excludes warmup. Game rate counts callbacks that acquired a canvas texture. Native rate counts the browser's independent animation callbacks. Callback duration measures elapsed main-thread work and waits until return. It excludes subsequent asynchronous GPU execution.

| Order | Game Hz | Native Hz | Median callback ms | p95 callback ms | Intervals over 33 ms |
|---|---:|---:|---:|---:|---:|
| Stock 1 | 59.97 | 54.84 | 6.125 | 9.530 | 0 |
| Batched 1 | 59.97 | 54.66 | 6.515 | 11.005 | 0 |
| Batched 2 | 60.00 | 54.91 | 6.035 | 9.420 | 0 |
| Stock 2 | 59.98 | 54.85 | 6.275 | 9.980 | 0 |

Both builds could sustain this load near the game's 60 Hz cap. Median callback time increased by 0.390 ms in the first pair and decreased by 0.240 ms in the reverse pair. These results do not establish a CPU speedup, a higher displayed frame rate or a fix for the S25 outdoor sprint hitch. No phone was accessed.

## Normal browser scheduling

Two additional full routes retained the native browser callback scheduler. They used GPU timestamps on the existing passes of 236 stock frames and 235 candidate frames. No pass was skipped in those samples. The table reports means in milliseconds. Effects includes the compute passes containing SSAO, SSIL or volumetric fog. The GPU span runs from the first measured pass to the last and includes gaps between passes.

| Area | Stock effects | Batched effects | Stock GPU span | Batched GPU span |
|---|---:|---:|---:|---:|
| Forest | 0.348 | 0.318 | 1.201 | 1.203 |
| Laboratory | 0.379 | 0.319 | 1.305 | 1.223 |
| Extraction | 0.451 | 0.381 | 1.403 | 1.351 |

The effects group was cheaper in all three areas, but the forest GPU span was effectively unchanged. Global GPU clocks moved substantially. A partial sample of reported graphics clocks ranged from 1035 to 1500 MHz in the batched run and 757 to 1747 MHz in the stock run. Clock sampling began during the candidate laboratory phase. The earlier diagnostic also shows that absolute timings can change by multiples across sessions. The two native runs were sequential, with different states of the scene and GPU, and only one run per build. Use them for a directional check. Use the alternating frozen replay to quantify the isolated cost. Keep the option disabled by default until its benefit transfers to more adapters and workloads.

## Validation and replay

Engine commit `ba435741fe` is an opt-in candidate. Desktop builds used the Windows editor and a threaded WebGPU release template. The independent test scene exercises seven pairs of quality settings at odd dimensions, including changing the half-size setting. For the last twelve observed dispatches at each setting, the stock program used Z=1. Batching used Z=4 at Low through Ultra and Z=1 at Very Low. The fixture also bakes the wide AO kernel which the Showcase profile does not normally use. The wide AO replay matched all eight saved inputs and five synthetic cases byte for byte. The two-view texture check above covers slice addressing only. No headset or physical phone ran these tests.

From the repository root, the offline check is

```sh
python misc/webgpu_scripts/checkpoints/blur-layers/verify.py
```

The [verifier](../misc/webgpu_scripts/checkpoints/blur-layers/verify.py) checks the source diff, export identities, recorded WebGPU descriptors, exact output comparisons, deliberate missing-layer control, paired raw timing blocks and route traces against [the saved summary](../misc/webgpu_scripts/checkpoints/blur-layers/results.json). The evidence ZIP next to it contains the test scripts and reports. It excludes executables, game assets and raw textures. The local per-light workspace retains those inputs in `cross-engine/workstation-cadence`. Use its CHECKPOINT.md for the command sequence. Scripts that generate exports use workstation-specific paths.
