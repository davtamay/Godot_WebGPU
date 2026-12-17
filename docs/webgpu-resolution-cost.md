# The WebGPU base rendering gap by resolution

**The gap grows with the area shaded by the opaque fragment shader.** On the RTX 5080, the sun-only difference was 6.29–6.41 µs per million covered pixels. Changing resolution by 16× in pixel count raised the difference from about 1 to 17 µs. The empty and flat controls showed no corresponding Godot penalty. The measured gap is about 0.008 ms for the reference frame. This cannot by itself explain a multi-millisecond gameplay hitch.

![Sun-only opaque pass differences by covered pixels](../misc/webgpu_scripts/checkpoints/resolution/resolution.svg)

## Where the time goes

Each gap is Godot minus PlayCanvas in paired GPU microseconds. A negative value favors Godot. Godot uses its existing opt-in single-sun and texture paths here, before the new experiment below. Native renderer times and within-round differences are separate medians. Two values give forward / reverse test order.

| Resolution | Covered pixels | Godot | PlayCanvas | Native gap | Gap with Godot equations | Flat gap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 745 × 300 | 164,675 | 2.304 | 1.408 | 0.960 / 1.024 | 0.768 | 0.000 |
| 1490 × 600 | 659,428 | 9.216 | 4.864 | 4.352 | 3.328 / 3.072 | 0.000 |
| 2235 × 900 | 1,483,186 | 20.480 | 11.264 | 9.344 / 9.472 | 6.656 | -0.512 / -0.768 |
| 2980 × 1200 | 2,636,318 | 36.608 | 19.712 | 16.896 / 16.640 | 11.520 | -1.536 / -1.280 |
| 2118 × 853 (held out) | 1,331,726 | 18.432 | 9.984 / 10.240 | 8.448 / 8.192 | 6.400 / 6.144 | -0.256 / -0.384 |

At 2118 × 853, changing PlayCanvas to use Godot's lighting equations cost about 2 µs. The remaining 6.14–6.40 µs depends on more than the lighting formulas. The original Godot draw took about 8.70 µs longer with the native fragment shader than with the flat one. Standard PlayCanvas in this particular scene was already close to its flat time. Both engines still drew the same scene when timed flat. The native draw-count difference was present in both tests.

## Independent prediction

A straight line was fit to the paired native gap using the first four resolutions. The fitted variable was the number of covered pixels. The last column is observed minus predicted time at the original size.

| Points | µs per million covered pixels | Intercept (µs) | R² | Held-out gap (µs) | Held-out residual (µs) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 0 | 6.406 / 6.293 | -0.029 / 0.094 | 0.9997 / 0.9998 | 8.448 / 8.192 | -0.054 / -0.283 |
| 4 | 7.422 / 7.383 | 0.395 / 0.475 | 0.9991 / 0.9993 | 10.496 | 0.217 / 0.189 |
| 14 | 3.905 | 0.645 | 0.9931 | 6.656 | 0.810 |

With no points the slope using Godot's equations in PlayCanvas was 4.29–4.34 µs per million covered pixels. The data identify a large area-dependent cost even with the directional calculation matched. With 14 local lights the clustering algorithms change how many candidates each fragment visits. At the reference size Godot checks about 1.57 point lights per covered pixel and PlayCanvas checks 3.31. Both classify about 0.69 as in range. The slope changes with this workload.

## Fixed-size control

The independent scissor test held the render target, viewport, depth prepass, draws and camera at 2118 × 853 and limited writes to a central strip of the original scene. Every timed region was checked against the corresponding native and flat images inside the strip and the clear value elsewhere. There were 24 warmup rounds and 48 measured rounds of 24 modes in each order.

| Scissor width | Covered pixels | Native gap | Gap with Godot equations | Flat gap |
| --- | ---: | ---: | ---: | ---: |
| 264 | 175,032 | 0.768 | 0.512 | -0.256 |
| 530 | 351,390 | 1.536 | 1.280 | 0.000 |
| 1060 | 702,554 | 3.584 / 3.712 | 3.072 | -0.768 |
| 2118 | 1,331,726 | 8.448 / 8.192 | 6.400 | -0.256 |

The reduction with scissoring rules out framebuffer dimensions alone as the explanation. The central strips contain different mixtures of geometry, so their slope is not interchangeable with the resolution sweep.

## Isolating shader work

