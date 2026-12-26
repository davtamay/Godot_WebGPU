# Run-time shader fallback (roadmap item 2)

Status: in the engine, on Mobile and Forward+, behind the export setting
`shader_baker/missed_shaders`, which is **Off** by default. The gates pass on a
software renderer. Automatic becomes the default after a test of a real game on
a phone.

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
| Module: glslang + SPIR-V passes + Tint, one C function | its own `.wasm`, built separately from the engine | glslang and Tint are third-party; the passes are the baker's own source files |
| Worker | `shader_worker.js` | Web Worker, `WebAssembly` |
| Loader glue: starts the worker, caches results | `GodotWebGPULateShaders` in `library_godot_webgpu.js` | `fetch`, Web Crypto, Cache Storage |
| Pending state | `drivers/webgpu/late_variants_webgpu.cpp`, members of `ShaderRD` with small hooks in `shader_rd.cpp` | ours |
| Request queue; a container from SPIR-V + WGSL | `drivers/webgpu/runtime_shaders_webgpu.cpp` | ours |
| Module in the export | `package.py` puts it into the web template, `prepare_shader_module` checks it | ours |

### What runs, and where

1. The render thread asks for a version. The cache has no file for the group.
   The version becomes **pending**. No RID, pipeline or uniform set is created.
2. `ShaderRD` builds the GLSL of the variants the renderer needs first and
   applies the baker's source changes. The glue hashes stage, GLSL and module
   version, and looks in Cache Storage. A hit skips to step 5.
3. On the first real miss of the session the glue fetches the module, compares
   its SHA-256 with the one the export wrote into the page, compiles it and
   starts the worker. Later misses reuse it. The worker ends after 30 s without
   work, which returns its memory; the compiled module stays, so the next worker
   starts at once.
4. The worker compiles stage by stage and posts back WGSL plus the SPIR-V as
   glslang wrote it. The glue stores both.
5. The engine takes finished results from a queue at the start of a frame, on
   the render thread. It reflects the SPIR-V exactly as the exporter does,
   builds the same container, creates the shader, and marks the version ready.
6. The materials that use it are updated and their instances marked dirty, as
   after `shader_set_code`. From here on the shader is an ordinary one:
   patches 256 and 269 cover the browser's own pipeline compile.

Strings and byte arrays are copied between the engine heap, the page and the
worker. The worker owns the module's memory; nothing in the engine points into
it. Every request has a number that is never used again, and a version forgets
its numbers when it is freed or its code changes. A result nobody waits for is
dropped.

The glue sends the worker one stage at a time and keeps the rest. A crash
therefore loses one stage and not the queue. Three failures in a row, of the
download or the worker, end the attempts for this visit.

### Pending is its own state

Patch 269 skips the draws of a pipeline that is compiling. It starts from a
pipeline, and a pending version has none, nor a shader RID. Letting null RIDs
through instead fails in three places:

- `_create_pipeline` reports an error on a null shader.
- `PipelineHashMapRD::get_pipeline` stores an empty RID for a pipeline that
  could not be made and never tries again.
- `update_parameters` cannot build the material's uniform set.

So a version is one of four things: **ready**, **pending**, **failed** (the
present error, once), or a **hole** (a variant the exporter left out because
the platform cannot express it, which must never start a compile). The
renderers get one new question, `is_pending()`, at the places that now fall
back to the default material: pending means leave the surface out, but still
register the instance as a user of the material. That registration is what
brings the object back when the shader is ready.

Users that cannot leave a draw out need a decision each: canvas items are
skipped, a sky goes on showing the last one, fog volumes are
skipped and particles wait to start. A screen texture's blit shader is left out. What the renderer draws once and keeps (SDFGI, one-shot
reflection probes) must be drawn again, as in patch 431.

### Only the variants that are needed

A scene material has 28 baked variants on either renderer; a first draw uses
two (colour, and depth or shadow). Those two are requested first. Others follow
when the renderer asks for them, and the draw is left out until they arrive. No
pipeline is asked for before its variant is there, so the pipeline cache never
stores an empty one. Skies, fog, particles and blits create all their pipelines
at once, so they wait for all their variants.

The pipelines of a sky, fog, particle or canvas item shader compile
synchronously when they are first bound. Next to a background compile that can
lose the device on some phones (Adreno 830), so `take_late_variants` holds such a
result back until no background compile runs, and hands out no scene shader in the
same frame. After 2 s it hands out no scene shader at all, so the background
compiles run dry; that way the wait ends without breaking the rule. (It used to
go ahead after 10 s, which a slow machine reached. The limit is now 60 s, for a
compile that never ends.) Scene shaders compile in the background and are
otherwise taken at once. The driver tells which kind a shader is
(`compiles_in_background`), so there is one list. Canvas items were missing from
the first version of this rule; the gate found it by the engine's own warning
when the arrivals were spread over more frames.

