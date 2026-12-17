# WebGPU Forward+ opaque lighting on simple views

Engine commit `cf5b042192` adds an opt-in path that cut the two-light opaque pass from 57.34 to 38.91 µs on the same frozen frame in the first direct workstation comparison. The paired saving was 18.43 µs in both orders. PlayCanvas 2.23.3 took 22.53 µs in the direct test. This closes about half of the two-light gap. The result applies to a simple view and one GPU pass. Stormbreak High uses effects that keep the regular shader active.

## Direct comparison with native cluster traversal

Median GPU microseconds per opaque pass on the workstation RTX 5080 in Chrome 159. Each cell shows the first and reversed sessions. Both engines used their native cluster traversal with the actual number of lights in the scene. No replacement lighting loop was used here.

| Lights | Godot generic | Godot before new bit | Godot simple view | PlayCanvas standard | PlayCanvas with Godot per-light equations |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 34.82 / 34.82 | 34.82 / 32.77 | 16.38 / 16.38 | 10.24 / 10.24 | 10.24 / 10.24 |
| 2 | 59.39 / 59.39 | 57.34 / 55.30 | 38.91 / 38.91 | 22.53 / 22.53 | 28.67 / 28.67 |
| 64 | 790.53 / 790.53 | 763.90 / 763.90 | 700.42 / 700.42 | 436.22 / 436.22 | 577.54 / 577.54 |

The generic control clears the new bit and the earlier empty-spotlight bit in a copy of the captured pipeline descriptor. The before column clears only the new bit. The simple column is the actual selected engine pipeline. The separate export test below also starts the engine with the setting disabled.

- At zero lights the paired gap to PlayCanvas dropped to 6.14 µs. Changing the per-light equations has no effect here.
- At two lights the paired gap dropped to 16.38 µs. Substituting Godot's point-light math in PlayCanvas added 6.14 µs. The remaining paired difference was 9.22–10.24 µs.
- At 64 lights the paired gap was 262.14 µs. The same substitution added 140.29 µs. A further 122.88 µs remained with the point-light math aligned. This experiment does not distinguish the remaining cost of data access, traversal, material code or compiler scheduling.

Each run checked all 1,331,726 covered pixels of the 2118 × 853 RGBA16F target. Both renderers drew the same floor and two boxes, 26 triangles in all, loading the depth prepass. Flat coverage, accepted light IDs and the common control shader agreed byte for byte. Godot used two draws and PlayCanvas used three. The test uses the same camera and light records with the established renderer-specific intensity settings (Godot energy 0.15, PlayCanvas intensity 0.35). Native color output and material models differ between engines. The HDR equivalence requirement compares each engine to its own reference.

## Independent exports

The exports with the option enabled and disabled used the same WebAssembly build. In every timed case, a second pipeline cleared only the new bit on the same frozen frame. We measured five arms in each of 40 rounds, balancing order and slot. Each batch timed 32 passes after a warm pass. Readback and pipeline creation were outside timing. Paired savings use the median of the within-round differences. A single GPU timestamp step corresponds to about 2.05 µs per pass. Median differences can vary by a step.

| Lights | Setting off, µs | Setting on, µs | Paired saving, µs | Same-pipeline control, µs |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 34.82 / 34.82 | 16.38 / 16.38 | 18.43 / 18.43 | 0.00 / 0.00 |
| 1 | 47.10 / 47.10 | 28.67 / 28.67 | 18.43 / 18.43 | 0.00 / 0.00 |
| 2 | 55.30 / 55.30 | 38.91 / 38.91 | 18.43 / 18.43 | 0.00 / 0.00 |
| 16 | 215.04 / 215.04 | 186.37 / 186.37 | 28.67 / 28.67 | 0.00 / 0.00 |
| 64 | 763.90 / 763.90 | 698.37 / 698.37 | 65.54 / 65.54 | 0.00 / 0.00 |

The active and inactive exports agreed byte for byte at all five counts. In a separate live view we turned a directional light on and then off. The selected shader went from specialized to regular and back. All three settled images matched the respective static controls.

## What the engine can prove

The experimental setting `rendering/lights_and_shadows/forward_plus/specialize_simple_views` is off by default. Turn it on before exporting with the matching editor and Web template. No game script is required. The WebGPU Forward+ renderer checks the following inputs for each opaque view after building its clusters and filling its uniforms.

- Both the decal and reflection probe counts must be zero.
- No directional light may be present.
- The actual scene flags must exclude ambient and reflection cubemaps and fixed fog.
- The view must have no active screen-space lighting effect. A full-size SSR buffer can set the resolve bit when SSR is disabled. Only the SSR path reads that bit, so it has no bearing on eligibility by itself.

One extra bit in the existing pipeline key lets the compiler remove the two cluster walks and dormant lighting branches together. The motion list shares the opaque uniforms. The depth and transparent passes keep their original specialization. Ambient color, constant-color reflections, roughness limiting, material textures, local light calculations and shadow sampling are preserved. The existing empty-spotlight check operates independently.

