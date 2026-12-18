# Claude handoff for Godot WebGPU on December 18, 2026

**Start with the unexplained 84.055 ms forest frame.** Capture and attribute one naturally occurring late frame before changing the renderer. Work on the workstation. The user wants engine fixes that preserve features, image quality, gameplay and WebXR potential. Stormbreak and the other games are benchmarks only. No phone tests, SSH, ADB or further requests for manual runs. No release promotion or changes to gate rules.

## Where to start

- Use `davtamay/Godot_WebGPU`, branch `codex/forward-plus-light-reads`. The existing Windows worktree is `C:/ws/xr/engine/Godot_WebGPU_empty_spotlights`. Check `git status -sb` and `git log -3 --oneline` before editing. A different Godot worktree may be on a different branch. Preserve unrelated changes.
- The branch descends from `a1f9af5db3` (remote `webgpu-stack`, patch 393). It contains experiments, evidence and fixes. The local branch named `webgpu-stack` on this PC is stale. Do not use it for a baseline. The release boundary check in `misc/webgpu_scripts/check-stack.sh` rejects the shared depth shader and earlier experiments. The current branch is for research. Extract and review individual changes before considering release.
- The latest engine commit is `46902ab5be`. Its test checkpoint is `8dd36ba212`. The built Windows Vulkan editor and WebGPU release template in `bin/` match that engine commit. A fresh checkout needs a build. Keep the editor, template, pack and shader caches paired.
- On this PC, `C:/Users/davta/work/perlight-20261214/HANDOFF.md` is the local investigation index. Let `X` denote the sibling directory `C:/Users/davta/work/perlight-20261214/cross-engine`. Raw artifacts and exported games live there. The tracked [checkpoints](../misc/webgpu_scripts/checkpoints/) contain scripts, results, checksums and most receipts. They exclude the large game assets and full GPU dumps. Treat saved reports as read-only. Copy the harness to a new sibling directory before running it.
- Use PowerShell, Python 3, `C:/ws/tools/nodejs/node.exe`, local Chrome and Playwright from `C:/ws/xr/testbed/package.json`. The scripted benchmarks bind to loopback. The mobile user agent selects a test configuration on the RTX 5080. It cannot reproduce phone hardware.

## What is established

| Question | Result and evidence |
| --- | --- |
| What fixed the lighting instability? | [Depth validation](webgpu-depth-mip-validation.md) and [shader](../servers/rendering/renderer_rd/shaders/effects/ss_effects_downsample.glsl). Competing writes and out-of-range workgroup reads affected the last two depth reductions. With the fix, repeated runs matched on 164 WebGPU outputs and 96 Vulkan viewport frames. D3D12 covered the shader only. Six cumulative FP32 outliers reproduced from their rounded inputs. No median regression in the isolated tests. This finding is independent of frame pacing. |
| Should we enable gather batching? | **Leave it off.** [SSIL gather](webgpu-ssil-gather-layers.md), `8f5aae8dba`, saved 7.68–8.19 µs for the gather. Full gameplay averaged 18.448 ms off and 18.417 ms on. The single 84.055 ms frame was in the first enabled forest run before the depth fix. The other enabled run peaked at 22.875 ms. Eight later checks recorded browser callback gaps under 24 ms. They measured a different signal. There is no causal link yet. |
| Is this the old S25 hitch? | Unknown. [Route hitches](webgpu-route-hitches.md) documents a 1,143.709 ms handset interval with insufficient per-frame detail. On desktop, deliberately delaying earlier pipelines exposed a covered startup hold tied to two late pipeline requests. Recording both keys avoided that hold. A forced delay is a sensitivity check. It cannot establish the cause of the 84 ms frame. |
| Does the laboratory always have the same bottleneck? | [Throughput controls](webgpu-throughput-control.md) found that an identical texture and buffer workload slowed alongside game spans even when pure arithmetic stayed flat. All 209 spans reconciled. [Compute ranges](webgpu-compute-ranges.md) measured repeated work at warm inputs. Treat the slowdowns and isolated pass costs separately. |
| Does PlayCanvas run twice as fast? | No universal ratio is supported. Use [calibrated lighting](webgpu-sun-math.md), [material chain](webgpu-material-chain.md) and [resolution](webgpu-resolution-cost.md). The calibrated sun-only opaque gap was 6.4 µs on that workstation scene. [Light reads](webgpu-forward-plus-light-reads.md) recovered about 61% of the matched 64-light gap and only 9% at two lights. [Sparse rows](webgpu-forward-plus-dirty-light-rows.md) cut upload bytes, but the ordinary buffer path won both S25 gameplay orders. Keep it as the default. |
| What should stay separate? | [Motion outputs and subsurface depth](webgpu-forward-motion.md) are correctness fixes. [Export and WebXR](webgpu-webxr-export-efficiency.md) covers delivery and allocation improvements. [Transfer changes](webgpu-transfer-cost.md) missed parity or repeatability. [Metadata stress](webgpu-instance-metadata-stress.md), [lighting inputs](webgpu-specular-inputs.md) and [lab draw cost](webgpu-lab-draw-cost.md) bound the value of those paths. Preserve existing defaults. No new lighting, shader precision, resolution or effect cuts. |

