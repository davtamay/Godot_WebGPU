# Matching the sun in Godot and PlayCanvas

The [previous sun-only test](webgpu-sun-cost.md) assigned 0.5 to both lights. That matched the settings in the projects but produced different light energy in the fragment shaders. The current test corrects the comparison and separates the cost of the lighting equations from the renderer around them. The previous within-Godot savings and image checks remain valid.

## Calibrating the fixture

* Godot's `LightStorage::update_light_buffers` multiplies directional energy by π with physical units off. PlayCanvas's `Light._updateLinearColor` in this pinned version linearizes the intensity together with the color below 1. The original half-float captures read 1.5703125 and 0.2175293 respectively. We kept Godot's input at 0.5 and set the white PlayCanvas sun to π/2. The test also compensates for each renderer's input color conversion on the floor and two boxes.
* For the corrected check we read raw 32-bit shader values. Each group of four horizontal pixel positions encodes all four bytes of the constant under test. The script checks every covered position for consistency. The effective sun RGB agreed bit for bit at 1.57079637 in each channel. The linear base color was approximately (0.31854683, 0.31854683, 0.38005632), with 0.1 metallic, 0.45 roughness, material specular 0.5 and light specular 1. The captured base color, metallic and roughness matched exactly in the controlled material. The directions agreed within 0.0000002 after transforming from world to camera space.
* All arms drew the same floor and two boxes with 26 triangles, a loaded depth prepass and a 2118 × 853 RGBA16F target. Godot used two draws and PlayCanvas used three. Flat coverage, filtered point IDs and the shared reference shader agreed on all 1,331,726 covered pixels. The point-light sweep retains the earlier renderer-specific intensity conventions of 0.15 and 0.35. Only the sun and common material inputs were recalibrated. Native material setup, coordinate spaces, light decoding, final color processing and point attenuation can still differ. The comparison does not require two different renderers to produce the same native HDR image.

## How much do the directional equations cost?

On the workstation with an RTX 5080, Chrome 159.0.8154.59 and WebGPU, the recorder took the actual exported Godot WGSL functions for this fixture's directional light, Fresnel, GGX distribution, visibility, F0, energy compensation and DFG lookup. The only edits to the copied functions were the DFG texture and sampler names. A small wrapper supplies PlayCanvas's world-space inputs, the matching material uniforms and the existing Godot DFG table. The point-light control uses the established PlayCanvas shader chunk implementing Godot's point equations.

We timed four combinations in the same PlayCanvas material layout. Restoring PlayCanvas's native point and sun code reproduced the standard material's HDR hash in all six cases. Each replacement that switches the sun equations changed the native PlayCanvas image, as expected. The substitutions stay in the test harness.

Median opaque GPU pass times in µs before the new engine change. A pair gives forward and reverse orders.

| Point lights with one sun | Godot | PlayCanvas standard | PlayCanvas with Godot sun only | With Godot points only | With both |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 20.480 | 10.240 | 12.288 | 10.240 | 12.288 |
| 2 | 45.056 | 25.600 | 29.696 | 31.744 | 32.768 |
| 64 | 692.224 / 694.272 | 464.896 / 466.944 | 448.512 | 583.680 / 581.632 | 551.936 / 553.984 |

The paired cost of changing the directional calculation alone on PlayCanvas was +2.048 µs at zero points and +3.584 / +3.072 µs at two. At 64 points the pass became 16.384 µs faster in both orders. In the configuration using Godot's point-light equations, changing the sun added 2.048 µs at zero and 1.024 µs at two, and saved 30.720 / 28.672 µs at 64. Those deltas compare the same layout within each round. Columns of medians need not subtract to the paired result.

The remaining paired Godot cost with both sets of lighting equations inside PlayCanvas was 8.192, 12.288 and 141.312 µs. The 64-light behavior shows the cost of the directional calculation depends on the surrounding shader. It does not establish a particular compiler bug. This test provides no reason to replace Godot's lighting model.

## Selecting the engine change

