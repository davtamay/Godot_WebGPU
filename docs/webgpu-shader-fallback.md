# Run-time shader fallback (roadmap item 2)

Status: in the engine and on by default. An export contains the shader module if
it is next to the editor, and a material whose shader was not baked appears after a
short wait: 1.9 s for the first and 0.7 s for later ones in a busy scene on a
Galaxy S25, against a limit of 3 s. `shader-module.yml` builds, tests and
releases the module that belongs to each state of `webgpu-stack`.

## The problem

`ShaderRD` builds a shader version from GLSL templates plus the material's own
code. The export runs glslang, about 25 SPIR-V passes and Tint on every
version it can find, and ships the WGSL. A version it did not find
(`StandardMaterial3D.new()` with a new feature set, a shader written as text at
run time) reaches `_compile_version_start`, which prints an error and returns.
The web build has no compiler: `modules/glslang` is only built for Vulkan,
D3D12 and Metal, and Tint has only ever run as a program on the export machine.

What the player then sees is not always "nothing", as
`webgpu-game-authors.md` says. By the code, both 3D renderers replace a
material whose `shader_data->is_valid()` is false with the default material
(`_geometry_instance_add_surface`), so the object is drawn in plain grey, and
only its next-pass and overlay materials are left out.

## Design

### Parts

| Part | Where | Native or ours |
|---|---|---|
| Module: glslang + SPIR-V passes + Tint, one C function | `misc/webgpu_scripts/shader_module`, built separately from the engine | glslang and Tint are third-party; the passes are the baker's own source files |
| Worker | `shader_worker.js`, in one file with the module's code | Web Worker, `WebAssembly` |
| Page glue: asks the worker, stores results | `$GodotWebGPUShaderFallback` in `library_godot_webgpu.js` | `fetch`, Cache Storage |
| Pending state and requests | `shader_fallback_webgpu.cpp`, `ShaderRD`, the material storage, the draw loops | ours |
| Building the baked form from SPIR-V + WGSL | `RenderingShaderContainerWebGPU`, the exporter's own class | ours |

### What runs, and where

The unit is one **variant** of a shader, both stages together, because one pass
fits the vertex stage to its fragment stage.

1. The render thread sets up a material's shader. The export has no file for it.
   The version becomes **pending**: no RID, pipeline or uniform set is created.
   The engine builds the GLSL of the variant it needs first and queues a
   request, named by the cache file's path and the variant's place in it. The
   path holds a hash of the engine's templates and one of the material's code.
2. Once per frame the render thread hands the requests to the page. The glue
   looks in Cache Storage. A hit skips to step 5.
3. On the first real miss of the session the glue starts the worker, which
   fetches the module and compiles it while it arrives. Later misses reuse it.
   The worker ends after 30 s without work, which returns its 50 MB.
4. The worker compiles one variant at a time and answers with the SPIR-V and
   WGSL of each stage.
5. At the start of a frame the render thread takes the answers. It turns the
   module's into **what the export would have baked**, with the exporter's own
   code, and hands that to the glue to store. It keeps it for the session too.
6. A shader whose first variant is there is set up again by
   `MaterialStorage::shader_set_code`, the path of a game that edits a shader
   while it runs, and updates its materials and their instances. A later
   variant is added to the version in place, and its users are drawn again.
   Patches 256 and 269 cover the browser's own pipeline compile from here on.

Strings and byte arrays are copied between the engine heap, the page and the
worker. Nothing refers to a version while it waits, only to the material
storage's shader and a name made of hashes. So a shader changed or freed
meanwhile needs no bookkeeping: its answer is kept and not used.

Everything the page does ends in an answer: the module has 60 s to load and 30 s
for each variant. A shader that fails gives the error and the default material
of an export without the module. A module that does not load is not tried again
in that session; a worker that crashes or hangs is replaced for the next shader.

A page can take over with `window.__godotWebGPUShaderFallback(variant, stages)`,
which returns a promise of the finished shader, of the module's result, or of
null. The tests use it. It has to answer every request: until then the engine
counts the shader as on its way (see below).