A sky that waits keeps the look and the light of the one before it
(`SkyRD::_keeps_last_sky`). The old material cannot draw it, because usually
nothing refers to it any more, or because it is the same one with new code. So a
small shader of the engine draws the background from the radiance, the map of the
sky that lights the scene, and the map itself is not redrawn. It is
`radiance_size` texels wide (256 by default), so small details are blurred for
that moment. The first sky of a scene has nothing before it and stays black.

A variant that WebGPU cannot express is a hole here too: when the passes or Tint
refuse it, the version becomes ready without it, as after a bake. An error in the
GLSL, a crash or no answer fails the version.

### Matching the baked output

- The module compiles the same files as the exporter: the vendored glslang,
  `spirv_preprocess.cpp`, and `bake_passes_webgpu.cpp`, which holds the SPIR-V
  passes and their order. A pass added for the bake is in the module too.
- What a pass needs both stages for cannot run in the module, which sees one
  stage at a time so that stages can be shared, stored and lost one by one. There
  is one such pass, `pack_stage_interface`: it numbers what the vertex stage
  passes to the fragment stage without gaps, because phones allow 16 locations
  and the scene shaders reserve 15. The engine has both stages when it builds the
  container and numbers the WGSL there (`_renumber_stage_interface`), by the same
  rule (`get_packed_stage_locations`). A new pass over both stages needs the same.
- `shader_sources_webgpu.cpp` holds the changes made to the GLSL before a
  compile and the rule for variants the web can never select. The exporter and
  the engine at run time both use it. Without it a scene shader would be
  compiled without `WEBGPU_SCENE_BAKE`.
- The engine asks for the same Vulkan and SPIR-V versions the exporter's editor
  uses (`LANGUAGE_VERSION` and `SPIRV_VERSION` in `runtime_shaders_webgpu.cpp`,
  the first also in `verify.mjs`). With an older SPIR-V, Tint refuses most scene
  shaders.
- The module's version is a hash of its files. It names the browser's cache of
  compiled shaders, so a new module starts with an empty one. The build has no
  paths in it: two folders give the same bytes.
- The exporter refuses a module that does not belong to the engine build.
  `package.py` writes the commit into the template and refuses a module whose own
  sources have changed since it was built.
- One difference stays: the exporter removes a few unreachable `return` lines,
  which needs Tint twice more. At run time a diagnostic rule silences the
  browser's warning about them instead.

### Nothing extra without a miss

The export writes the module's files beside the game (`<name>.shaders.wasm` and
`.shaders.js`) and their hashes into the page's configuration. Nothing fetches
them until step 3: no preload, no entry in the PWA's list of files to cache. A
gate fails on any request for the module from an export without a miss.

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

`shader_baker/missed_shaders` has three values: **Automatic** (the module is fetched on the first
miss), **Preload** (fetched in the background after the game has started, for
games built on player content) and **Off** (left out; a miss gives the present
error). It starts as Off. The S25 needs less than the 3 s allowed after the
download, and the gates prove that an export without misses requests nothing
extra and that a module that fails leaves the game running with the present
error. What is missing for Automatic as the default is a real game, played on a
phone (see "Trying a game on a phone").

### Security

The worker compiles shader text the game itself produced. A page with a strict
content security policy must allow `wasm-unsafe-eval` and its own workers,
which the engine needs already in the threaded build. If the worker or module
does not load, versions fail with the present error.

### The phone test

`misc/webgpu_scripts/shader_fallback_phone` is a scene that runs and gets ten
materials one after another that the export never saw. The page around it times
each one, checks its color, watches that it does not vanish again, counts long
frames and errors, and gives a verdict and a text to copy. Open it once for the
download and the compiles and a second time for the browser's cache. It is a test
scene and not a game: it says nothing about a busy one.

```bash
S=misc/webgpu_scripts/shader_fallback_phone
python3 $S/pack.py <editor> <single-threaded release template with the module> ../phone-test
node $S/play.mjs ../phone-test   # Both visits, on SwiftShader.
```

`../phone-test` can be served by any HTTPS host. `play.mjs` is also the only gate
in which objects come into a game that already runs; it found two faults that a
start-up scene cannot show:

