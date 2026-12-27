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
| Engine download, Brotli | Behind: about 7.3 MB (5 to 5.6 MB profiled) against 0.6 MB |
| Materials made at run time | Close: a shader the export never saw is compiled in the browser and draws after a wait, 2.0 s for the first and up to 0.7 s for later ones on a Galaxy S25 Ultra |
| Gaussian splats | Behind: none here |
| Safari | Blocked, not unknown: WebGPU's API is present with no flag needed, but GitHub's hosted macOS runners give the browser no GPU to back it (confirmed 2026-12-27, see item 0) |

## Order

| # | Item | Size | Depends on | Status |
|---|---|---|---|---|
| 0 | Scoreboard and Safari test | Small | - | Started: scoreboard counts are live and CI-gated (`webgpu-scoreboard.md`); Safari checked and blocked on GitHub's macOS runners (see item 0) |
| 1 | One-command shipping | Medium | - | Works on the test game, on Windows, and on a real game with Mobile: `ship-web.py` (`webgpu-shipping.md`); its first picture on a Galaxy S25 comes 38% sooner. Open: a real game with Forward+ |
| 2 | Run-time shader fallback | Medium to large | - | **Done**, on by default; about 2 s for a first missing shader on the S25 Ultra (limit 3 s); a workflow releases the module |
| 3 | Persistent instance data | Medium to large | 0 | Started: draws reuse their push constants (509), mapped buffers are one copy (512), Mobile skips records that did not change (516, 517) and draws objects that look alike (534) and their shadows (536) in one go. Forward+ still builds all records |
| 4 | GPU culling through cached bundles | Large | 0, 3 | Not started |
| 5 | Gaussian splats | Large | 0 | Not started |
| 6 | Space warp headset check | Small | headset | Code in patch 289 |
| 7 | Later bets | - | 4 for virtual geometry | Not started |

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

**Result, 2026-12-27.** Not done; both halves are partway.

The scoreboard half is live: `work.mjs` counts calls, draws and uploads for
this engine against PlayCanvas and gates a 2% regression in CI, dated and
updated for patches 509 and 512 ([webgpu-scoreboard.md](webgpu-scoreboard.md)).
It counts, by design; it does not yet touch download size, first picture,
CPU/GPU frame time, or memory, and nothing unifies it with the single-engine
timing tools (`capture-benchmark.mjs`, `cold-visit.mjs`, `compare-startup.mjs`,
`compare-scene-cost.mjs`) into one command or one report. Those four need a
physical Android device today and never run PlayCanvas, so wiring them in is
still ahead of us.

The Safari half: checked on a GitHub-hosted macOS runner (`macos-26`, Safari
27.2, no engine build needed for this check). `navigator.gpu` and
`getPreferredCanvasFormat()` are both present with no flag required, but
`requestAdapter()` reliably resolves to null, trying both stock settings and
the WebKit experimental-feature preference keys other WebKit CI uses.
`system_profiler` and `ioreg` show why: the runner reports as
`Model Name: Apple Virtual Machine 1`, `Chip: Apple M1 (Virtual)`, with no
display or GPU device at all in the guest - the same reason Chromium needs a
software adapter in this CI (see `webgpu-testing.md`), except WebKit has no
software-adapter path reachable from web content. Real Safari cannot be
exercised end to end on GitHub's hosted macOS runners as a result. Per the
plan, the iOS Simulator was not tried, since macOS did not work first; it
would need the same GPU passthrough GitHub's macOS runners lack today.
**Real iPhones are still untested** - no Apple device is available to this
project. Probe: `misc/webgpu_scripts/safari_probe/` (`claude/safari-webgpu-probe`
branch; dispatch-only, not folded into the permanent stack since re-running it
would not change the answer without different runner hardware from GitHub).

The boot/2D/Mobile/Forward+ Safari comparison this item calls for therefore
has nowhere to run yet; it stays blocked, not planned, until either GitHub
offers a GPU-backed macOS runner or this project gets access to real Apple
hardware.

## 1. One-command shipping

**Goal.** One release action that plays the game's routes, records pipelines,
builds the profiled template, trims shaders, compresses, and compares
screenshots with the full build.

**Built.** `ship-web.py`; `webgpu-shipping.md` says how to use it. Routes do not
decide what is left out of the engine. A scan of the project's files does, and
routes only add to it, record pipelines and test the result. What they do not
reach is an error unless the routes file gives a reason. Templates are cached
under a hash of everything that decides them, and built by this machine or by
GitHub Actions.

**Can routes be trusted?** Seven faults were put into the test game, and none
shipped: a scene no route shows, a class created by a computed name in it, the same behind
a key no route presses, a needed class stripped by hand, a script that does not
load, a misspelled class in the keep file, and an object in another color. CI repeats the
first two and the script on every push. Still not seen is a state no route
reaches inside a scene it shows: the engine has its classes, its look is untested.

**Measured** on the test game with software rendering: the engine's Brotli size goes from
7.64 to 5.46 MB (-28.5%), and the pictures are the same as the full engine's. A new
profile compiles in 5 to 16 minutes; an unchanged one is taken from the cache in
under a second. With threads the pictures are the same too, and the game still
starts during the download.