### Pending is its own state

Patch 269 skips the draws of a pipeline that is compiling. It starts from a
pipeline, and a pending version has none, nor a shader RID. So a version is one
of four things: **ready**, **pending**, **failed** (the present error, once), or
a **hole** (a variant the exporter left out because the platform cannot express
it, which never starts a request). `ShaderData::is_pending()` tells the
renderers to leave out what the shader draws where they would use the default
material:

| Shader of | While it waits |
|---|---|
| A 3D surface | Not drawn. The instance still counts as a user of the material, which is what brings it back |
| A next pass or overlay | Only that pass is missing |
| A canvas item | Not drawn |
| A sky | The sky before it, and its light. The first sky of a scene: the default sky (black) |
| Particles | The system starts when the shader is there |
| A fog volume | Left out |
| A drawable texture's blit | The blit does not happen, with a warning: it cannot be repeated later |

The pipelines of a sky, fog, particle, blit or canvas item shader compile
synchronously when they are first bound. Next to a background compile that can
lose the device on some phones (Adreno 830). So `WebGPUShaderFallback` keeps the
answer for such a shader until no background compile runs, and hands out no scene
shader in the same frame. The first draw can be a frame later, so the driver
also starts no background compile in the next frames (`announce_sync_compile`).
After 2 s it hands out no scene shader at all, so the
background compiles run dry. The limit is 60 s, for a compile that never ends.
The driver tells which kind a shader is (`compiles_in_background`).

The engine's own effects cannot wait like that: one that a settings change
switches on compiles at once. So a variant counts in
`window.__godotWebGPUCompilesPending` from its request until it is handed out,
and for a few frames more, until its pipelines count themselves. A game that
waits for 0 before it changes settings, as the guide for game authors says, does
not change them between two late shaders. The loading screen does not wait for
these shaders.

A sky that waits keeps the look and the light of the one before it
(`SkyRD::_keeps_last_sky`). The old material cannot draw it, because usually
nothing refers to it any more, or because it is the same one with new code. So a
small shader of the engine draws the background from the radiance, the map of the
sky that lights the scene, and the map itself is not redrawn. It is
`radiance_size` texels wide (256 by default), so small details are blurred for
that moment.

Several shaders are often ready at once. A frame works on them for about 2 ms,
and at least one step: sending a request, taking an answer, handing one out.

What the renderer draws once and keeps (one-shot reflection probes, SDFGI) is
drawn again until nothing in it waits, as in patch 431. A game in low processor
mode keeps drawing while a shader waits, and while pipelines compile in the
background. The second was missing for every WebGPU game: those compiles only
advance in frames, so with nothing moving they stopped and the picture stayed
unfinished.

Only the shaders of a project's materials can wait. The engine's own are needed
at once, and one that is missing means a wrong export.

### Only the variants that are needed

A scene material has 28 baked variants on either renderer; a first draw uses
two (colour, and depth or shadow). The S25 needs 0.75 s for two and 3.5 s for all
of Mobile's. So scene and canvas shaders name a **base variant**
(`ShaderRD::set_late_base_variant`), the one their set-up reads, and a version
is pending only until that one is there. The draw loops ask for any other when
they first want to draw with it, and leave out that draw until it has come:
the object is there before its shadow. The variant that stands in while a
pipeline compiles (the ubershader) is never asked for, as it would take longer
than what it bridges. Skies, particles, fog and blits have few variants, so they
ask for all of them.

Turning on a feature that needs other variants (TAA, for one) makes objects wait
again until those are there.

### Matching the baked output

- The module compiles the same files as the exporter: the vendored glslang,
  `spirv_preprocess.cpp`, and `shader_passes_webgpu.cpp`, which holds the passes,
  their order and the binding numbers. A pass added there reaches both.
