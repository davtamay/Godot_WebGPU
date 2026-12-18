# Repairing competing depth writes in Forward+

**Local engine fix `46902ab5be`** corrects the depth pyramid used by SSAO and SSIL. Repeated images are now stable on the workstation. This is a rendering correctness change. It does not establish the cause of the separate forest frame hitch.

## What was wrong

For the third depth reduction, the shader compared the Y offset modulo eight to itself. Four invocations per layer could write one output, and some could index past the end of the workgroup's 8 × 8 array. The optional fourth reduction also had competing writers across workgroups. These defects were first isolated in the [SSIL gather checks](webgpu-ssil-gather-layers.md).

The [corrected shader](../servers/rendering/renderer_rd/shaders/effects/ss_effects_downsample.glsl) selects the first two lanes in each axis, one for each deinterleaved layer. For the last optional level only the upper-left workgroup in each 2 × 2 block writes its average. This preserves the existing single-sample shortcut, now with a deterministic source. No quality setting, sampling budget, output size or feature changed. Values previously decided by a race can change.

## Depth reference

On one Windows workstation with an RTX 5080, the probes used the original and corrected GLSL on Vulkan and D3D12 and the actual translated WGSL on Chrome WebGPU. Vulkan used this fork. D3D12 used a local rendering device in the installed Godot 4.7.1 editor to compile and execute both shader versions. Only the shader was exercised on D3D12.

Each backend processed 7,606,680 depth samples per arm. The 36 cases crossed six sizes from 32 × 32 to 1614 × 650, including odd dimensions and partial tiles, with perspective and orthographic projections and the three affected layouts. The CPU model computes the four depth planes, reduces each independent 2 × 2 neighborhood using nearest-depth weights and selects the upper-left source for the optional level. It does not model the shader's thread selection.

| Backend | Stock outside cumulative tolerance | Corrected outside cumulative tolerance | Incorrect upper-left copies, before → after |
| --- | ---: | ---: | ---: |
| Vulkan | 51,716 | 0 | 8,058 → 0 |
| D3D12 | 56,646 | 0 | 8,408 → 0 |
| WebGPU | 53,945 | 6 | 8,747 → 0 |

All three finer levels matched between arms byte for byte. No sentinel values survived. The original errors occurred only at the third and fourth reductions. Absolute tolerances are scaled by the distance between successive representable values (ULPs) at each reference depth. R16F uses 1.01 ULP to allow store truncation and internal rounding. WebGPU R32F uses 8 ULP.

**Six WebGPU values remain above the initial double-precision threshold.** These repeat a single orthographic input neighborhood at layer 1, row 5, column 12 across three sizes and two modes. The observed depth was 2.6443190575 versus 2.6443218072 in double precision. Recomputing from the four preceding FP32 values exactly reproduced the GPU result in single precision. An independent double-precision check fed the actual prior plane at every reduction. All WebGPU reductions passed this check with a worst error of 3.29 ULP. The six cumulative differences remain in the results.

## Real renderer checks

The same small scene ran twice per build with the original shader, the isolated correction and a fresh editor and Web template built from the local engine commit. All runs used Forward+ at 513 × 337. Gather batching, batched blur and specialization were off. The 32 transitions cover SSAO alone, SSIL alone and both together at Very Low, Medium, High and Ultra, including opposite half-size settings. Each setting ran for 14 frames.

| Repeated output | Comparisons | Stock differences | Corrected differences |
| --- | ---: | ---: | ---: |
| WebGPU depth arrays | 68 | 20 | 0 |
| WebGPU final SSAO | 48 | 0 | 0 |
| WebGPU final SSIL | 48 | 18 | 0 |
| Vulkan viewport | 96 | 10 | 0 |

The WebGPU readbacks cover effect frames 1 and 14 and the High/Ultra depth arrays at frame 14. Vulkan captures the viewport on frames 1, 13 and 14. The rebuilt engine matched the isolated correction throughout. All 48 SSAO images also matched stock.

## Isolated WebGPU cost

At 1614 × 650, the median paired saving was 0 µs for full and half size and 0.512 µs for mixed size. The mixed run favored the correction in 23 of 24 blocks. Each measurement repeated one dispatch 64 times on frozen synthetic perspective depth. Order alternated between ABBA and BAAB. The eight interleaved stock controls per mode had zero median differences. The smallest nonzero paired step is 0.512 µs. This is consistent with no measurable median regression on these inputs. No gameplay FPS, S25, headset or other GPU vendor result is implied.

## Recheck

From the engine root, the first command audits the [recorded evidence](../misc/webgpu_scripts/checkpoints/depth-mip-validation/evidence.zip) and [summary](../misc/webgpu_scripts/checkpoints/depth-mip-validation/results.json). The second compiles the checked-out shader in a temporary project and compares 304,496 samples against an independent standard-library reference. It needs a real GPU and an editor executable. Use `--driver d3d12` with a compatible editor for a D3D12 run. The live test rejected the original shader.

```powershell
python -B misc/webgpu_scripts/checkpoints/depth-mip-validation/verify.py
python -B misc/webgpu_scripts/checkpoints/depth-mip-validation/test-shader.py --godot bin/godot.windows.editor.x86_64.console.exe
```

**Release status.** This experimental branch is outside the clean WebGPU stack. The patch-boundary check rejects changes to the shared downsampling shader and also reports earlier experiments. Its rules are unchanged. Review this as a standalone shared Godot fix before release integration. No push was made.