- While a pipeline compiles, the driver can draw with a ready one of the same
  shader and state. It took one made for plain meshes for a particle system,
  which drew the particle's mesh at the node before the particles had started.
  MultiMeshes take the same path, and it does not depend on a miss. Pipelines
  now stand in for each other only if they read their instances the same way
  (`render_pipeline_set_surface_key`).
- A late particle shader compiled synchronously next to background compiles (see
  "Only the variants that are needed").

**Phone result, 2026-12-26** (Galaxy S25 Ultra, Adreno 8xx, Mobile, engine
`fd9364492`): both visits passed, without errors and without a lost device.

| | First visit | Second visit |
|---|---|---|
| The seven 3D materials after | 0.23 to 1.6 s | 0.14 to 0.53 s |
| Particles, sky after | 0.75 s, 0.13 s | 0.68 s, 0.14 s |
| Frames longer than 50 ms (none before) | 13 | 4 |
| Longest frame (13 ms before) | 88 ms | 84 ms |

It showed two problems. Both were fixed after that run, and the phone has not
seen the fixes yet:

- **Long frames**, on the second visit too, so neither the download nor the
  compiler was the cause. A CPU profile with function names (see below) showed
  that a third of their time went to `_rename_reserved_words`, which searched the
  text of a shader once for each of 25 words, and that a frame took in every
  shader that was ready. The text is now read once, and a frame works on such
  shaders for about 2 ms (`FRAME_BUDGET_USEC`), but at least one step. On a
  desktop CPU the time in frames with more than 20 ms of work fell from 421 to
  181 ms, and the longest from 74 to 50 ms. The rest is one step for one shader:
  reading its SPIR-V, and the browser's `createShaderModule`.
- **The sky was black and its light missing** while its shader compiled, so the
  whole scene got darker. A sky now goes on showing the last one (see "Only the
  variants that are needed"). The page fails if a sky place is black or the light
  on the other objects changes too early. The engine without the fix fails it.

To profile, link a template without `-Wl,-s` in `SConstruct` and with
`--profiling-funcs`; otherwise functions have only numbers.

### Trying a game on a phone

1. Build the module and put it into the template of the same engine commit:

   ```bash
   bash misc/webgpu_scripts/shader_module/build.sh ../shader-module-work -Oz
   python3 misc/webgpu_scripts/shader_module/package.py add ../shader-module-work/build-Oz bin/godot.web.*.zip
   ```

2. In the export preset, choose the template under Custom Template and set
   Shader Baker > Missed Shaders to Automatic.
3. Remove `webgpu_shaders.missed` from the project for the test, or its shaders
   are baked and nothing is missed.
4. Export, open the game over HTTPS or `localhost`, and look for materials that
   scripts make. They appear after a moment. A second visit shows them sooner.

A template without the module, or of another commit, gives an export warning and
today's behaviour.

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

These sizes are from the prototype, whose files held 144 source paths of the
build folder. With the paths mapped away (`-ffile-prefix-map`) the small build is
3,365,660 bytes, 873,344 with Brotli, and two
builds in different folders are identical to the byte.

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

### Not measured

- Chrome itself on the S25, slower phones, and a phone that is busy with a game.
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
cp $W/build-Oz/godot_shader_module.{js,wasm} $W/page/Oz/
cp $W/build-O2/godot_shader_module.{js,wasm} $W/page/O2/
cp $M/bench.html $W/page/index.html; cp $M/shader_worker.js $W/page/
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
2. Shared pass and source-preparation files. No behaviour change; the bake
   census and `verify.mjs` prove it. **Done.**
3. Pending state: the object is absent, the console clean, and no empty pipeline
   is stored. **Done.** The gate holds the module back and compares with a scene
   without those objects.
4. Glue, worker, cache and export option. **Done.**
5. Gates (`shader-fallback-smoke.mjs`): zero requests without a miss; a miss
   becomes visible and matches the baked picture; module missing or crashing gives
   the present error. **Done**, for Mobile and Forward+.
6. The phone test on a phone: **done**, passed. The two problems it showed are
   fixed, but not yet tried on the phone. A real game on a phone, then Automatic
   as the default: **open.**

### Not covered

- The gates draw on a software renderer (SwiftShader). Times there say nothing
  about a phone.
- What a renderer draws once and keeps (SDFGI, a one-shot reflection probe) is
  marked for drawing again when a shader arrives, but no gate looks at it.
- XR.
- Shaders that a project makes on the RenderingDevice itself still need the
  exporter.