- `shader_source_webgpu.cpp` holds what happens to the GLSL before that: which
  variants the WebGPU runtime can select, and the edits a bake makes. The
  exporter uses it; a run-time compile has to go through it as well, or a scene
  shader is compiled without `WEBGPU_SCENE_BAKE`.
- The module's first line names its version, a hash of the sources that decide
  its output (`drivers/webgpu/shader_module_version.py`). The editor holds the
  one it was built with, and an export refuses another. It is part of the name
  of the page's cache, as is the engine's.

### Nothing extra without a miss

The export writes the module's files beside the game and their names and version
into the page's configuration. Nothing fetches them until step 3: no preload, no
entry in the PWA's list of files to cache. The test plays an export with the
module that lacks no shader, and one whose shaders are stored from an earlier
visit, and fails on any request for the module.

### Misses in development (done)

A debug build reports each missed material shader once, with the file it came
from or its render modes, and keeps its code. The page saves the list as
`webgpu_shaders.missed`; the next export compiles every shader in it, so a miss
found in testing is a baked shader in release. How to use it:
[webgpu-game-authors.md](webgpu-game-authors.md).

| Part | Where |
|---|---|
| Remembers which shader code a version was made from | `MaterialStorage::shader_set_code` opens a scope, `ShaderRD::_version_set` stores its source |
| Reports and queues a miss | `drivers/webgpu/missed_shaders_webgpu.cpp`, called where `_compile_version_start` gives up |
| Keeps and saves the list | `library_godot_webgpu.js`, once per frame with misses |
| Bakes the list | `ShaderBakerExportPluginPlatform::get_extra_shader_codes`; each code becomes a shader for a moment and takes the path of every other material |

It records Godot shader code, not the GLSL made from it: that survives engine
changes, and the exporter makes the variants from it as for any material.
Release builds contain none of the recording code. With the module, the same
report can also give the wait a miss caused.

### The export setting

**Shader Baker > Missing Shaders** (`shader_baker/missing_shaders`): *Compile
in the Browser*, the default, or *Report an Error*. The export takes
`godot.shader_module.js` and `.wasm` from beside the editor, or from where
`GODOT_SHADER_MODULE_PATH` points; without them it names the release that has
them in a warning and goes on without. It compresses them like the engine's
files. An export that does not bake shaders does not take them.

It is the default because a game with no missing shader downloads nothing more
for it, and one that has some shows them instead of a grey object. The cost is
3.4 MB more in the exported folder, 0.9 MB compressed. A preset saved before
the option existed gets the default too. The test projects set *Report an
Error*, so that a shader missing from a bake stays a failure there. A third value that fetches the module in the background after the game has
started, for games built on player content, is left for when one asks for it.

### Security

The worker compiles shader text the game itself produced. A page with a strict
content security policy must allow `wasm-unsafe-eval` and its own workers,
which the engine needs already in the threaded build. If the worker or module
does not load, shaders fail with the present error. The stored shaders are in
the origin's Cache Storage, at most 500 per game, which other pages of the same
origin can write to, as they can to the game's saves.

## Alternatives

| Approach | For | Against | Verdict |
|---|---|---|---|
| **A. Separate module, loaded on a miss** | Any shader; nothing extra without a miss; works offline once cached | A second toolchain to build and keep in step; new pending state | Proposed |
| B. glslang and Tint inside the engine | No worker protocol; simplest engine code | Every player pays for it, against a roadmap that wants a smaller download; compiles on engine threads, and on the page's main thread in the single-threaded build | No |
| C. Ship an ubershader for standard materials | No wait at all; no compiler | Custom shaders not covered; feature sets change bindings and render modes, so it is a family of large shaders; slow on phones | No |
| D. Compile on a server | Smallest client | Hosting, latency, offline play breaks, shader text leaves the device | No |
| E. Record misses and bake them | Small; no wait for players; no new runtime | Only finds what testing plays; cannot help shaders made from player data | **Do it as well**, and first |
| F. naga or another GLSL to WGSL translator | One step, perhaps smaller | Different bindings and code from the baked shaders; Godot's GLSL uses features to be proven one by one | No |

