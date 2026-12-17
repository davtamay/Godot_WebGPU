# Where the WebGPU single-sun pass spends its time

The WebGPU Forward+ engine now skips three kinds of unused work in qualifying views. In a controlled workstation test the change closed over half the sun-only gap to PlayCanvas. Godot still took about 8 µs more per opaque pass with one directional light and no point lights. The 64-point case improved by less than 1%.

## Which views benefit

This refines [single directional light specialization](webgpu-single-directional-light.md) under the existing restart setting `rendering/lights_and_shadows/forward_plus/specialize_single_directional_light`. The default remains off. Restart the project and re-export the Web build after opting in. Only temporary benchmark copies enabled the setting.

* The renderer still requires exactly one directional light and no clustered reflection probes or decals. It checks the current view after building the light and cluster buffers.
* It sets bit 14 of `packed_1` only when that directional light's uploaded shadow opacity is exactly zero, distance fog and both environment cubemap flags are clear, and no screen lighting effect is active. The independent SSR resolve layout bit has no effect here. This removes the unused directional shadow loop and unpacking from per-pixel lighting and lets the compiler eliminate inactive environment paths together.
* In that case only, bit 15 also skips the fragment point-light list walk when the cluster builder reports zero omni lights. A light outside the camera can still illuminate the scene. The engine uses the populated list count.
* The sun's direct lighting, layer and bake filters, ambient color, roughness limiting, material model and all active local lights are retained. The renderer can compile extra pipelines when a view crosses the eligibility boundaries.

The earlier Stormbreak High captures contained fog, sky reflections and screen effects. Those frames would keep the preceding single-light path. No new improvement is claimed for that route. No game source changed and no phone testing was used.

## Workstation comparison

Tested on a workstation with an RTX 5080 and Chrome 159.0.8154.59. Results are in GPU microseconds per warmed opaque pass. Each cell reports forward and reverse orders where they differed. Paired savings are the medians of within-round differences. Subtracting two column medians can give a different number.

| Point lights plus one sun | Previous Godot | Updated Godot | PlayCanvas standard | PlayCanvas with Godot point-light equations | Paired Godot saving | Paired gap to PlayCanvas standard |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 31.744 | 19.456 / 20.480 | 11.264 | 11.264 | 11.264 | 8.192 |
| 2 | 51.200 | 45.056 | 25.600 / 26.624 | 30.720 / 31.744 | 6.144 / 7.168 | 18.432 |
| 64 | 699.392 | 694.272 / 695.296 | 466.944 | 583.680 | 4.096 | 228.352 |

The new engine beat the previous binary in 96 of 96 rounds at both zero and two points, and 93 of 96 at 64. Paired reductions were 35.5–36.7%, 12.0–13.7% and about 0.6%. Relative to PlayCanvas with Godot's point-light equations, the updated path still took 13.312 µs longer at two and 111.616 µs longer at 64. Matching point-light math leaves the material, directional lighting, data layout and traversal specific to each engine.

The frozen fixture covers 1,331,726 pixels at 2118 × 853, with the same camera, floor, two boxes, white sun direction and intensity, 26 triangles, RGBA16F color and a loaded depth prepass. Both engines used the same point records and retained the established energy conventions of 0.15 for Godot and 0.35 for PlayCanvas. Flat coverage, per-pixel filtered point IDs and a shared reference shader matched across engines. The HDR check is against each renderer's own image. Godot's original, updated and control outputs agreed byte for byte at each count.

Each order used 48 rounds with six arms rotated through every position and mirrored every six rounds. Reversing also reversed load order and light counts. Each batch warmed once and timestamped 64 passes. A timestamp step is about 1.024 µs per pass. The `old` arm loaded the previous opt-in export. `current` cleared only bits 14 and 15 on the new module with all inputs frozen, saving 11.264, 7.168 and 7.168 µs respectively when the bits were restored. `withOmni` cleared only bit 15. Its median penalty was 3.584 / 3.072 µs without point lights and zero with them. The previous binary is the reference for the headline numbers.

## Why the two shortcuts are coupled

The diagnostic replay edited the previous translated fragment shader in memory. Each condition retained the same geometry, depth, descriptors and input data. We checked output for each variant. The table reports paired savings in µs. Negative values mean the variant took longer.

| Diagnostic on the prior binary | Sun only | Plus 2 | Plus 64 |
| --- | ---: | ---: | ---: |
| Limit the two directional loops to one iteration | 0 | 0 | 0 |
| Remove the empty point-light walk | 5.120 | n/a | n/a |
| Compile out inactive environment checks | 6.144 | 4.096 | −48.128 |
| Skip unused shadow setup and readback | 2.560 / 3.072 | 2.048 | −4.096 |
| Environment and shadow changes together | 7.680 / 8.192 | 7.168 | 4.096 |
| All three eligible changes together | 11.264 | n/a | n/a |

