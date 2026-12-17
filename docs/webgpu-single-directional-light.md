# Forward+ on WebGPU with one directional light

Engine commit `2550975422` adds the restart setting `rendering/lights_and_shadows/forward_plus/specialize_single_directional_light`. It defaults to false. Enable it before exporting a project to try the new shader. Only benchmark copies enabled it here.

The [previous simple-view path](webgpu-simple-views.md) could never run in either sampled Stormbreak High environment. Both have a directional light, a sky and active screen effects. On the workstation, this new path applied to every sampled opaque geometry draw in both locations. The GPU took about 20 µs less in the forest and 10–20 µs less in the laboratory for the combined opaque and sky pass. These are warm pass timings. Full-frame latency, cold pipeline cost, displayed FPS, mobile and XR performance remain unmeasured for this change.

## What changes

After the view's lights and clusters have been built, the renderer uses bit 13 of `packed_1` for the opaque and motion lists if exactly one directional light is present and both the decal and reflection probe lists are empty. The shader uses the constant count for the two fragment loops and skips those two empty list lookups. Shadow evaluation, light masks, bake filters, fog, sky reflections, point and spot lights and screen effects stay live. Alpha and depth passes keep their existing selection. The earlier simple-view bit requires zero directional lights, so the two paths exclude each other. Neither option changes the default feature settings.

Specialization trades extra pipeline compilation for less per-pixel work. Keep it optional until cold starts, transitions between variants, and pipeline counts have been measured. The test exercises opaque draws. Separate motion-vector outputs, XR, lightmapped meshes and custom shaders need their own coverage before a broader rollout.

## Same-frame comparison in Stormbreak High

Workstation with an RTX 5080, Chrome 159.0.8154.59, WebGPU. Each capture retained all 2,979 content entries of the archived benchmark pack. The current export provided its project settings and 193 baked shaders. Both routes kept 1× scale, 4× MSAA, SSAO, SSIL, fog, contact shadows, directional and spot shadows. All six crew reached extraction and content waits were zero in each run.

| Location and test order | Frames | Regular pass µs | Specialized pass µs | Paired saving µs | Paired saving | Faster frames |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Forest, forward | 18 | 119.808 | 98.304 | 20.480 | 16.5% | 18 |
| Forest, reverse | 18 | 92.160 | 71.680 | 19.968 | 21.6% | 18 |
| Laboratory, forward | 21 | 133.120 | 122.880 | 10.240 | 7.7% | 21 |
| Laboratory, reverse | 21 | 120.832 | 102.400 | 20.480 | 17.0% | 21 |

We replayed each frozen pass with the same shader modules, textures, depth, buffers, sky and command sequence. The regular pipeline clears only bit 13 in the captured descriptor. The two identical native arms are named `stock` and `control` in the raw route files. Their average forms the specialized reference per frame. The raw `generic` arm is the regular pipeline here. Each batch warmed up once and timed 16 passes. The order rotated and then ran in mirror order. The second route reversed the starting order. The table shows medians, with differences and percentages computed within each frame. The independent runs sampled slightly different frames and clock conditions. The median signed difference between repeats was zero throughout. The median absolute repeat difference ranged from 2.048 to 6.144 µs.

Before resolve we checked all four channels of all four HDR samples at 1614 × 650 per frame. All 327,319,200 paired samples matched bit for bit. Self and repeat comparisons also matched. All geometry groups agreed on one directional light, scene flags 25 and screen flags 11. Every geometry draw selected the bit, including 392–420 draws per forest frame and 207–381 per laboratory frame.

### Why specialize these conditions

An earlier diagnostic pass on archived shaders tested substitutions in the translated shader on the same frozen inputs. The table gives median paired savings in µs. Each arm passed the same image checks. Only the compiled engine tests above establish the shipping code's behavior.

| Diagnostic change | Forest | Laboratory |
| --- | ---: | ---: |
| Empty decal and probe lists | 12.288 | 12.288 |
| Constant directional count | 7.168 | 4.096 |
| Both together | 23.552 | 20.480 |
| Also freeze the remaining measured view flags | 27.648 | 24.576 |

The combined option keeps sky and screen effects dynamic. Freezing those additional flags gave only about 4 µs more in this diagnostic and would restrict reuse. This experiment does not isolate a WGSL translation defect.

## Direct PlayCanvas comparison with the same sun

GPU µs per opaque pass, median of 40 balanced rounds per order. The first three timing columns reproduced exactly in reverse order. Each entry in the last column shows both orders when they differed.

| Overlapping point lights plus one unshadowed sun | Godot regular | Godot specialized | PlayCanvas standard | PlayCanvas with Godot point-light equations |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 45.056 | 30.720 | 10.240 | 10.240 |
| 2 | 67.584 | 51.200 | 26.624 | 30.720 |
| 64 | 776.192 | 696.320 | 464.896 | 579.584 / 580.608 |