A and E answer different questions. E removes the misses a developer can find.
A covers the ones nobody can: user-made shaders, and materials that depend on
data.

## Prototype results

Measured on 2026-12-25. The code is in `misc/webgpu_scripts/shader_module/`.

### Size

Brotli 11. The small build is the proposed one.

| Build | `.wasm` | `.wasm`, Brotli | `.js` and worker, Brotli | Download |
|---|---|---|---|---|
| Small, `-Oz` | 3,371,485 | 874,312 | 4,455 | **878,767 bytes (0.88 MB)** |
| Fast, `-O2` | 5,762,897 | 1,165,032 | 4,757 | 1,169,789 bytes (1.17 MB) |

A build from freshly fetched sources in another folder came to 873,403 bytes
for the `.wasm` and passed the same checks. The two differ in length because
144 source paths of the build folder are stored in the file. They have to be
mapped away (`-ffile-prefix-map`) before the module's hash can serve as its
version.

### Compile time on a desktop

Headless Chromium on 4 cores of an Intel Xeon server, idle. Median of five cold
runs; each run gets a module copy with different bytes, because the browser
otherwise shares compiled code between runs. The download is not included.

| Work | Small build | Fast build |
|---|---|---|
| First lit Mobile material: colour and shadow, 4 stages | **794 ms** | 755 ms |
| The same with its fallback shaders, 8 stages | 1,017 ms | 1,007 ms |
| First lit Forward+ material: colour and depth, 4 stages | 995 ms | 962 ms |
| Mobile colour and shadow again, module warm | 200 ms | 216 ms |
| All 56 Mobile stages of one material, one run | 3,920 ms | 3,387 ms |

Compiling the module (about 13 ms small, 43 ms fast) and starting the worker
(5 ms) come on top. Most of a first compile is the browser preparing the
module's own functions, so later materials cost about a quarter. The module's
heap reaches 46 MB for Mobile and 67 MB for Forward+. The fast build gains 5% on
a first miss for 290 KB more, which is why the small one is proposed.

### Compile time on a Galaxy S25 Ultra

SM-S938U1, Android 17, the Claude app's web view (Chromium 159), not Chrome
itself. One session, medians of five cold runs, the range in brackets. No stage
failed.

| Work | Small build | Fast build |
|---|---|---|
| **Total after the download, first lit Mobile material** | **746 ms** | 1,059 ms |
| Its 4 stages alone | 727 ms (661 to 754) | 1,030 ms (758 to 1,405) |
| The same with its fallback shaders, 8 stages | 1,008 ms (952 to 1,645) | 1,676 ms (1,235 to 1,803) |
| First lit Forward+ material, 4 stages | 1,486 ms (972 to 1,572) | 1,229 ms (1,191 to 1,249) |
| Mobile colour and shadow again, module warm | 172 ms | 174 ms |
| All 56 Mobile stages of one material, one run | 3,515 ms | 5,278 ms |

The very first worker of each build took 134 to 144 ms to start instead of about
7, so a real first miss is nearer 0.9 s. The fast build always ran second, on a
warmer phone, so its times do not show that it is slower; nothing here speaks
for its larger download either. The browser's own compile of the WGSL and the
game running at the same time are not included.

### Match with the baked output

`verify.mjs` compiles the GLSL that real bakes of the test fixture used and
compares the results with what the exporter shipped.

| Check, small build | Mobile | Forward+ |
|---|---|---|
| Distinct shader stages | 588 | 720 |
| SPIR-V identical to the byte | 588 | 720 |
| Binding layout and constant IDs equal | 588 (5,197 entries) | 720 (7,797 entries) |
| WGSL identical to the byte | 533 | 686 |
| WGSL identical except for the order of functions | 55 | 34 |
| Failed or crashed | 0 | 0 |
| Fixture picture, pixels that differ | 0 | 0 |