At the original resolution, each diagnostic used the same frozen Godot frame and had to preserve every HDR byte. The experiment widened the existing flat unsigned instance-index varying to pass the exact flags, layer mask or both. It separately tested a single-iteration sun loop with the original eligibility checks. For this fixture only, the harness substituted white for three known white texture samples. Positive values are paired savings relative to the native shader in µs.

| Godot shader control | Sun alone | 4 local | 14 local |
| --- | ---: | ---: | ---: |
| Forward instance flags | 0.512 | 0.512 | 0.512 |
| Forward layer mask | 0.512 | 0.512 / 0.256 | 0.256 |
| Forward both | 1.536 | 1.280 | 1.280 |
| Substitute known white maps | 0.768 | 0.512 / 0.256 | -0.512 |
| White maps and both fields | 2.048 / 2.176 | 1.536 | 0.512 / 0.768 |
| Single loop iteration | 0.000 | 0.000 | 0.000 |
| Single iteration and both fields | 1.536 | 1.280 | 1.280 |
| All three changes | 2.048 | 1.536 | 0.512 |
| Absolute repeat difference | 0.000 / 0.256 | 0.128 / 0.256 | 0.000 / 0.256 |

Only the two-field variant was selected for an engine experiment. Replacing the white maps regressed at 14 lights, and it cannot generalize to real textures. Simplifying the directional loop made no measurable difference. These effects are not additive. The two-field measurement includes any compiler scheduling changes induced by the shader interface. It does not identify the latency of individual memory requests.

## Compiled engine change

Engine commit `8faebbcac1` adds a restart setting. The setting `rendering/lights_and_shadows/forward_plus/forward_instance_metadata` defaults to false. When enabled, the Forward+ vertex shader uses the final instance index to read the flags and layer mask. It passes all three original unsigned integers to the fragment shader with flat interpolation at location 10. No precision or mask bits are discarded. The layer tests, lightmap flags, light baking checks, fade value, material evaluation and lighting equations are retained. The depth and unshaded paths keep the original scalar interface. The enabled path costs two additional varying components in shaded color passes. It is a Forward+ setting and can also affect opted-in non-WebGPU Forward+ builds. Only WebGPU was measured.

We rebuilt the Windows editor and production Web template and exported the same project twice. The packs use their own baked shaders and the same release WASM. The disabled shader pair was identical to the prior vertex and fragment sources. The enabled shader pair was captured from the actual WebGPU pipelines. In a separate session we compared both paths on the original 2118 × 853 frame at each light count, with four warmup rounds and 40 matched rounds per order. Each arm was also timed against its own repeat.

| Points | Disabled (µs) | Enabled (µs) | Paired saving (µs) | Paired reduction | Faster rounds |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 18.432 / 18.560 | 16.896 / 17.152 | 1.536 | 8.33% | 35 / 40 and 40 / 40 |
| 4 | 24.064 | 22.784 | 1.280 | 5.38% / 5.32% | 39 / 40 and 35 / 40 |
| 14 | 34.048 | 32.512 / 32.768 | 1.536 / 1.280 | 4.48% / 3.77% | 38 / 40 and 38 / 40 |

The sun-only result accounts for roughly 18% of the earlier native gap in this fixture. The compiled comparison uses separate sessions from the PlayCanvas comparison. A 1.536 µs saving is about 0.0015 ms per opaque pass. Moving the two fields addresses part of the cost. The rest of the gap remains unresolved.

The paired feature checks include all geometry excluded by the sun mask, only one box excluded, no sun, a material map, a spotlight, a shadowed sun, a second sun, volumetric fog and a sky with SSAO and SSIL. The disabled and enabled HDR outputs matched byte for byte. The fully masked sun produced the no-sun image. The split mask produced a distinct image from both extremes. No full repository CI run was performed.

The [follow-up stress test](webgpu-instance-metadata-stress.md) found regressions on dense meshes and custom shaders with many varyings, including MultiMesh draws. Keep the setting off by default. Mobile devices, multiview, transparent surfaces and other drivers still need separate validation.

## Test design

The workstation used an RTX 5080, Chrome 159.0.8154.59 and the threaded WebGPU Forward+ release from the [calibrated light-read experiment](webgpu-sun-light-reads.md). The baseline here uses both existing experimental switches, single-directional specialization and full-precision texture reads. Their defaults are unchanged. All tests use one unshadowed sun. The two local-light cases retain the first four or 14 entries from the previous fixture without moving or resizing them.