We isolated a second set of operations inside the actual exported Godot shader. Every candidate below used frozen inputs in alternating orders and all preserved the HDR image for this fixture. Positive numbers are median paired savings in µs.

| Diagnostic | Sun only | Plus two | Plus 64 |
| --- | ---: | ---: | ---: |
| Omit inactive volumetric fog | 1.024 | 0 | −2.048 |
| Omit inactive opaque GI buffer check | 1.024 | 0 | 0 / 1.024 |
| Both together | 2.048 / 1.536 | 1.024 | 2.048 |
| Substitute white for the three default maps in the original shader | 1.024 | 0 | −43.008 / −45.056 |

Forcing the roughness limiter off would be unsafe outside the fixture. Compiling it as active retained its work and yielded no consistent independent gain. Bypassing energy compensation or removing the final view normalization changed the sun-only image. Removing the directional mask and bake checks cannot generalize. None of those shortcuts are in the engine change.

## What ships in the local build

Engine commit `a20d806147` uses bit 16 of `packed_1` to skip the volumetric fog branch and the opaque GI buffer branch together. The WebGPU Forward+ setting `rendering/lights_and_shadows/forward_plus/specialize_single_directional_light` stays off by default. When enabled, the new bit still requires the existing simple view with one unshadowed directional light, no decals or reflection probes, no distance fog or environment cubemaps and no active screen-space lighting effects. Per pass, the renderer also checks the actual volumetric fog uniform and the two inputs that request opaque GI buffers in `_fill_render_list`. Volumetric fog, SDFGI or VoxelGI keeps both branches available. Lightmaps, forward GI and lighting functions are unchanged.

The Stormbreak High views in the earlier capture used sky or screen effects and cannot select this extra shortcut. The extra pipeline could increase first-use cost in scenes that switch effects. This is why the recommendation remains opt-in.

## Compiled comparison

The Windows editor and production Web builds passed. We timed the preceding opted-in Web export against this build in both orders. The six arms also include the new module with only bit 16 cleared, an identical repeat of the new path, and PlayCanvas with its original lighting and with both sets of Godot equations. Each order has six warmup rounds followed by 48 paired rounds per light count. The order rotates and reverses. Each timestamp batch covers 256 passes at zero and two points or 64 passes at 64 points.

Median GPU time in µs for each arm, followed by the paired improvement against the preceding export. Where they differ, the values show forward / reverse order.

| Points plus one sun | Previous Godot | New Godot | PlayCanvas | PlayCanvas with both Godot equations | Paired saving | Paired reduction |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 19.968 | 18.560 / 18.432 | 10.240 | 12.032 | 1.280 / 1.536 | 6.49% / 7.69% |
| 2 | 45.056 / 45.312 | 43.776 / 44.032 | 26.112 | 32.768 | 1.280 | 2.86% / 2.83% |
| 64 | 695.296 | 693.248 | 466.944 | 553.984 | 2.048 | 0.29% |

Clearing only bit 16 on the same frame reproduced the paired savings against the previous binary. The median signed repeat difference was zero for every comparison. Median absolute repeat differences were 0–0.128, 0.256–0.512 and 0–1.024 µs respectively. The new path won 48 / 45, 47 / 43 and 42 / 45 of 48 paired rounds. All Godot HDR bytes matched the previous export. The native PlayCanvas and transplanted controls matched their respective earlier images.

The paired gap to PlayCanvas with both lighting equations is now 6.400, 11.264 and 139.264 µs. Against standard PlayCanvas the gap is 8.448 / 8.192, 17.664 and 226.304 µs. Most of the absolute dense-light gap remains. The next useful comparison is to keep this calibrated sun, reuse the existing `omni_light_texture` implementation and compare the two light data paths for overlapping and spatially local lights. Count accepted light IDs per pixel and verify HDR before attributing a cost to data access or traversal. Earlier no-sun results alone cannot establish how the combined shader behaves.

## Image checks