Tint does not write functions in a fixed order, and the native exporter has the
same variation from run to run. The check was shown to fail on a changed number
and on a moved binding. The fast build passes on all 1,308 stages too.

The pictures were made by replacing the WGSL in an export with the module's and
drawing both exports on SwiftShader. The fixture has a lit box, a glass sphere,
a shadow, a sky and a label; particles were left out because they move. An
earlier small build made that WGSL; the final build's differs from it only in
the order of functions.

### After merging patches 450 to 458

The stack had gained a pass (`apply_sampler_lod_bias`). The script
that copied the passes into the module picked it up but not its constants, so the
module would not have built. Shared files have replaced the script since.
Repeated on the merged tree with the small build (`.wasm` 875,404 bytes with
Brotli), against a fresh bake: SPIR-V and layouts equal for all 588 Mobile and
720 Forward+ stages (5,333 and 7,933 entries), WGSL equal except for the order
of functions in 42 of them, no differing pixel on either renderer. The module
from before the merge fails the same check on its bindings. Times were not
measured again.

### As shipped

The module compiles whole variants since patch 461, which fits a vertex stage to
its fragment stage, and maps its source paths away, so that a build does not
depend on its folder. The small build is 876,217 bytes with Brotli, and 4,820
for its `.js` with the worker: **0.88 MB**. Against a fresh bake:

| Check | Mobile | Forward+ |
|---|---|---|
| Distinct variants, stages | 333, 607 | 457, 730 |
| SPIR-V identical to the byte | 607 | 730 |
| Binding layout and constant IDs equal | 607 (5,523 entries) | 730 (8,027 entries) |
| WGSL identical to the byte | 593 | 720 |
| WGSL identical except for the order of functions | 14 | 10 |
| Failed or crashed | 0 | 0 |

### In a running scene on a Galaxy S25

The page of `shader_fallback_phone/build.sh` on 2026-12-26, in the Claude app's
web view (Chromium 159) at 1614x634: 300 moving lit objects on the Mobile
renderer. One run of each visit. Times are from making the object to its colour
on the screen, checked about every 90 ms.

| Object | First visit | Worst frame | Second visit | Worst frame |
|---|---|---|---|---|
| Coated ball (starts the module) | **1,852 ms** | 67 ms | 587 ms | 42 ms |
| Waving pillar (own shadow variant) | 746 ms | 33 ms | 388 ms | 25 ms |
| Glowing box (transparent) | 680 ms | 58 ms | 379 ms | 33 ms |

The first contains 446 ms to load the module and 742 ms to compile. What the
second visit still needs is mostly the browser's own pipeline compile, which a
baked shader needs too. Frames kept their median of 8.3 ms (120 per second)
throughout; the worst before and between the objects was 8.5 ms. The second
visit loaded no module and compiled no variant.

### Ten kinds of shader on a Galaxy S25 Ultra

A test page with the engine of patch 511 on 2026-12-27, in the Claude app's web
view (Chromium 159) at 822x1460, Mobile renderer. One run of each visit. Both
passed with no error: every shader showed its expected colour.

| Shader | First visit | Longest frame | Second visit | Longest frame |
|---|---|---|---|---|
| Standard material, clearcoat and rim (starts the module) | **1,979 ms** | 54 ms | 367 ms | 37 ms |
| Custom lit shader | 625 ms | 41 ms | 293 ms | 25 ms |
| Transparent material | 492 ms | 32 ms | 325 ms | 45 ms |
| Shader at the limit of 16 varyings | 159 ms | 19 ms | 102 ms | 25 ms |
| Textured, triplanar, normal map | 675 ms | 42 ms | 325 ms | 41 ms |
| Moving vertices, metallic | 642 ms | 42 ms | 335 ms | 39 ms |
| Unshaded, grown | 183 ms | 30 ms | 93 ms | 21 ms |
| Particle shader | 687 ms | **87 ms** | 592 ms | **62 ms** |
| Sky shader | 92 ms | 50 ms | 78 ms | 54 ms |
| Sky shader, changed code | 85 ms | 52 ms | 11 ms | 52 ms |