* Each renderer used its own native WebGPU pipelines. The floor and two boxes occupied the same pixels, with 26 triangles, two Godot draws or three PlayCanvas draws, one HDR RGBA16F color attachment and the original loaded depth prepass. The recorded geometry, bindings, shaders and depth were frozen for timing.
* The harness compares full flat coverage and an independent common shader image across engines at each size. It checks decoded light positions, inverse ranges, colors, candidate visits and radius tests outside timing. The renderers use different coordinate spaces, light packing, clustering, material handling and output processing. Candidate counts need not agree. The native images of two different engines are not used as each other's reference.
* Every native redraw matched its own original HDR bytes. A control switched the two high-frequency Godot light reads back to ordinary buffer reads on the same frame. The full-size reference also reproduced the earlier checkpoint's native images and light audit. Coverage checks use the actual number of pixels drawn. Counts can differ slightly from a simple multiple of the image area at polygon edges.
* Empty passes retain the color and depth attachment operations without drawing. The flat control retains the original draw calls, vertex shaders, pipeline layouts and depth state. Only the fragment entry body returns white immediately. The same-equations arm executes Godot's directional functions and the established Godot point-light equations inside PlayCanvas. Changing the color or equations is a diagnostic control confined to the recorder.
* Each resolution and light count has 10 warmup rounds followed by 30 paired rounds per order. The 10 modes rotate through all positions and periodically reverse. The second session reverses the workload sequence and arm ordering. GPU queries bracket batches of 512 passes at 745 × 300 and 256 elsewhere. Batching makes small differences measurable on the workstation's quantized clock.
* Subtract arms within a round before calculating medians. Individual columns can round differently. The linear fit uses four sizes at aspect ratio 149:60 and the actual number of covered pixels in millions. The original 2118 × 853 size is held out. The intercept extrapolates to zero pixels. It cannot measure CPU draw overhead.
* Replacing the fragment entry can change compiler optimization, interpolator traffic and the resource that limits throughput. A near-zero cost difference between a flat pass and a lit pass does not mean lighting is free. The measurements cannot distinguish instruction throughput, register use, caching or other hardware causes on their own.

The numbers apply to a warmed opaque GPU pass. They exclude frame scheduling, CPU submission time, light uploads, pipeline creation, loading, other render passes and presentation. They do not establish a game FPS change, mobile behavior or WebXR performance. The lower resolutions are measurement points only. No game quality or resolution settings were changed.

## Reproduction

Run the [offline verifier](../misc/webgpu_scripts/checkpoints/resolution/verify.py) from the engine checkout with Python 3.10 or later and assertions enabled. It recomputes the [results](../misc/webgpu_scripts/checkpoints/resolution/results.json) from the [evidence archive](../misc/webgpu_scripts/checkpoints/resolution/evidence.zip). The archive includes the recorded rows, controls, actual WGSL, script and release hashes, fixture and test scripts.

```text
python misc/webgpu_scripts/checkpoints/resolution/verify.py
# From the resolution directory of a separate extraction
python negative.py <repo>/misc/webgpu_scripts/checkpoints/resolution
python plot.py <repo>/misc/webgpu_scripts/checkpoints/resolution --check
node check.cjs
```

For live measurements preserve the original workstation layout, both prior sun-reads exports, testbed, renderer libraries, browser and Node environment. Keep the CPU and GPU free of other benchmarks. The previous build binaries and third-party dependencies remain external. The scripts write to the working directory, so use an independent copy.

```text
node size.mjs
node size.mjs --reverse
node factor.mjs
node factor.mjs --reverse
node area.mjs
node area.mjs --reverse
```

To repeat the compiled comparison use the archived `engine.patch` against `261f526df5` in a separate development checkout, or check out `8faebbcac1`. Update local paths to the checkout and testbed if necessary. Preserve the Web build settings and put the workstation Node installation first on PATH for Closure Compiler. The build manifest records the source diff against the pre-change checkout, so an already committed build will have a different base and patch hash.

```text
# In the engine repository, with the configured Emscripten environment
scons platform=windows target=editor accesskit=no d3d12=no
scons platform=web target=template_release threads=yes webgpu=yes use_closure_compiler=yes production=yes optimize=size_extra lto=none
# From the resolution workbench after the main sweep
python stage.py
node native.mjs
node native.mjs --reverse
node native.mjs --features
```