**A real game** (2026-12-27): Glowline, a racing game with rain, particles and a moving camera,
ships. The download goes from 11.05 to 9.19 MB (-16.8%), 140 of 141 recorded shaders are
trimmed, and the menu, a race, the pause and a second track look the same as with the full
engine, to the pixel. At first 54 to 100% of each picture moved between two runs, too much to
compare; on the steady clock (542) nothing does. This was a copy that uses Mobile instead of
Forward+, without one material's rim, on a software GPU, which has too few texture slots for
the original.

**Windows** (2026-12-27): `ship-web-windows.yml` ships the test game from a plain folder and
from one with spaces and characters of other scripts, once as an installable game that has to
start without a network. The pictures are the same and the download is 24.8% smaller. It found
a data race in the editor (546), which now and then failed an export.

**Galaxy S25** (2026-12-27): the same copy without threads, three starts of each build in the
Claude app, the files already in memory, so without the download. The release has the shaders
that this phone recorded, because a recording is only used where the GPU features are the same.

| First picture after | Full engine | Release | |
|---|---|---|---|
| first start, nothing cached | 4.80 s | 2.96 s | -38% |
| second start | 5.07 s | 2.68 s | -47% |
| third start | 4.34 s | 2.56 s | -41% |

91 recorded pipelines compiled, 86 were used and none failed. It is one run on one phone.

**Open.** The same game with Forward+, on a computer with a graphics card. The GitHub build started by an author, which needs the workflow on the default
branch. Combining it with Fast Start.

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

**Closed, 2026-12-27.** Patches 504 to 507 and 511 fixed what tests of the landed
fallback had shown. On a Galaxy S25 Ultra ten missing shaders of every common
kind then appeared without an error, a crash or a black sky. Left over: the first
particle shader still costs one frame of 62 to 87 ms, and other phones and Safari
are untested.

## 3. Persistent instance data

**Goal.** Lower CPU time per object, above all below 2,000 objects.

**How.** `_fill_instance_data` in `render_forward_clustered.cpp`, and its Mobile
counterpart, rebuild a 176-byte record for each visible surface in each list,
every frame. The driver then compares it with the last upload (124, 192). Give
each instance surface a permanent slot and write it only when it changes. Render
lists then hold 4-byte slot indices, so a new sort order moves 4 bytes per
element rather than 176.

**Two parts.** 30 to 60% of the uploads were not instance records but push constants:
of 3.6 MB a frame with 4,000 moving objects in Forward+, 2.2 MB. Patch 509 removes
those in the driver alone. What is left is the records, 1.7 MB in Mobile and
1.4 MB in Forward+.

**Not by splitting them.** A permanent part and one for each list need one more
storage buffer in the fragment stage. Forward+ already uses the 8 that WebGPU
guarantees. Whole records in slots that the surfaces keep need none there. A merged draw
needs a list of slot numbers, in the vertex stage, where there is room: Mobile has
it (534), Forward+ would need it.

**Measured, 4,000 objects that stand still, Mobile.** Slots take uploads from 1.7 to
0.4 MB a frame in the scoreboard's four frames and to 0.9 MB over 40: lights are
numbered by their distance to the camera, and when two swap, most records change.
CPU time does not change measurably, so slots alone are not worth landing. Filling
and comparing the records takes at most 1.7 of 7.6 ms there and 0.2 of 1.5 ms with
500 objects. That is what skipping unchanged records can save.

**Skipping them** (517) saves 0.7 to 0.8 of 8.2 ms with 4,000 objects that stand still
and under 0.1 of 1.7 ms with 500. With 4,000 moving objects it may
cost under 1%: 19.55 to 19.68 ms, slower in 11 of 16 pairs of runs. CPU of a sandbox
machine, eight interleaved runs each for the others. On a Galaxy S25 no gain shows
above the noise: there Mobile waited for the GPU.

**Merging draws** (534) removes that wait. Mobile drew each object by itself: 7,632
draws a frame for 4,000 objects that share materials, where Forward+ has 76. Now it
has 51. On a Galaxy S25, three rounds with pauses between the runs:

| 4,000 objects that stand still | Before | Merged |
|---|---|---|
| Shared materials, GPU | 16.5, 20.7, 26.0 ms | 6.4, 6.3, 6.4 ms |
| Shared materials, CPU | 8.8, 9.5, 10.2 ms | 3.6, 3.7, 3.7 ms |
| Shared materials, from frame to frame | 18.1, 24.1, 29.0 ms | 8.3 ms, the limit of the display |
| A material each, GPU | 16.4, 19.3, 26.3 ms | 15.2, 22.5, 22.6 ms |

The phone gets hotter with each round, which slows the old build down and not the
merged one. With a material each nothing but some shadows can merge, and CPU time does not change
measurably: 14.97 and 14.78 ms on a sandbox machine, faster in 4 of 8 pairs of
runs. The list costs 4 bytes of upload for each element drawn.

**Merging shadows** (536) also where materials differ, unless they change the shadow,
halves the draws of objects that have a material each: 7,572 to 3,767. Means of three
rounds on the Galaxy S25:

| A material each | CPU | GPU |
|---|---|---|
| 1,000 still | 3.3 to 2.9 ms | 6.4 ms both |
| 4,000 moving | 13.0 to 11.5 ms | 17.5 to 14.8 ms |
| 4,000 still | 8.1 and 8.7 ms, within the noise | 16.4 and 15.4 ms, within the noise |

On a sandbox machine 4,000 still objects take 8.59 instead of 11.23 ms of CPU time, faster
in 8 of 8 pairs of runs.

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
