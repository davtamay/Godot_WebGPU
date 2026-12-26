# WebGPU roadmap

Written 2026-12-25 against patch 449 (`57be7f6232`). This plan compares the
stack with PlayCanvas 2.25.0, by reading both sources. Neither engine was run
for it. Every item below is a hypothesis until it is measured. Update the status
and the result here when an item is prototyped, adopted or dropped.

Performance figures come from `webgpu-patch-stack.md`, whose cross-engine
numbers date from 2026-11-23. Item 0 replaces them.

## Where the stack stands

| Area | Position against PlayCanvas |
|---|---|
| Renderer features | Ahead: SDFGI, VoxelGI, SSR, SSIL, decals, occlusion culling, FSR. PlayCanvas has baked probe volumes and no realtime GI, SSR or decals found in its source |
| More than about 2,000 objects | Ahead on CPU time |
| 500 unique objects | Behind: 2.83 against 2.11 ms |
| Engine download, Brotli | Behind: about 7.6 MB in full, 2.84 MB before the first picture when stripped and split, against 0.6 to 0.8 MB |
| Materials made at run time | Behind until item 2 lands |
| Gaussian splats | Behind: none here |
| Safari | Unknown: never run here |

## Order

| # | Item | Size | Depends on | Status |
|---|---|---|---|---|
| 0 | Scoreboard and Safari test | Small | - | Partly done: one character on one phone (454, 460, 465). Object counts, CPU time, memory, automation and Safari are open |
| 1 | One-command shipping | Medium | - | Partly done: Fast Start (455, 459) splits the engine from the export. Still several steps |
| 2 | Run-time shader fallback | Medium to large | - | Works, not on `webgpu-stack` yet. Built twice; see "Who is working on what" |
| 3 | Persistent instance data | Medium to large | 0 | Not started |
| 4 | GPU culling through cached bundles | Large | 0, 3 | Not started |
| 5 | Gaussian splats | Large | 0 | Not started |
| 6 | Space warp headset check | Small | headset | Code in patch 289 |
| 7 | Later bets | - | 4 for virtual geometry | Not started |

## Who is working on what

Snapshot of 2026-12-26, 11:30 UTC, from the branches and the sessions' own
reports. Update it when a session starts, lands or stops.

| Session | Branch | Work | State |
|---|---|---|---|
| ShaderRD lazy WebGPU shader fallback design | `claude/lucid-feynman-9u7t6f` | Item 2, version A | Retesting before it lands as ten patches |
| Run-time shader fallback testing on phone | `claude/elegant-gauss-9j6b71` | Item 2, version B | Active: stutter and dark sky found on a phone |
| Shader fallback phone test failure | `claude/laughing-pasteur-yjh1f3` | Item 2, start of version B | Superseded by `elegant-gauss` |
| Runtime shader fallback phone testing | none | Item 2 | Handed off, idle |
| Godot WebGPU professional comparison | `webgpu-stack` | MetaHuman benchmark, shadows, light loop, Fast Start (items 0 and 1) | Active |

**Item 2 exists twice.** Both versions grew from the same prototype and then
wrote the engine part separately, so they cannot simply be merged. Version A is
the one to land: it is on by default, has CI that builds and releases the module,
and measured 1.9 s for a first missing shader on a Galaxy S25. Take these from
version B as separate patches, if version A shows the same fault:

- A pipeline made for plain meshes could stand in for a particle system or
  multimesh while its own compiled, which drew it in the wrong place
  (`fd93644921`). `webgpu-stack` lacks this fix, and it does not depend on a
  missed shader.
- Late sky, fog and particle shaders wait until no background compile runs, to
  avoid losing the device on some phones (same commit).
- Frames of up to 111 ms while shaders arrive, and a scene that goes dark while a
  sky waits. Fixes were in progress and unpushed at the time of this snapshot.

**Patch numbers.** Two sessions prepare patches for `webgpu-stack` at once. Land
one at a time: fetch, renumber from the newest patch, retest, then push.

Work on one item per session and branch. Prototype and measure before
integrating.

## 0. Scoreboard and Safari test

**Goal.** Run the same scenes in this engine and PlayCanvas, automatically.
Track download size, first picture (cold and warm), CPU and GPU frame time, and
memory. Fail on a regression.

**Start from.** `capture-benchmark.mjs`, `cold-visit.mjs`, `compare-startup.mjs`
and `compare-scene-cost.mjs` in `misc/webgpu_scripts/`, and the existing xbench
scenes, which are not in this repository.

**Safari.** Boot, 2D, Mobile and Forward+ on macOS and iOS. The loader already
turns render bundles off for Apple browsers because of WebKit bug 325413.