Independent project exports differed in generated scene data and one shader cache slot as well as `project.binary`. To isolate the setting, `align.py` used the enabled pack for both arms and replaced only `project.binary` in the disabled arm. Both original caches are archived. In the only differing slot, index 20, the decompressed vertex code was identical. The complete fragment text matched after reordering two groups of helper functions and applying a one-to-one mapping of 141 generated identifiers. This explains the byte difference. It does not establish what caused the ordering to change or how a compiler might schedule those functions. The binary-to-binary timings above use the original enabled exports.

All 11 paired scenes passed byte-for-byte HDR checks across the two settings and same-frame shader replays. They cover the plain sun, colored ambient, volumetric fog, SDFGI, directional shadows, sky with SSAO and SSIL, distance fog, an albedo map, a spotlight, two suns and no sun. The new bit stayed clear in both the volumetric and SDFGI cases. In one continuous run the fog was enabled twice and disabled twice. At frames 50, 130, 210, 290 and 370 the six bits starting at bit 11 read 45, 13, 45, 13 and 45. Every image matched its static reference.

In the initial SDFGI run the sixth matching pass after a wall-clock benchmark message differed across page loads, although every replay within each frame matched. That failed check is preserved in `native-features.log`. The feature suite now allows 48 matching passes after the message for SDFGI. Separate startup tests count directly from the first matching opaque pass, independent of wall time. Both arms matched at pass 6 and again at pass 48, with different images between passes. Pass 48 reproduced the settled reference. The tests show that the image evolves during startup. No pixel tolerance was added.

## Verification and reproduction

The [evidence archive](../misc/webgpu_scripts/checkpoints/sun-math/evidence.zip) contains the exact source diff, build logs, input calibration, exported shaders, shader edits, renderer and fixture hashes, raw timing rows and image hashes. The [summary](../misc/webgpu_scripts/checkpoints/sun-math/results.json) was computed by the [offline verifier](../misc/webgpu_scripts/checkpoints/sun-math/verify.py). The verifier checks the imported shader functions against the captured source, the calibrated input bits, draw coverage, accepted point IDs, shader selections, image controls, sample order and paired medians. It uses Python's standard library.

```text
python misc/webgpu_scripts/checkpoints/sun-math/verify.py
# From sun-math in a separate extraction of the evidence
python negative.py <path-to-repository>/misc/webgpu_scripts/checkpoints/sun-math
# Optional inspection of the two original cache entries requires Python zstandard
python cache_check.py
```

For a live repeat, preserve the earlier [sun-cost](webgpu-sun-cost.md) and [high-view](webgpu-single-directional-light.md) exports in their original workbench folders. The scripts use local paths for the engine, testbed, Chrome, Playwright and PlayCanvas. Binaries, third-party libraries and the browser are external dependencies. Use the configured Emscripten environment and the workstation Node installation first on PATH. The archived build is pinned as a diff from `ac98adfb1c`. Run in a separate workspace to preserve the original measurements.

```text
# From sun-math, with the previous exports in place
node capture.mjs --validate
node matched.mjs --validate
node exact.mjs --validate
node math.mjs
node math.mjs --reverse
node flags.mjs
node flags.mjs --reverse
# From the updated engine checkout
scons platform=windows target=editor accesskit=no d3d12=no
scons platform=web target=template_release threads=yes webgpu=yes use_closure_compiler=yes production=yes optimize=size_extra lto=none
# From sun-math with the new binaries
python stage.py
python align.py
python stage.py --switch
node direct.mjs
node direct.mjs --reverse
node native.mjs --features
node native.mjs --ordinal=6 --reverse
node native.mjs --ordinal=48
node switch.mjs
```

The timestamp batches exclude module creation, pipeline creation, readback and game simulation. The runs measure the workstation's warmed opaque pass. They say little about whole-frame FPS, hitches at first use, cold pipeline costs or mobile and XR performance. These runs did not cover a baked VoxelGI scene, lightmaps, separate motion-vector outputs or every custom shader. Full repository CI was outside this local check.