The median frame stayed at 8.3 ms (120 per second). Four frames of the first
visit and three of the second took over 50 ms; one more did before the first
shader was asked for. The scene was never black while a sky compiled, and the
light on the other objects did not change.

The run does not prove that the device can no longer be lost on Adreno 830: that
was rare and a matter of timing. The page changes no graphics setting either, so
the count of patch 511 was tested only on a desktop with SwiftShader.

### Not measured

- Chrome itself on the S25, slower phones, slow connections, and a full game.
- Other GPUs and browsers, in particular Safari.
- The browser's own compile of the WGSL, which comes after the module's work
  and is the same for a baked shader.

### Running it on a Galaxy S25

`bench.html` runs both builds and writes a result that can be copied. To make
the folder it needs, from a checkout with `emcc` active:

```bash
M=misc/webgpu_scripts/shader_module; W=../shader-module-work
bash $M/build.sh $W -Oz && bash $M/build.sh $W -O2
mkdir -p $W/page/Oz $W/page/O2
cp $W/build-Oz/godot.shader_module.{js,wasm} $W/page/Oz/
cp $W/build-O2/godot.shader_module.{js,wasm} $W/page/O2/
cp $M/bench.html $W/page/index.html
```

`bench_corpus.json` goes beside `index.html`. `make_corpus.py bench` makes it
from a bake by an editor that has the scratch patch `corpus-dump.patch`; no
shipped code contains that patch.

1. Connect the phone by USB with USB debugging on.
2. `python misc/webgpu_scripts/serve.py $W/page`
3. `adb reverse tcp:8060 tcp:8060`
4. Open `http://localhost:8060` in Chrome on the phone. Leave the phone cool,
   above 50% charge, power saving off, and the page in front.
5. Wait for "Done", press "Copy results", and send the text.

### When to drop it

Wait on a phone = download of 0.88 MB + "Total after the download" on the page.
At 20 Mbit/s the download is about 0.35 s, at 5 Mbit/s about 1.4 s. Proposed
limits for the first lit Mobile material, small build:

- up to 3 s after the download: go on;
- 3 to 6 s: only as an export option that is off by default;
- more than 6 s, or a crash: drop the module and keep the miss log (E).

The S25 Ultra took 0.75 s, so the module goes on.

Later sessions read the WGSL from the cache and wait for neither.

A side finding: a Forward+ export on a device whose sampled-texture limit is 16
falls back to Mobile and then misses every scene shader. The module would be
needed for all of them there. Baking both renderers is the better cure.

## Order of the engine work

1. Miss log and `webgpu_shaders.missed` (E). **Done.**
2. Shared pass and source-preparation files. **Done.** The exporter hands Tint
   the same 1,501 modules as before the move, 114 of them for native subgroups,
   and the same 430 with the FP16 variants off. The module still matches all
   1,308 stages, with no differing pixel on either renderer.
3. Pending state. **Done.** `shader-fallback-smoke.mjs` has a page that holds back
   the shaders of a complete export. Before they arrive the objects are absent and
   the console is clean. Afterwards every pixel is that of the complete export.
4. Glue, worker, cache and export option. **Done**, off by default at first. The same test
   now plays the real module: the picture of a complete export on the first
   visit, and on the second without the module; a lit object with its shadow; no
   request without a miss; and the present error for a module that is absent,
   damaged, never loads or crashes.
5. Before it can be the default: a running scene with missing shaders on the S25
   (**done**, within the limit), and the module in the releases, built by CI
   (**done**: `shader-module.yml`, once it runs on `webgpu-stack`). `shader_fallback_phone/build.sh`
   exports a page for the first. A crowd of 300 lit objects moves while three
   materials are made that the export lacks, and the page times when the colour
   of each is on the screen and how long the frames took meanwhile.

`shader_rd.cpp`, `material_storage.cpp` and the two forward renderers are
shared files, so 3 and 4 are `[shared]` patches.