**Risks.** Shared CI runners give noisy timings. Gate sizes, counters and pixels
in CI, and take frame times on fixed hardware with alternating runs.

**Known conflict to settle.** For 500 batched objects, patch 192 records 1.06 ms
against PlayCanvas at 1.12. The coverage section records 1.37 against 1.12.

**Done when** one command produces a dated report for both engines.

**Status, 2026-12-26.** The MetaHuman benchmark
([webgpu-metahuman-benchmark.md](webgpu-metahuman-benchmark.md)) compares one
character in both engines on one phone, and has rules for a fair comparison.
First picture on a return visit: 1.0 and 1.2 s here, 1.0 and 1.8 s in
PlayCanvas. Both hold 120 fps at about 6 ms of GPU time. These are single runs,
so they show no winner. Still open: 500, 2,000 and 4,000 objects, CPU time,
memory, one command that flags regressions, and Safari.

## 1. One-command shipping

**Goal.** One release action that plays the game's routes, records pipelines,
builds the profiled template, trims shaders, compresses, and compares
screenshots with the full build.

**Start from.** `build-web-profiled.sh` (156, 389, 398), `prepare-startup.py`
(325), shader trimming (414), `preview-web.mjs` (424), and the export addon in
the XR Suite repository.

**Design notes.** Keep quick exports for iteration. Cache templates by profile
hash, so that an unchanged profile does not rebuild the engine.

**Risks.** A route that misses a scene records an incomplete list. A profiled
template needs an Emscripten toolchain, which most game authors do not have.
Consider building it in CI.

**Measure.** Brotli size, first picture on a Galaxy S25, export time, and pixel
difference against the full build. Profiling alone has saved 23 to 30%.

**Drop if** routes cannot be made reliable enough to trust without review.

**Status, 2026-12-26.** Fast Start (455, 459) is an export option that starts a
game with the part of the engine a recorded run used. In the MetaHuman benchmark
a stripped and split engine needs 2.84 MB before the first picture, down from
7.65; PlayCanvas needs 0.79. Still open: one action that also plays the routes,
records the pipelines, builds the stripped template and compares pictures.

## 2. Run-time shader fallback

**Goal.** A material whose shader was not baked appears after a short delay
instead of never. An export with no misses downloads nothing extra.

**How.** `ShaderRD::_compile_version_start` (`shader_rd.cpp`) reports the miss
and returns. The stage GLSL can still be built there with
`_build_variant_stage_sources`. On a miss, load a separate module with glslang,
the SPIR-V passes of `shader_passes_webgpu.cpp` and Tint. Compile in a worker, cache
the WGSL by hash, and skip the draws until it is ready.

**Start with** the module alone. Report its Brotli size and its compile time on
a desktop and a Galaxy S25 before changing the engine.

**Alternatives.** Ship an ubershader for standard materials, which covers no
custom shader. Compile on a server, which needs hosting and breaks offline play.
Improve bake-time detection, which cannot see materials that depend on data.

**Risks.** Patch 269 skips draws while a pipeline compiles, but a missing shader
has no RID yet, so this needs its own pending state. `glslang` is not built for
the web today. Its result must match the baked output's binding layout exactly.

**Extra benefit.** In development, log each miss so that it can join the next
bake.

**Drop if** the module's size or compile time on a phone makes the wait worse
than the present explicit error.

**Result, 2026-12-25.** The standalone module is 0.88 MB with Brotli. On a
desktop CPU it compiles the first lit Mobile material in 794 ms and a later one
in about 200 ms, without the download. Its SPIR-V and binding layout equal the
baked ones for all 1,308 stages tested, its WGSL differs only in the order of
functions, and the fixture's picture has no differing pixel on either renderer.
A Galaxy S25 Ultra needs 0.75 s after the download, against a limit of 3 s. An
export can contain it since (**Shader Baker > Missing Shaders**, on by default).
Design, alternatives, phone steps and proposed limits:
[webgpu-shader-fallback.md](webgpu-shader-fallback.md).

The development part is done: a debug export lists every material shader it
misses, and the next export bakes that list. In a test scene of four materials
made at run time, all four are missing after the first export and drawn after
the second, in single-threaded and threaded builds (Mobile renderer,
SwiftShader).

## 3. Persistent instance data

**Goal.** Lower CPU time per object, above all below 2,000 objects.

**How.** `_fill_instance_data` in `render_forward_clustered.cpp`, and its Mobile
counterpart, rebuild a 176-byte record for each visible surface in each list,
every frame. The driver then compares it with the last upload (124, 192). Give
each instance surface a permanent slot and write it only when it changes. Render
lists then hold 4-byte slot indices, so a new sort order moves 4 bytes per
element rather than 176.

