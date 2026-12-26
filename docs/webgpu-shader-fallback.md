# Run-time shader fallback (roadmap item 2)

Status: standalone prototype done and measured on a desktop CPU and a Galaxy S25
Ultra, where it passes the limit set for it. The list of misses in development
builds is in the engine, and so is waiting for a missing shader. Nothing supplies
one yet: the module is not connected.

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

## Proposed design

### Parts

| Part | Where | Native or ours |
|---|---|---|
| Module: glslang + SPIR-V passes + Tint, one C function | its own `.wasm`, built separately from the engine | glslang and Tint are third-party; the passes are the baker's own source files |
| Worker | `shader_worker.js` | Web Worker, `WebAssembly` |
| Loader glue: starts the worker, caches results | new file under `platform/web/js/libs/` | `fetch`, Cache Storage |
| Pending state and requests | `shader_fallback_webgpu.cpp`, `ShaderRD`, the material storage | ours |
| Building a cache file from SPIR-V + WGSL | the module | ours |

### What runs, and where

Steps 1, 5 and 6 are in the engine. Steps 2 to 4 are the page's and not made yet.

1. The render thread sets up a material's shader. The cache has no file for the
   group. The version becomes **pending**: no RID, pipeline or uniform set is
   created. The engine asks the page once for the file, by its cache path.
2. The glue looks in Cache Storage. The path holds a hash of the engine's
   templates and one of the material's code. A hit skips to step 5.
3. On the first real miss of the session the glue fetches the module
   (streaming compile) and starts the worker. Later misses reuse it. The worker
   ends after 30 s without work, which returns its memory.
4. The worker compiles stage by stage and makes **the cache file the export
   would have shipped**. The glue stores it.
5. At the start of a frame the render thread takes the answers and keeps the
   files in memory (`drivers/webgpu/shader_fallback_webgpu.cpp`).
6. A shader with nothing left to wait for is set up again by
   `MaterialStorage::shader_set_code`, the path of a game that edits a shader
   while it runs. It finds the file like a baked one, and updates its materials
   and their instances. Patches 256 and 269 cover the browser's own pipeline
   compile from here on.

The page's side is one function, `window.__godotWebGPUShaderFallback(path)`,
which returns a promise of the file's bytes, or of null when it has none. The
engine looks for it once, at the start. Without it no version is ever pending
and a miss is the error it was. It must always answer in the end: null after a
time limit gives the error and the default material instead of a hidden object.

Strings and byte arrays are copied between the engine heap, the page and the
worker. The engine keeps a file for the session, because a material made in code
is often freed and made again. Nothing refers to a version while it waits, only
to the material storage's shader and a path made of hashes. So a shader changed
or freed meanwhile needs no bookkeeping: its answer is kept and not used.

An earlier plan patched finished variants into the live version, with a
generation number to drop late ones. Whole files and the existing path for
edited shaders do the same with no second way to build a shader. The price is
that a group's variants arrive together (see below).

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
| A sky | The default sky (black) |
| Particles | The system starts when the shader is there |
| A fog volume | Left out |
| A drawable texture's blit | The blit does not happen, with a warning: it cannot be repeated later |

What the renderer draws once and keeps (one-shot reflection probes, SDFGI) is
drawn again until nothing in it waits, as in patch 431. A game in low processor
mode keeps drawing while a shader waits. Turning on a feature that needs a
further group of variants (TAA, for one) makes shaders in use wait again, so
their objects disappear until it is there.

Only the shaders of a project's materials can wait. The engine's own are needed
at once, and one that is missing means a wrong export.

### Only the variants that are needed

A scene material has 28 baked variants on either renderer; a first draw uses
two (colour, and depth or shadow). The S25 needs 0.75 s for two and 3.5 s for all
of Mobile's. The engine now takes a whole file, so step 4 has to either answer
with a file that holds the first two, and holes for the rest, and then again
with the full one, or accept the longer wait. This is open.

### Matching the baked output

- The module compiles the same files as the exporter: the vendored glslang,
  `spirv_preprocess.cpp`, and `shader_passes_webgpu.cpp`, which holds the passes,
  their order and the binding numbers. A pass added there reaches both.
- `shader_source_webgpu.cpp` holds what happens to the GLSL before that: which
  variants the WebGPU runtime can select, and the edits a bake makes. The
  exporter uses it; a run-time compile has to go through it as well, or a scene
  shader is compiled without `WEBGPU_SCENE_BAKE`.
- The module's version is a hash of its file. It is part of the cache key, and
  the exporter refuses a module that does not belong to the engine build.

### Nothing extra without a miss

The export writes the module's files beside the game and their name, size and
hash into the page's configuration. Nothing fetches them until step 3: no
preload, no entry in the PWA's list of files to cache. A gate exports the
fixtures, plays them and fails on any request for the module.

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

One setting with three values: **Automatic** (the module is fetched on the first
miss), **Preload** (fetched in the background after the game has started, for
games built on player content) and **Off** (left out; a miss gives the present
error). It starts as Off. Automatic becomes the default once the S25 needs no
more than 3 s after the download, a gate proves that an export without misses
requests nothing extra, and a module that fails to load leaves the game running
with the present error.

### Security

The worker compiles shader text the game itself produced. A page with a strict
content security policy must allow `wasm-unsafe-eval` and its own workers,
which the engine needs already in the threaded build. If the worker or module
does not load, versions fail with the present error.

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
2. Shared pass and source-preparation files. **Done.** The exporter hands Tint
   the same 1,501 modules as before the move, 114 of them for native subgroups,
   and the same 430 with the FP16 variants off. The module still matches all
   1,308 stages, with no differing pixel on either renderer.
3. Pending state. **Done.** `shader-fallback-smoke.mjs` has a page that holds back
   the files of a complete export. Before they arrive the objects are absent and
   the console is clean. Afterwards every pixel is that of the complete export.
4. Glue, worker, cache and export option.
5. Gates: zero requests without a miss; a miss becomes visible and matches the
   baked picture; module missing or crashing gives the present error.

`shader_rd.cpp`, `material_storage.cpp` and the two forward renderers are
shared files, so 3 is a `[shared]` patch.