## Next experiment

1. **Establish what can be recovered.** Read `X/ssil-gather-layers/gameplay.json`, `forest.json` and `CHECKPOINT.md`. The route summary provides the maximum, not a time-aligned trace. Look for any raw trace from that same run before recapturing. Do not join different sessions by route second. Use `X/route-hitches/observe.js`, `run.mjs` and `X/throughput-control/capture.js`, `details.py` as references. Check how each changes timing before combining them.
2. **Preserve the original comparison.** The untouched game exports are `X/ssil-gather-layers/stock` and `layered`. Verify `manifest.json` before use. Those are pre-depth-fix builds. `X/depth-mip-validation/local` is a small regression fixture, not the game. For a current game comparison use a fresh staging copy of `C:/Users/davta/work/perlight-20261214/codex-omni/gameplay/source` and adapt `X/ssil-gather-layers/stage.py` in a new sibling directory. Use fresh caches for each export, label every arm by actual hashes and re-record pipeline coverage after any build changes. Compare only one variable per pair.
3. **Measure the probe first.** Reuse `gameplay.mjs` and `harness.mjs` with Chrome at 1614 × 650, High Showcase, scale 1 and 4× MSAA, query `?touch&quick&fidelity=high&gameplaypair`. Match cold and warm conditions. Run uninstrumented controls in balanced order. Verify six rescues, zero content waits and unchanged settings. A diagnostic that creates stalls cannot establish natural frequency.
4. **Capture a single timeline.** Keep a bounded rolling record with a few seconds before and after a game interval over 50 ms. Label phase, visibility, preparation cover, pipeline request and completion, engine frame ID, animation callback, CPU encode and submit, GPU timestamps where supported and actual browser presentation events when exposed. Correlate clocks and frame IDs explicitly. Avoid per-frame synchronous readback, queue waits, console logging and recording the screen. Drain data after the trigger. A callback, canvas acquisition and queue completion are different from display presentation. Identify missing signals honestly.
5. **Decide from the capture.** Separate an absent submission, CPU work or scheduling, a pipeline hold, a busy queue, long GPU execution and compositor delay. If there is no reproduction, report exposure and measured overhead, save the trigger and stop short of assigning a cause. If reproduced, isolate the largest contributor and validate a single engine change with reversed order, stock controls, exact output checks and gameplay. Keep startup and steady-state results separate.
6. Save a local checkpoint with hashes, commands, raw artifact paths, failures and next action. Do not overwrite old evidence or push to the release branch. No game changes. Avoid claiming a speedup from a microbenchmark alone.

## Quick checks

Run from the engine worktree. The archive verifiers audit saved evidence. The GPU test compiles the current shader and uses a local device.

```powershell
python -B misc/webgpu_scripts/checkpoints/depth-mip-validation/verify.py
python -B misc/webgpu_scripts/checkpoints/depth-mip-validation/test-shader.py --godot bin/godot.windows.editor.x86_64.console.exe
python -B misc/webgpu_scripts/checkpoints/ssil-gather-layers/verify.py
python -B misc/webgpu_scripts/checkpoints/throughput-control/details.py
python -B misc/webgpu_scripts/checkpoints/route-hitches/verify.py
```

For a fresh build in a configured Emscripten shell, the workstation used these SCons options.

```powershell
scons platform=windows target=editor accesskit=no d3d12=no
scons platform=web target=template_release threads=yes webgpu=yes use_closure_compiler=yes production=yes optimize=size_extra lto=none
```
