# How light distribution changes the WebGPU comparison

With the calibrated sun and 64 spatially local lights, the existing two-texel Godot path took 88.064 µs per opaque pass. Standard PlayCanvas took 90.624 µs. Godot led in all 96 paired rounds. In the same geometry with 64 lights reaching every covered pixel, Godot took 641.024 µs and PlayCanvas took about 466 µs. Standard PlayCanvas also led at lighter counts.

**Keep the texture setting experimental.** The gain depends on the workload. At 0.29 candidate lights per covered pixel the median saving was zero. At 1.57 it was 1.024 µs. Static replay omits the cost of updating a second light representation. The earlier [moving-light S25 check](webgpu-forward-plus-dirty-light-rows.md) favored the default buffer path in both orders. This workstation result does not change the recommendation. No renderer defaults or games were changed.

## Results

All rows contain one sun. Times are median GPU microseconds per opaque pass. Different values in the two orders are shown as forward / reverse. The final column uses the same PlayCanvas renderer with Godot's directional and point-light equations.

| Points | Godot buffer | Godot texture | PlayCanvas | PlayCanvas with Godot equations |
| --- | ---: | ---: | ---: | ---: |
| None | 18.432 | 18.432 | 10.240 | 12.032 |
| 4 local | 24.064 | 24.064 | 13.312 | 16.384 |
| 14 local | 34.816 | 33.792 / 33.920 | 27.136 | 29.440 / 29.696 |
| 2 overlapping | 43.520 | 41.984 / 42.112 | 26.112 | 32.512 |
| 64 local | 95.232 | 88.064 | 90.624 | 90.368 |
| 64 overlapping | 692.224 / 693.248 | 641.024 | 465.920 / 466.944 | 553.984 |

The next table uses differences within each round. Positive savings favor the texture path. A negative gap means the texture path was faster than PlayCanvas. Repeat spread is the median absolute difference between two identical runs of the new path.

| Points | Native saving | Same-frame saving | Repeat spread | Gap to standard PlayCanvas | Gap with Godot equations |
| --- | ---: | ---: | ---: | ---: | ---: |
| None | 0.000 | 0.000 | 0.256 / 0.000 | 8.448 | 6.400 |
| 4 local | 0.000 | 0.000 | 0.256 | 10.752 | 7.680 |
| 14 local | 1.024 | 1.024 | 0.256 | 6.656 / 6.784 | 4.352 |
| 2 overlapping | 1.536 | 1.536 | 0.256 / 0.512 | 15.872 / 16.128 | 9.472 / 9.728 |
| 64 local | 7.168 | 6.912 | 0.768 / 0.256 | -2.304 / -2.560 | -2.048 / -2.304 |
| 64 overlapping | 51.200 / 52.224 | 51.200 / 51.712 | 1.024 | 174.080 | 87.040 |

## Light distribution

Mean point lights checked per covered pixel, before and after the radius cutoff. Local lights have limited radii and are spread across the scene. Overlapping lights reach every covered pixel.

| Points | Godot candidates | PlayCanvas candidates | Godot inside | PlayCanvas inside |
| --- | ---: | ---: | ---: | ---: |
| None | 0.0000 | 0.0000 | 0.0000 | 0.0000 |
| 4 local | 0.2887 | 0.3379 | 0.0904 | 0.0904 |
| 14 local | 1.5676 | 3.3096 | 0.6883 | 0.6883 |
| 2 overlapping | 2.0000 | 2.0000 | 2.0000 | 2.0000 |
| 64 local | 9.6033 | 16.5812 | 4.0959 | 4.0959 |
| 64 overlapping | 64.0000 | 64.0000 | 64.0000 | 64.0000 |

The native texture path recovered 7.168 µs with 64 local lights. That was enough to move Godot from behind to slightly ahead. Godot tested 42% fewer candidate lights than PlayCanvas even though the in-range sets were nearly the same. That difference in clustering is a plausible advantage. This experiment does not isolate the cost of traversal alone.

When all 64 lights overlap, each renderer checks 85,230,464 pairs. Replacing the reads on the same frame saves 51.200–51.712 µs, about 37% of the original gap with Godot's equations. The remaining gap is 87.040 µs. There is no evidence here for a universal 2× difference between the renderers.

For lighter scenes the fixed cost deserves attention. The no-point gap is 8.448 µs against standard PlayCanvas and 6.400 µs with Godot lighting equations. In the 14-local-light scene the respective gaps are about 6.7 and 4.35 µs. The extra light work cannot explain the entire difference. For the next experiment, hold the calibrated sun and light distribution fixed. Separate the base material and environment work from the cost of each draw by varying resolution on the same view. Record pixels, actual light visits and both draw counts. A cost that scales with pixel count deserves different treatment from a constant per-pass overhead.

## What was held fixed