**Evidence.** The patch-stack document credits PlayCanvas's version (#9614) with
23 to 44% less CPU time. It has not been reproduced here.

**Risks.**
- One more storage buffer, where phones may be at the per-stage limit. The driver
  already takes one for push constants.
- One more buffer read per vertex.
- `prev_transform` must be written once more after an object stops, or motion
  vectors go wrong.
- The surface's repeat (instancing) logic assumes adjacent records.
- It touches busy shared files, so it raises the cost of each rebase.

**Measure.** CPU time and upload bytes at 500, 2,000 and 4,000 objects, static
and moving, plus GPU vertex time on a phone. Pictures must match.

**Drop if** the CPU gain at 500 and 2,000 objects is within noise, or phones lose
more GPU time than they save in CPU time.

## 4. GPU culling through cached bundles

**Goal.** Occlusion culling without hand-placed occluders, at almost no CPU cost.

**How.** Cached bundles can record draws that read their parameters from a buffer
(97, 123). A compute pass tests each object against the frustum and a depth
pyramid, then writes an instance count of zero for hidden ones. The CPU replays
the same bundle. This does not need multi-draw-indirect. Item 3 provides the
object bounds and transforms on the GPU.

**Design notes.**
- An instanced batch needs its visible slot indices compacted, not just a zero.
- Draw what was visible last frame first, build the pyramid, then test the rest.
  Otherwise objects appear a frame late.
- The parameter buffer is private to the driver's bundle cache. The renderer
  needs a supported way to write it.
- CPU culling varies the draw list with the camera. Bundles only stay valid if
  the recorded list stops depending on it.

**Risks.** Patch 400 found that indirect draws cost more on tile-based GPUs, so
it records literal values there. Start on desktop and keep the present path on
phones. A hidden draw is still issued, so gains depend on vertex and fill cost.

**Measure.** CPU and GPU time against the raycast culling of patch 172, in an
open scene (worst case) and a dense one. Pictures must match.

**Drop if** it does not beat patch 172 in the dense scene, or costs measurable
time in the open one.

## 5. Gaussian splats

**Goal.** Splats as an ordinary scene node that works with the engine's depth,
fog, physics and XR, rather than a separate viewer.

**Order.** GPU sorting and depth compositing with one compressed format. Then fog
and XR. Then level of detail and streaming through the content tooling (332 to
347).

**Notes.** The engine's `sort.glsl` is a particle sorter; a radix sort is likely
needed for millions of splats. PlayCanvas reads PLY, SOG and the glTF
`KHR_gaussian_splatting` extension, among others. Choose a format after checking
its specification and licence.

**Risks.** Overdraw on phones and headsets. Sorting is per eye in XR. PlayCanvas
has a long lead, so matching it on splats alone is not the aim.

**Measure.** Frame time by splat count against PlayCanvas, on a desktop, a Galaxy
S25 and a Quest 3.

**Drop if** no planned product needs splats.

## 6. Space warp headset check

**Goal.** Confirm patch 289 on a Quest: render at half rate and let the browser
synthesize the frames between.

**Check.** The session grants `space-warp`, motion direction is right in both
eyes, and artifacts are acceptable around hands, transparent objects and fast
head turns. Transparent objects' motion and `deltaPose` are not covered.

**Measure.** Frame rate and GPU time with it on and off, in the same scene.

**Also.** Update "Field position" and "Future opportunities" in
`webgpu-patch-stack.md`, which still describe space warp as future work.

## 7. Later bets

- **Virtual geometry.** Chrome 157 is reported to add 64-bit atomic minimum and
  maximum on `atomic<vec2u>`, which helps to rasterize very small triangles in
  compute. Taken from a search summary; confirm the feature, its limits and other
  browsers first. Needs item 4.
- **HTML in the scene.** Chrome 157 is reported to ship HTML-in-Canvas, which
  could put live web UI on in-world panels. Confirm WebGPU and XR behaviour, and
  plan for browsers without it.

## Not planned

- Matching PlayCanvas's 0.6 MB download. A native engine in WASM will not get
  there.
- Multiview, foveation, and depth on WebGPU XR sessions. They wait on the
  specification or on browsers; see the limitation ledger in
  `webgpu-patch-stack.md`.

## Upstreaming

Items 3 and 4 change shared renderer code, which every weekly sync has to replay.
Offer general fixes to Godot as they prove themselves, starting with the
capability fallbacks listed in `webgpu-patch-stack.md`.