For both orders the paired gap to standard PlayCanvas fell from 40.960 to 24.576 µs at two point lights and from 311.296 to 231.424 µs at 64. Running the Godot point-light equations in PlayCanvas increased its pass time by 4.096 µs at two and 116.736 µs at 64. A paired 20.480 µs remained at both zero and two, growing to 114.688 µs at 64. Compiler scheduling can interact with the material. These differences are whole-pass measurements. They cannot determine individual instruction costs.

Each engine rendered the same floor and two boxes, 26 triangles, 2118 × 853 RGBA16F, with prepass depth loaded. We matched camera, light records and the white directional light's direction (Godot local −Z, PlayCanvas local −Y), intensity 0.5 and shadow setting. The existing point intensity conventions remain Godot 0.15 and PlayCanvas 0.35. Flat coverage, per-pixel accepted point-light IDs and a shared control shader agreed across 1,331,726 covered pixels. The sun changed the native image for every test compared with the archived no-sun fixture. Native shading differs across engines, including the sun and material implementation. The point-light substitution keeps PlayCanvas traversal and decoding. Each renderer matched its own native replay. Godot's optimized and regular outputs agreed byte for byte.

Each batch warmed once before timing 32 passes. Five arms rotated through all five positions with ordering reversed every five rounds. We reversed the engine load sequence and count sequence for the second run. `current` clears only bit 13, `generic` also clears the earlier empty-spotlight bit, and `godot` is the selected engine pipeline. Timing excludes shader creation and readback. A single timestamp step is about 2.05 µs per pass in these batches. No route FPS ratio follows from this fixture.

**Next investigation.** Keep the directional light and start with zero point lights. Measure the two directional loops and their shadow and material setup separately on the same pixels. Use the existing two- and 64-light cases as controls. A change limited to point-light reads cannot explain the zero-point gap. The heavy case also has a separate scaling cost. Keep both controls and verify unchanged HDR before accepting any new engine path.

## Independent exports and feature selection

The disabled and enabled exports used the same WASM. For two points and a shadowed sun the paired saving was 16.384 µs in both orders. For 64 it was 79.872 and 81.920 µs against the independently disabled export. With 64 points and no directional light the change was zero.

An audit found generated scene node IDs and one differing baked shader out of 159, alongside the intended project setting. The difference was confined to slot 19 of the advanced Forward+ shader group (ubershader, lightmap and motion vectors). The cause of the different bytes is unresolved. For a further control we repacked the enabled content with only the disabled `project.binary`. The audit verifies the single boolean setting and matching bytes of every other entry, including all 159 shaders. Paired savings against this disabled build were 16.384 µs at two points plus sun, 80.896 µs at 64 plus shadowed sun, and zero at 64 with no sun. The main same-frame comparisons share the exact same modules.

With the option enabled, the selector fell back correctly for no sun, two suns, a decal and a reflection probe. We let the probe settle for 48 passes with sequential page loads. A spotlight, albedo map, fog, SSR, positional shadows, and a sky with SSAO and SSIL each retained the optimized path. All ten cases matched the disabled export. During a live off/on/off sun transition the selection and hashes at frames 50, 130 and 210 matched their corresponding static images.

## Evidence and reproduction

Run `python misc/webgpu_scripts/checkpoints/single-directional-light/verify.py` from the engine root with assertions enabled. It recomputes the [results](../misc/webgpu_scripts/checkpoints/single-directional-light/results.json) from the [archive](../misc/webgpu_scripts/checkpoints/single-directional-light/evidence.zip) using the Python standard library. The archive includes the tested engine diff, fixture, harness, recorder sources, build logs, input hashes, timing rows and HDR checks. `negative.py` tests seven deliberate corruptions. The build passed the editor and production Web template compilations and targeted checks here. Full repository CI was outside this run.

For a live repeat use a separate checkout of `a5d5b3d3bd` with the archived `high-view/engine.patch` applied, or build `2550975422` directly. The archive pins the original base plus diff. The live scripts use local workstation paths. Keep the matching testbed under `C:/ws/xr/testbed`, including its Playwright dependency, loopback server, `lighting-parity-393`, `matched-lights`, `playcanvas-math`, `stormbreak-decal-check-v2` and `stormbreak-white-maps/stock`. Use the archived project folders alongside `high-view` and point the staging path at the benchmark copy in `perlight-20261214/codex-omni/gameplay/source`. The evidence excludes the web runtime binaries, game pack and vendor library. The route uses a mobile user agent for the launcher on desktop Chrome. It runs entirely on the workstation.

```text
scons platform=windows target=editor accesskit=no d3d12=no
scons platform=web target=template_release threads=yes webgpu=yes use_closure_compiler=yes production=yes optimize=size_extra lto=none
# From high-view, run serially with the Web toolchain and Chrome available
python stage.py
python stage.py --switch
python stage-game.py
node game.mjs --diagnostic
node native.mjs
node game.mjs
node native.mjs --reverse
node game.mjs --reverse
node native.mjs --features
node switch.mjs
node direct.mjs
node direct.mjs --reverse
python align.py
node aligned/native.mjs
```

The export audit in `align.py` and original evidence hashes are specific to this run. Recheck any future export differences before creating a fresh record. Keep the archived results intact.