The 64-point case ruled out enabling the environment shortcut on its own. Changes to the surrounding code can affect the generated cost of the full shader. These measurements establish the interaction without identifying a particular compiler pass or a translation bug. Removing the entire sun, changing the BRDF energy compensation or forcing a flat color changed the HDR image. Those controls stay in the diagnostic harness. The production diff retains the original lighting equations.

## What still costs time

A separate test on the updated module captured the sun-only fixture in both orders. It compared four modes in both renderers, rotating eight timing positions for 64 rounds. The no-sun diagnostic removed the directional evaluation from the translated shader temporarily. Both engines then reproduced their own archived zero-light HDR image exactly. This altered lighting is only a measurement control.

| Mode | Godot µs | PlayCanvas µs | Paired gap µs |
| --- | ---: | ---: | ---: |
| Native with sun | 20.480 | 10.240 | 10.240 |
| Native without sun evaluation | 13.312 | 10.240 | 3.072 |
| Flat color | 10.240 | 10.240 | 0 |
| Identical analytical lighting control | 361.472 | 361.472 / 360.448 | 0 / 1.024 |

Within these runs, removing directional evaluation saved Godot 7.168 µs in both orders. PlayCanvas recorded no median change at this resolution. That does not establish a free lighting calculation. The flat control hit the same time on this GPU. The two experiments put the remaining native gap around 8–10 µs. Their absolute times differ by one or two timestamp steps. Use within-round comparisons for attribution.

The shared controls make geometry, depth and a general WebGPU submission penalty less promising explanations for this gap. The evidence points to the native material and directional evaluation. It does not resolve how much comes from the lighting equations, uniform access or compiler scheduling. The next useful test is to put the exact Godot directional material equations into the PlayCanvas control and hold the light direction, energy, albedo, specular response and roughness constant. Preserve zero, two and 64 point lights as controls. Any production change must still reproduce Godot's original HDR output.

## Correctness checks and scope

All 15 feature cases paired an enabled and a disabled export. Independent exports differed in generated scene node IDs, project settings and three baked shader files. To control for this, the feature harness kept the enabled pack's contents, including all 159 shader cache entries, and replaced only `project.binary` with the disabled export's version. The script verifies that this removes precisely one boolean setting. The differing independently baked bytes remain unexplained. Historical binary timings and same-module controls are reported separately above.

The compiled draw flags and HDR hashes verified selection for zero or two suns, decals, a reflection probe, fog, screen-space reflections, a sky with SSAO and SSIL, a shadowed sun, a spotlight, a texture, shadowed points, a layer mask and the plain sun. The two extra opacity cases used a shadow-enabled sun. Opacity 0.0005 retained the prior single-sun shader while exactly zero selected the new path. Both images matched the disabled configuration. Masking out the sun reproduced the no-sun image.

In a live run we toggled the sun, hid both points, restored them and hid the sun again. The five observed sets of flags at frames 50, 130, 210, 290 and 370 were 1, 13, 29, 13 and 1, after shifting `packed_1` right 11 bits and masking the low five bits. Each state reproduced its static reference. These checks cover opaque per-pixel rendering. Vertex-lit materials, lightmaps, multiview, motion-vector outputs, cold compilation cost, frame pacing and mobile GPU performance remain unmeasured. The Windows editor and production Web builds passed. Full CI was outside this workstation experiment.

## Reproduction

Run `python misc/webgpu_scripts/checkpoints/sun-cost/verify.py` with assertions enabled for the [recorded results](../misc/webgpu_scripts/checkpoints/sun-cost/results.json). This recomputes the tables from the [evidence archive](../misc/webgpu_scripts/checkpoints/sun-cost/evidence.zip) using the Python standard library. The archive contains the engine diff, manifests, hashes, scripts, fixture, shader substitutions, raw timings and build logs. From the extracted `sun-cost` folder, `python negative.py <checkpoint-directory>` checks seven deliberately corrupted inputs in memory.

For the live runs use the previous engine and export from the [single-sun checkpoint](webgpu-single-directional-light.md) in the adjacent `high-view` folder. The comparison fixture, launcher and dependencies use the same local workstation paths. The previous and current Web runtimes, PlayCanvas library, browser, toolchain and testbed are external to the archive. Run each test serially. These commands use the configured Emscripten environment with `C:/ws/tools/nodejs` first on PATH.

```text
# From the extracted sun-cost directory against the previous export
node scan.mjs
node scan.mjs --reverse
# From the engine checkout at d5dd08d79f
scons platform=windows target=editor accesskit=no d3d12=no
scons platform=web target=template_release threads=yes webgpu=yes use_closure_compiler=yes production=yes optimize=size_extra lto=none
# From sun-cost with the new engine binaries in place
python stage.py
python stage.py --switch
python align.py
node direct.mjs
node direct.mjs --reverse
node native.mjs --features
node switch.mjs
node remaining.mjs
node remaining.mjs --reverse
```

The archived build pins the source as the diff from `fadc8e0f0f`. It was built before committing the engine changes. Keep the archive intact when producing new timing rows or independent build hashes.