On the first build a plain-color environment kept the generic shader because of the SSR buffer flag. After correcting that check, color-only lighting used the new path and active SSR kept the regular path. The 13 additional scenes exercise both outcomes. Color lighting, a spot, shadowed point lights and a texture on the floor used the specialization. A decal, reflection probe, directional light, fog, either kind of sky cubemap, SSAO, SSIL and SSR selected the regular shader. The two exports shared all 159 baked shader entries.

One simultaneous launch of the two exports produced different reflection-probe hashes. Both selected the same generic shader and each replay reproduced its own native image. Serializing the launches and waiting 48 eligible passes for the incremental probe update gave matching hashes, including the earlier reference. The archive keeps the failed comparison in `simultaneous-probe.log`. This check establishes parity after settling. The source of the transient mismatch is unresolved.

## How the work was isolated

The earlier empty-list optimization saved time at low counts and added 26.6 µs at 64 lights in native traversal. We therefore tested combinations on the frozen fixture before using the new path in the engine. The archived WebGPU replay used the original renderer at `a1f9af5db3` with a common light order and checked each variant against its own filtered HDR reference. Each of the two orders rotated 39 conditions over 39 timing slots.

Median microseconds per opaque pass, first order / reverse order. The test changes the fragment shader only in these diagnostic arms.

| Diagnostic | 0 lights | 2 lights | 64 lights |
| --- | ---: | ---: | ---: |
| Original renderer | 34.82 / 34.82 | 55.30 / 55.30 | 759.81 / 759.81 |
| Replace three white texture reads | 32.77 / 32.77 | 53.25 / 53.25 | 755.71 / 761.86 |
| Remove empty decal, probe and spot lists | 20.48 / 20.48 | 43.01 / 43.01 | 759.81 / 763.90 |
| Above plus known scene and screen settings | 14.34 / 14.34 | 36.86 / 38.91 | 755.71 / 755.71 |
| Above plus zero directional count | 14.34 / 14.34 | 36.86 / 36.86 | 731.14 / 731.14 |
| Above plus white texture substitution | 12.29 / 12.29 | 34.82 / 34.82 | 727.04 / 724.99 |
| PlayCanvas standard | 10.24 / 10.24 | 18.43 / 18.43 | 419.84 / 421.89 |

Compiling out unused features recovered most of the fixed cost in this fixture. The three white texture reads alone were worth one timing step at zero and two lights. The implementation keeps them and the live ambient and roughness choices, so the 12.29 µs result is a prototype measurement. The cost of an individual branch depends on which other branches the compiler can remove. These savings cannot be added or attributed to a particular WGSL translation step.

In the archived replay, mode numbers are bit masks. Bit 1 skips the three empty lists, 2 substitutes white for unassigned maps, 4 specializes the view flags, and 8 fixes the directional light count at zero.

## Scope and follow-up

Across two earlier Stormbreak High routes, all 36 sampled forest and 42 laboratory frames had scene flags 25 and screen flags 11. They use a reflection cubemap, SSAO and SSIL. All would stay on the regular shader. Those historical observations establish eligibility only. This checkpoint has no new handset or gameplay FPS measurements. Cold pipeline compilation, multi-view rendering, the first frame of a feature transition and driver behavior on other GPUs remain unmeasured. Keep the setting experimental.

A separate follow-up for effect-heavy views should leave sky and screen lighting active and measure independent decal and probe work using the same frames. The earlier unconditional two-list specialization regressed in a dense view, so retain the 64-light check. The [point-light access checkpoint](webgpu-forward-plus-light-reads.md) covers a separate part of the remaining per-light cost.

## Reproduction

Run the offline verification from the engine root with Python 3. It reads the archived inputs and recomputes the checked-in statistics.

```powershell
python misc/webgpu_scripts/checkpoints/simple-views/verify.py
```

The [evidence archive](../misc/webgpu_scripts/checkpoints/simple-views/evidence.zip) includes the fixture, feature cases, test harness, captured timings, build logs, comparison shader and the engine diff. [Verified measurements](../misc/webgpu_scripts/checkpoints/simple-views/results.json) include export hashes. The live scripts use the workstation paths in the harness, the existing testbed package with Playwright and Chrome, the archived lighting-parity-393 and matched-lights assets and the Godot DFG table. The archive omits compiled engines and the PlayCanvas distribution. The scripts bind to loopback. Use a matching Windows editor and Web release template from this worktree.

```powershell
scons platform=windows target=editor accesskit=no d3d12=no
# Use the configured Emscripten environment.
scons platform=web target=template_release threads=yes webgpu=yes use_closure_compiler=yes production=yes optimize=size_extra lto=none
# From fixed-material in an extracted copy of the evidence
python stage.py
node run.mjs
node run.mjs --reverse
node native.mjs --features
node native.mjs
node native.mjs --reverse
node direct.mjs
node direct.mjs --reverse
python stage.py --switch
node switch.mjs
```