The Windows workstation used an RTX 5080 with Chrome 159.0.8154.59 and WebGPU. Both exports came from the production Web template at `79bbe29430`. The exports use the same WASM and benchmark script, with just `rendering/lights_and_shadows/forward_plus/omni_light_texture` changed in the source project settings. The renderer baked a different shader pack for each. Both enable `rendering/lights_and_shadows/forward_plus/specialize_single_directional_light`. The buffer baseline already includes the [sun optimization](webgpu-sun-math.md).

The fixture has a floor, two boxes, one unshadowed sun and a loaded depth prepass. Every arm renders the same 26 triangles and 1,331,726 covered pixels in a 2118 × 853 RGBA16F target. Godot has two draws and PlayCanvas has three. The flat and common reference renderings matched across renderers. Both Godot exports produced byte-identical native HDR images for every case. The overlapping cases also matched the prior archived Godot images. The two renderers use different color processing and do not produce identical native images.

The calibrated sun and material follow the previous experiment. For the point lights the old PlayCanvas intensity of 0.35 was replaced by a conversion that targets Godot's actual linear RGB, `sRGB_to_linear(color) × 0.15 × π`. PlayCanvas uses intensity 1 and the inverse of its 2.2 input exponent. A separate diagnostic shader checks the positions, inverse ranges and colors the lighting functions actually read. Godot uses view space and full precision. PlayCanvas uses world space and packs RGB divided by 100 into half floats. The largest observed absolute channel errors were below 0.000001 in Godot and 0.00015 in PlayCanvas. The comparison with Godot's equations inside PlayCanvas retains those different data formats, coordinate spaces and shader layouts.

## Counting work

After each renderer's light mask and bake tests, the audit maps each light back to the original fixture ID by its unique X coordinate. It verifies the full position, inverse radius and color and rejects duplicate IDs. Four untimed passes emit per-pixel 64-bit candidate and in-range masks as byte channels. A fifth pass verifies their bit counts. The in-range test is `distance × inverse_radius < 1`. This counts light–pixel pairs before normal, BRDF or visibility effects. It is not a count of hardware operations.

Both Godot paths had identical masks. PlayCanvas with and without Godot's equations had identical masks. With 14 or 64 local lights, both engines tested light 10 at pixel (1439, 591). Only PlayCanvas classified it inside the radius. The ideal camera ray intersects the floor about 0.0000081 scene units beyond that radius. This is consistent with roundoff near the cutoff. The one differing classification is preserved in the results. No tolerance was applied to the within-Godot HDR test.

## Timing controls

Each workload uses six warmup rounds and 48 measured rounds in each of two separate sessions. Each round rotates the six arms, periodically reversing the order. The second session also reverses the workloads and page creation. GPU timestamp queries cover batches of 256 passes, or 64 passes for the 64 overlapping lights. The diagnostics and readbacks are outside those queries.

* `old` is the sun specialization with ordinary storage-buffer reads. `godot` uses the same sun path with two integer texels holding the original float bits. `repeat` reruns this exact pipeline.
* `buffer` replaces only the two reads on the frozen texture frame with the four original buffer fields. The mask, baking, material, shadow and cluster code stay intact. This control includes any change in compiler scheduling induced by the source edit.
* `pc` uses the standard PlayCanvas light equations. `pcMath` uses the earlier Godot point-light equations and the exported Godot directional functions inside PlayCanvas. No shader replacement was applied to the timed native engine paths.

The score is warmed opaque GPU time. These runs exclude scene simulation, cluster building, light uploads, first-use compilation, other passes and presentation. The local distributions are synthetic lighting workloads. They do not replicate a Stormbreak frame. No handset or full CI run was performed.

## Repeat the checks

Use Python 3.10 or later with assertions enabled. The [offline verifier](../misc/webgpu_scripts/checkpoints/sun-reads/verify.py) recomputes the [summary](../misc/webgpu_scripts/checkpoints/sun-reads/results.json) from the [archive](../misc/webgpu_scripts/checkpoints/sun-reads/evidence.zip). The archive includes the original timing rows, fixture, source and pack hashes, shader sources, diagnostics, compressed local ID planes and export logs. Identical shaders and masks are stored once with hashes checked for every arm and order.

```text
python misc/webgpu_scripts/checkpoints/sun-reads/verify.py
# From the sun-reads folder of a separate extraction
python negative.py <repo>/misc/webgpu_scripts/checkpoints/sun-reads
```

For a live repeat use a separate copy of the extracted workbench and the workstation setup from [the calibrated sun test](webgpu-sun-math.md). The scripts use the engine checkout, testbed, Playwright, PlayCanvas, DFG table, browser and production binaries at their workstation paths. Keep the same release template. The harness checks its hash against the previous build. Run one process at a time. The outputs replace measurements in the working copy.

```text
python stage.py
node direct.mjs
node direct.mjs --reverse
node density.mjs
node density.mjs --reverse
```

The 64-light cases use the complete fixture lists. The lighter local cases take the first four and 14 entries without moving or resizing them. The earlier Stormbreak counts in `occupancy-desktop.summary.json` inside the archive were 0.22 and 1.91 point-light visits per covered sample in the forest and laboratory. The two lighter cases approximate that range for context. No game files changed.
