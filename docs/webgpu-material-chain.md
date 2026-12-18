# Locating the matched sun gap in WebGPU Forward+

**The first large divergence occurs when direct lighting is required.** In the calibrated sun-only test the normal and roughness lookup showed no Godot penalty. The direct specular output showed a 3.072 µs penalty and combined direct lighting showed 5.376 µs. The complete opaque pass was 6.400 µs behind PlayCanvas using Godot lighting equations. These differences repeated in both orders.

Keep the production renderer unchanged. Computing sunlight on excluded surfaces was more expensive than the benefit on lit surfaces. The [samples and harnesses](../misc/webgpu_scripts/checkpoints/material-chain/evidence.zip) preserve the viable and rejected cases. The [paired summaries](../misc/webgpu_scripts/checkpoints/material-chain/results.json) can be verified offline.

## What changed since earlier tests

The [resolution study](webgpu-resolution-cost.md) established a pixel-dependent difference. The [lighting calibration](webgpu-sun-math.md) aligned effective sun energy and transplanted the Godot equations into PlayCanvas. The [transfer investigation](webgpu-transfer-cost.md) found no consistent workstation gain from either attachment change. Here we used those exact calibrated exports and added intermediate shader outputs, individual texture tests and changes in shader control flow. No additional resolution sweep, S25 session or game edits.

The workstation ran Chrome 159.0.8154.59 on an RTX 5080. The Godot build is the pinned `79bbe29430` export with single-sun and point texture experiments enabled. This establishes continuity with the earlier comparison. It is a simple unshadowed scene with a floor and two boxes. The findings are limited to that pass and fixture. Default settings, Stormbreak High and mobile hardware need separate validation. The test pinned the same light fixture, shader sources, WASM, pack and PlayCanvas code as the earlier comparison. Native HDR hashes, common shader hashes and per-pixel light audits matched the earlier receipts.

Each renderer replayed its own captured opaque commands and prepass depth. Both cover 1,331,726 pixels at 2118 × 853 with 26 triangles. Godot has two draws and PlayCanvas has three. Native lighting uses different coordinate spaces and end-of-shader composition. The matched comparison uses the transplanted Godot lighting equations in PlayCanvas. It does not make the two renderers identical. At 14 points they still traverse different candidate lists and differ by one in the total count of in-range pixel and light pairs.

## Where the difference appears

Each row uses a different shader output so the compiler can eliminate unused work. Values are paired medians of Godot minus PlayCanvas with Godot lighting equations in GPU microseconds. The complete pass used 18.432 and 12.032 µs respectively. Standard PlayCanvas with its own equations took about 10 µs.

| Required shader output | First order | Reverse | Largest sampled absolute channel difference |
| --- | ---: | ---: | ---: |
| Albedo and roughness | −0.256 | −0.256 | 0 |
| Specular energy compensation and normal/view cosine | −0.256 | −0.256 | 0.000977 |
| Direct diffuse only | +0.768 | +0.768 | 0.000122 |
| Direct specular only | +3.072 | +3.072 | 0.00000382 |
| Combined direct lighting | +5.376 | +5.376 | 0.000122 |
| Full opaque pass | +6.400 | +6.400 | Different native composition |

Albedo and roughness matched byte for byte across the entire diagnostic target. Each intermediate was stable on repeat within each renderer. The remaining intermediate comparisons sampled all channels of every 307th covered pixel, 4,338 pixels. The differing light-space calculations can affect rounding. Requiring only one term changes scheduling, lifetimes and what the compiler can discard. These gaps cannot be added or used to assign time to individual instructions. The evidence narrows the search to the direct-light code and its inputs, without identifying a particular hardware stall or proving a WGSL translation fault.

## Material dependencies

All three material bindings were 4 × 4 single-mip RGBA8 textures. A diagnostic shader verified that every sample was white over the entire covered region. Deliberately altering albedo changed the image. The seven combinations of constant substitutions and four fixed-coordinate load variants retained the exact **Godot** native HDR hash on each input. These are diagnostic changes only. Real textures must be preserved.

| Change in the fixture | Sun only | Four points | 14 points |
| --- | ---: | ---: | ---: |
| Substitute white for metallic and roughness | +0.512 | +0.512 | +0.512 |
| Substitute white for all three | +0.768 | +0.512 | −0.512 |
| Load all three at a fixed texel | +0.256 | −0.768 / −1.024 | −1.536 |
| Original gap with matched lighting equations | 6.400 | 7.424 | 4.352 |

Positive changes save GPU microseconds. The metallic and roughness substitution won 273 of 288 rounds. Any implementation would need proof of the engine-owned default white bindings, correct mask channel semantics and invalidation when either binding changes. Texture size or white samples from a prior frame would be insufficient. The measured benefit is too small to justify adding a new pipeline per material without evidence about variant count and normal gameplay.

## Control flow and exclusions

The S experiment computes the same mask and bake eligibility, evaluates the unshadowed sun, then selects which accumulators to retain. M replaces the metallic-dependent diffuse branch with a select. E keeps ambient and reflection color tests using selects in a view already specialized without cube sources. A further control merges the two early exits. The eight variants retained the native Godot HDR hash in every tested view. The combined SME control also matched reference images with forced mask rejection, baked rejection and a fully metallic surface.

The SM variant saved 0.512 / 0.256 µs for the sun alone, 0.640 / 0.512 µs with four points and 1.024 µs in both orders at 14. S alone cost 0.768 µs at 14. The final run left the GPU mask comparison dynamic and inverted the condition in both arms to exercise excluded pixels. Every excluded image matched its own reference. SM lost **all 120** excluded comparisons, by 5.376, 5.376 and 5.120 µs respectively. Combining SM with the two white-map substitutions saved only 0.512 µs at each count and lost 5.376 to 5.632 µs on the excluded path. Keep the early exit. This synthetic inversion isolates the cost of exclusion. It does not measure the distribution of excluded surfaces in a particular game.

## Next engine experiment

Use the captured direct-specular input first. Replace only the data feeding the existing specular calculation with an equivalent, compact set of per-draw or per-view inputs in the replay. Keep all equations, DFG lookup, light masks, bake filters, precision and fallback behavior intact. Compare that result with the same inputs feeding the transplanted calculation. This distinguishes how the engine supplies the inputs from how the calculation is expressed. If the gain survives, check a compiled export on real textured materials, excluded objects, shadowed and multi-light scenes, pipeline count, startup and full gameplay before considering a default. Avoid repeating the broad sweeps until that test changes a decision.

## Reproduction

Each timed observation spans 256 passes. Tests rotate the first variant and reverse the variant order by block, with warmups excluded. Each material ordering has 48 measured rounds, control flow 24, and intermediate outputs 40. The joint test has one session with four alternating blocks. Browser GPU timestamps advance in 65.536 µs steps, giving 0.256 µs per pass in one observation. Repeated controls provide the local comparison floor.

Run `python misc/webgpu_scripts/checkpoints/material-chain/verify.py` from the engine root. It recomputes the paired timings, validates the original receipts and checks image digests and sampled differences. It cannot regenerate the original pixels. The [workstation notes](C:/Users/davta/work/perlight-20261214/cross-engine/material-chain/CHECKPOINT.md) cover the local browser harness. The archive contains the new diagnostics and their evidence. The pinned exports and game assets remain on the workstation.
