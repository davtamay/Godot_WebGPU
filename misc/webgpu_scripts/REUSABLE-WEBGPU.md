# Reusing the WebGPU engine

Use an editor and Web release template from the same commit. Start with a clean export directory per build. Keep the ordinary PCK, JS and WASM together. Do not patch generated JS. Record a new baseline for each application and target device.

## Start a project

Choose the Mobile renderer on Web. In project.godot under [rendering] set `renderer/rendering_method.web="mobile"` and `rendering_device/driver.web="webgpu"`. Create a Web preset and set the release template to the matching ZIP. The following subset belongs under [preset.0.options] in export_presets.cfg. The final three options default to off. Choose them independently and compare the result with the same build with all three disabled.

```ini
custom_template/release="/absolute/path/to/godot.web.template_release.wasm32.zip"
variant/thread_support=true
webgpu/enabled=true
webgpu/bake_fp16_variants=true
shader_baker/enabled=true
shader_baker/missing_shaders=0
webgpu/prepare_device=true
webgpu/initial_texture_upload=true
webgpu/stream_pack_parts=true
```

For shader baking, place Tint beside the editor or point GODOT_TINT_PATH at the executable. For trimming recorded pipelines, place tint-trim and spirv-opt beside the editor or point GODOT_WEBGPU_TRIM_TOOLS at their folder. The private Windows kit includes all three. Serve the whole export over HTTPS or localhost with Cross-Origin-Opener-Policy set to same-origin and Cross-Origin-Embedder-Policy set to require-corp. Serve WASM as application/wasm and allow same-origin and blob workers. Use the normal threaded Web hosting requirements.

* Prepare Device overlaps device acquisition with startup. A stale or lost device cannot be handed to a different engine instance.
* Initial Texture Upload enables the bounded first-upload path. Keep the advanced covered-frame optimizations disabled until a project has its own measurements.
* Stream Pack Parts writes 8 MiB SHA-256 addressed parts alongside the original PCK for eligible threaded, uncompressed startup packs over 8 MiB and up to 2 GiB. A three-request window bounds fetch concurrency. Deploy every part and retain the full PCK for recovery. This increases output storage. A missing or invalid part can trigger a full download. Use `?first_upload=0&pack_parts=0` to compare those two paths.
* Fixed WebXR exports suppress the flat startup choices. Adaptive delivery selects them per browser. Validate both paths before publishing.

## One export for flat screens and immersive sessions

For a game that supports immersive VR, add `webgpu/adaptive_delivery=1` under the same preset options above. The inspector calls this **WebGPU → Adaptive Delivery → Flat + Immersive VR**. Use 2 for AR or 3 if the game actually implements both. Zero preserves the existing fixed preset and its Uses WebXR flag. A nonzero mode includes WebXR support automatically. Keep one Web preset, one release template and one export directory. Serve its index.html at the same secure URL on PC, touch devices and headsets. No device parameter, user agent list or native package is involved.

Use `webgpu/adaptive_foveation=true` with adaptive delivery to let a supporting stereo layer trade peripheral detail for steadier presentation. This option defaults off. The controller needs two visible views, a projection target, a reported display rate and a writable numeric `fixedFoveation`. An explicit application setting including zero takes precedence. It steps up by 0.125 after two sustained over-budget windows with CPU headroom, limits its increases to 0.625 and steps back down after four clean windows. It discards interrupted intervals and resets on rate or layer change. The read-only `engine.getWebFoveationProfile()` reports the last observation. Frame timestamps estimate pacing only. Verify compositor drops, legibility and thermal behavior on hardware.

For flat WebGPU, enable both `rendering/scaling_3d/dynamic_resolution` and `rendering/scaling_3d/dynamic_resolution_adaptive` in the project for measured GPU-time feedback. The adaptive loop requires device timing support. It restores the mono resolution when entering XR. No profiler, query parameter, vendor list or additional build is required.


* The page asks about only the authored immersive modes during WASM startup. It never opens a session. A definite negative or absent API allows the flat fast paths. Support, an existing session, an exception or a 150 ms timeout reserves the immersive renderer for this page lifetime. A browser without the required WebGPU XR binding can fall back to WebGL 2. A reload is necessary after connecting new XR hardware if support was absent at startup.
* The project supplies the XR camera rig, interactive entry button, touch controls and control bindings. Start the session from an explicit gesture. Set the viewport to use XR on session start and restore the flat camera when it ends. The engine keeps the authored resolution and selects available GPU compression and shader features. There is no automatic visual downgrade for touch screens.
* On four or fewer logical cores the automatic Godot worker ceiling reserves one core, with at least one worker. The Emscripten reserve stays unchanged. For eligible flat packs, at most three parts are in flight, two with up to four reported cores or 4 GiB device memory, one with Save-Data or up to 2 GiB. These are temporary fetch buffers. Shared pack storage, decoded assets and GPU allocations are additional. Adaptive delivery disables fixed-list PWA Background Fetch to avoid downloading unused variants.
* Optional recordings use res://webgpu_pipelines.pack for flat screens and res://webgpu_xr_pipelines.pack for immersive support. Follow the recording instructions below, with the second filename for XR. Export once after capture. The exporter checks the engine revision and attaches the SHA-256 of the final XR recording. Only the selected recording is requested. Without a matching recording normal demand compilation remains available. Do not bake these optional files into the PCK using a wildcard include filter.
* Read `engine.getWebDeliveryProfile()` on the exported page after startup. It returns a frozen snapshot of the decision including driver, support result, XR eligibility, Godot worker setting, requested part window and pipeline URL. The part window is a limit, not a transfer count. Before selection or with a fixed preset the result is null. A reserved XR driver does not imply that a session is running.

## Worlds and interiors

Run `python -B misc/webgpu_scripts/install-world-stream.py <project>` from the distribution root. Enable **World Streaming** in Project Settings → Plugins. See [the add-on guide](world_stream_addon/README.md) for input plans, baking, residency budgets, optional indexing, gate prediction, tracing and lighting. The game owns art, controls, exact scene transitions and camera policy.

When using a separate zone loader, `await Engine.verifyWebGPUZone(data, size, hex, signal)` checks the expected byte length and SHA-256. Treat a transferred ArrayBuffer as consumed and use the returned bytes. Supply an AbortSignal for cancellation. Ignore stale results after a scene change and release references on eviction. The trusted manifest must come from your project.

## Optional destination pipelines

1. Run a training export with `?recordpipelines&pack_groups=1`. Keep startup ungrouped. Call `window.__godotWebGPUSetPipelineGroup("courtyard")` before entering a destination and `window.__godotWebGPUSetPipelineGroup("")` when back. Save with `window.__godotWebGPUSavePipelinePack()`. Name the capture observed.pack outside the project.
2. Run the first command below with a fresh target. Add `<script src="webgpu-groups.js"></script>` to the Web preset's HTML Head Include. Export the same project to a fresh out directory. Run the second command against the **exported** pipeline pack. Choose the correct base name for your export.

```sh
python -B misc/webgpu_scripts/prepare-webgpu-groups.py startup observed.pack project/webgpu_pipelines.pack
python -B misc/webgpu_scripts/prepare-webgpu-groups.py groups observed.pack out/index.pipelines.pack out --timings timings.json
```

3. Supply measured per-group timings in milliseconds for prediction. For example `{"courtyard":{"ms":430,"margin":260}}` illustrates the format. Omit --timings for demand only. Serve webgpu-groups.js and the generated group JSON files from the same directory as the page.
4. Test with `?pack_groups=1&pack_focus=1&gate_prepare=1&group_exact=1&pack_adopt=1`. Set a gate's pipeline_group to the name used in the recording. The host samples approaches and signals activation. For a custom host use `Engine.updateWebGPUApproach(name, distanceMetres, verified, epoch)` while approaching, withdrawing with an empty name when leaving. Keep the epoch stable within an approach. Only pass true after verifying destination content. Prediction needs repeated samples. Join with `await Engine.prepareWebGPUGroup(name, signal)` on demand. Continue normal rendering if preparation fails or the device changes. A successful fetch alone does not demonstrate pipeline reuse. Check actual render requests on device.

### Multiple interiors and returns

A completed group no longer blocks all later hints. The bounded loader keeps up to two exact match tables on a device. One belongs to the current room. The other belongs to its predecessor or the next predicted destination. A third destination replaces the older table. A wrong turn or a failed fetch leaves the active room usable. An unrequested prediction cannot supply a pipeline. Explicit demand joins the pending group. On a return, an exact match in the preceding demanded table may cover a shader first seen on exit.

Train the complete round trip. Keep the branch group selected through the return view until new exit materials have been recorded, then reset the recording label. Include a previously exported, distinct group with `--include out-old/group-<sha>.json`. It must have the same pack digest and header. Recheck per-group timings after staging. Measure both time spent preparing and time at the door. Interactive walks must supply real movement samples. A direct jump without lead time uses normal demand.

The optional groups argument `--fragment-tools <directory>` specializes missing fragment stages through tint-trim and spirv-opt. It leaves vertex stages untouched and retains the original modules, layouts and constants. The tools run on the build machine, with unsupported forms and failed conversions keeping the full shader. Arithmetic can change by small amounts. Check representative images and budget up to two groups of 16 MiB of serialized data plus the expanded objects and GPU allocations. The six-job limit is shared across cancellations.

### Deferred shader modules on entry

For a verified destination joined with gate preparation, unnamed shader sources referenced by its prepared pipelines can stay in JavaScript until needed. A request for compilation diagnostics or an uncovered pipeline creates the original shader on demand. The loader still checks the entire pipeline descriptor. Speculative groups alone do not qualify. Check `window.__godotWebGPUPackStats?.group_modules_deferred` alongside actual group hits, misses and transition times. Add `&group_modules=0` to disable just this optimization. Test the first use of variants outside the recording, including on return trips.

## Advanced covered startup

This optional path requires a frozen scene behind an application-controlled opaque cover. It is for builds with their own instrumented recording. Skip this section for an ordinary project. Do not reuse another game's plan, camera sample, GPU profile or frame digest.

```sh
python -B misc/webgpu_scripts/prepare-webgpu-frame.py out/index.pipelines.pack out/index.pck proof.json late.json schedule.json out/startup-profile.js
```

The tool validates an existing recording. It cannot infer the signature or pixels. The proof supplies the trimmed pack digest, exact PCK name and ordered part hashes, device profile, sample, request and lookup counts, ordered late IDs, signature, format, dimensions and pixel digest. The late file supplies pack, sha and data. Its data string contains the recorded descriptors, device requirements and any specialized trim table. The schedule contains sync and deferred row indices. See the tool's validate function for the accepted shape. Re-record whenever an input changes.

Include startup-profile.js before constructing Engine. Use the covered test flags `?verified_frame=1&stable_cover=1&clean_reveal=1&ready_overlap=1&desktop_queue=1&pack_focus=1&pack_groups=1`. The host must own the matching device and monotonically increasing scene generation. Attach the guard before starting the covered work.

```js
const owner = window.__godotWebGPUWarmOwners?.get(device);
const gate = owner?.watch;
gate?.attach({device, generation, current: isCurrentFrozenScene, sample: cameraSample});
```

The current callback checks cover, simulation, device and generation. The sample callback returns the exact recorded camera sample. Respect gate?.veto() before revealing, retry on the next frame while vetoed and call gate?.visible() after reveal. Restore ordinary application startup on invalidation. The optional parallel_images and first_order paths have separate image-order evidence requirements.

### Scene-focused warmup

For recorded desktop loads only, set `"scene_only": true` in schedule.json to limit native speculative effect creation. The normal first-bind path, surface fallbacks and verified frame checks still run. Ordinary, XR, hidden and invalidated sessions retain their original policy. Leave the option off when effects appear immediately after launch unless you have verified first use.

Re-record demand with `record_scene_demand=1` added to the covered flags. During training an existing profile can fall back to ordinary startup while measuring the new queue. Inspect `window.__firstFrameStats.sceneSample` after a stable covered sample. Check requests, lookups and signature on repeated recordings and update those three proof fields offline. Keep the original image hash and camera checks. A diagnostic sample never approves its own frame. Rebuild the profile, remove the recording flag and require verified-visible on fresh visits. Recheck the first use of later effects and scenes. Turning the option off also requires the corresponding unfocused demand profile.

## Pinning worker settings to a startup recording

Where a covered first frame depends on batching, include `"workers": [4, 8]` in the input schedule for `prepare-webgpu-frame.py`. The values are the **measured** Godot and Emscripten pool sizes in that order. Record the exact request signature, draw count and pixels again for each pair. Worker partitioning can change the number of draws and the light variants requested by a frame. Keep all recorded descriptors, including variants not observed in one visit. When the runtime does not match, the loader rejects the covered shortcut. Old schedules without this field keep their previous behavior.

## Desktop shader scheduling experiments

These two query switches are independent and default off. Both require a matching covered desktop setup with a scene-only schedule. Keep the pose, image, demand and readiness checks enabled.

* `scene_turn=1` gives pending browser pipeline callbacks one event-loop turn before a streamed scene attaches. A split engine, XR session, hidden page or failed preparation skips the turn. Compare first response and the initial pipeline drain. A turn can cost more than it saves.
* `pace_follow=1` issues the first four deferred jobs together after verified reveal. Remaining jobs start one per animation frame in recorded order. Arrange the earliest real demand first. Visibility change, page exit, replacement and device loss retire speculation. An earlier request follows the ordinary renderer path. Compare the first moving and stationary intervals, actual job completion and first use. This dispatch happens after reveal and may have no effect on initial response.

Run `node --test misc/webgpu_scripts/test-scene-turn.mjs misc/webgpu_scripts/test-covered-frames.mjs`. Disable each switch by omitting it. Keep the recorded pool settings paired with their profile.

## Large texture fallback on threaded Web

For a desktop build compiled with WebGPU, opt in by adding `--parallel-etc-rows` to the user arguments after the engine's `--` delimiter. Keep other arguments intact. This is for large, block-aligned RGB and RG ETC images when hardware texture upload is unavailable. It has no benefit when the adapter consumes the compressed texture directly.

The CPU decoder borrows existing parked workers only when both task queues are empty. A worker, an occupied pool, shutdown or an unsupported mip uses the existing decoder. The main thread owns the output until all rows are joined. This option is disabled by default. Measure the worst first-input frame, peak memory and sustained pacing before enabling on a device. Run `python -B misc/webgpu_scripts/test-etc-decode-rows.py` in a C++ compiler shell.

## Preparing WebXR destinations

1. Record on the target browser and WebGPU configuration using an XR-capable template with `requiresWebXR`. Use `?recordpipelines=xr&pack_groups=1` for training. This opt-in recording includes created pipelines, even fallbacks that never bind in the recorded view. Ordinary recording still captures just the bound pipelines.
2. Exercise the projection layer before recording a destination. Call `window.__godotWebGPUSetPipelineGroup("atrium")` on entry and `window.__godotWebGPUSetPipelineGroup("")` on return. Save the recording as `webgpu_pipelines.pack` and re-export with matching editor, template and trim tools. Do not mix recordings from another revision.
3. Set the engine configuration's `pipelinePack` to the exported pack URL and `xrPipelinePackSHA256` to the lowercase SHA-256 of its uncompressed bytes from the trusted build. Use one profile per compatible device class. Invalid verification, feature mismatch or a different canvas format falls back to ordinary compilation. No covered startup proof is used by this path.
4. Set `window.__godotXRSession` to the current session while active and clear it at exit. From a visible session after verifying destination assets, call `Engine.prepareWebGPUGroup("atrium", signal, true)` once. This spaces submissions and caps concurrent work in that group at twelve. Only speculate one destination at a time. Abort the signal on withdrawal. At entry call `await Engine.prepareWebGPUGroup("atrium", signal)` to join. Keep normal scene validation and readiness checks in all cases. A failed batch leaves ordinary render demand available. A group is consumed once per device.
5. Measure the whole approach as well as the crossing. Record first interaction separately from missed refresh estimates. A short approach can run out of preparation time. A recording can increase transfer and memory. Remove the digest **and** pipeline pack to restore ordinary XR loading.

Run `node --test misc/webgpu_scripts/test-xr-preparation.mjs` for verification, cancellation, stale session, failure and concurrency coverage.

### Optional XR group ordering

Measure a complete preparation on the target device. Save a JSON object with `pack` equal to the SHA-256 of the measured pack and `details` equal to its completed `window.__godotWebGPUPipelineTimings` rows. Keep the hash with the trace at collection time. Use a single device generation. Run the following from the engine root.

```sh
python -B misc/webgpu_scripts/order-webgpu-xr-group.py original.pack trace.json atrium candidate.pack
python -B misc/webgpu_scripts/test-order-webgpu-xr-group.py
```

The tool writes a new pack and prints its digest. It assigns long compilations to earlier slots within the named destination, preserving each paired trim entry, the boot slots and all other groups. Configure the candidate URL and digest together. Use only for separate XR recordings. Descriptor indices and hashes are specific to the recording, so keep existing proofs and manifests on their original pack. Repeat testing with fresh device sessions. Compare both the frame gaps on approach and the time to interaction. Revert to the original pack and its digest if either regresses.

## Measuring a streamed scene

Use `?frame_trace=1` on a WebGPU template with the regular browser main loop. Read `Engine.getWebFrameTrace()` outside the measured interval. Call `Engine.setWebFramePhase("approach")` or another short label to mark a phase. Only letters, numbers, dots, dashes and underscores are accepted. Pass an empty string to clear it. No upload, browser extension, project patch or second animation loop is required.

* The effective driver is read after Godot starts. A WebGL fallback reports no active WebGPU capabilities. A missing immediate-data limit is unknown. The ordinary push-constant path stays in use.
* Startup marks and frame starts use page-relative milliseconds. The trace retains the first 16 iterations, 360 recent iterations, the 12 largest gaps with their preceding rows, and the largest transfer samples. A gap ends at the start of the row. Check both sides. Driver work covers the period since the previous completed iteration, including work outside the iteration and initial scene loading in the first sample. Individual scopes can overlap. Geometry counts requested copy bytes. Texture counts include source padding and may include constant regions that the queue skips. Staging flush time covers deferred shadow writes. These are CPU measurements and estimates of transfer demand.
* Add `trace_gpu=1` to request root viewport timestamps when supported. The last resolved sample can repeat and arrive several frames late. Missing results are null. Timestamp instrumentation costs extra passes. Compare timing with both options disabled before accepting a change.
* WASM bytes measure memory capacity. Driver memory, process RSS and compositor drop counts require separate tools. Estimated XR misses count gaps between engine iterations with known session refresh. Pacing or skipped engine frames also count. Session changes and visibility transitions break cadence. Use the packaged `xr-frame-meter.js` when measuring XR callback cadence separately.
* Re-export shaders from the matching editor whenever changing engine commits. Keep each device-specific pipeline recording and its digests with that export.

## Optional streaming controls

`?mesh_pace=1` gates initial ArrayMesh uploads on background loader threads after eight drawn frames. A shared soft budget charges a mesh plus its base and LOD buffer sizes. Whole meshes stay intact. The browser thread never waits on this gate. A worker can wait up to 18 ms per admission and a stalled frame releases the budget until another frame arrives. Measure synchronous requests, load completion and door latency as well as the longest moving gap. Leave off for XR, recording and any project with insufficient approach time.

With the initial texture upload option enabled, `?first_upload=1&array_upload=1` tests direct initialization of immutable 2D arrays. Eligible arrays have 2–32 layers, at least 64 KiB per layer, at most 32 MiB in total and at most 192 writes. All levels must validate before the first write. Supported formats include R8, RGBA8, RGBA16Float, RGB9E5, BC1 and BC5 where the device already uses the native format. A worker hands the entire validated operation to the browser thread synchronously. Large bursts can hurt cadence. Keep ordinary staging for projects that show no gain. Both switches default off, and both are excluded from WebXR exports.

For partitioned content see [the streaming budget guide](content_runtime/STREAMING_BUDGET.md) and [the add-on](world_stream_addon/README.md). Use the [capture and LOD checks](render_quality/README.md) for motion, stereo, local shading and boundary regressions.

## Frame timing and optional streaming

Use `?frame_trace=1` for the version 2 frame ring. `Engine.getWebFrameTrace()` returns the last 360 iterations, timings of up to 48 recent primary inputs and up to 48 browser stalls when available. Obtain the input ID from `Engine.getWebInputId()` during handling and pass it to `Engine.markWebResponse(id)` when the game actually responds. The mark is application-defined and rejects stale IDs. No key values, coordinates or DOM targets are recorded. Frame submission, canvas acquisition and callback times do not prove physical scanout. Render sync and draw are main-thread wall times and may overlap other counters. Use `Engine.setWebFramePhase('approach')` for phase correlation. Device loss stops recording. Inspect `packRaw` for sentinel values.

With a verified desktop first-frame profile, scene order, desktop queue and `pace_follow=1`, test `headroom_follow=1` to issue follow-up pipeline work in available idle intervals. The maximum batch is four in flight and a soft 1.25 ms of issuing work. An individual call can exceed that. A missing idle API uses animation callbacks. Ordinary demand still runs, so validate the requested order, late hits and entry times. Disable this switch to restore one follow-up per frame after the original prefix.

For grouped non-XR preparation, add `pack_offscreen_groups=1` to the exact bounded group options. A BGRA8 and RGBA8 mismatch can reuse a complete independently verified group only if every target is on the explicit offscreen list or depth-only. Unknown, mixed or display targets reject the whole group. Feature, engine, base pack, sidecar, device lifetime and exact pipeline descriptor checks still apply. With `pack_adopt=1` the driver can adopt exact, completed group matches synchronously. Inspect `window.__godotWebGPUPackStats?.offscreen_adopted`. Adoption requires a demanded group and the live device. This cannot authorize a different canvas format for first-frame proof or immersive replay.

See [cell admission](content_runtime/STREAMING_BUDGET.md), [compressed mip streaming](texture_stream/README.md) and [offline foliage, actor and temporal checks](render_quality/README.md). Keep these opt-in paths separate from the deployment decision. Test the same exported files and URL across devices.

## Counting covered frames

A custom loading screen can load `covered-ready.js` before starting the engine. Use a separate `const observe = GodotCoveredFrames(5)` per canvas. Once per engine tick pass `observe(device, generation, frame, submitted, stable)`. Use a monotonically increasing integer frame number, and a fresh generation for every load. Supply the device as `submitted` only after an actual draw and a completed queue fence for this generation. Otherwise pass null. Set `stable` only while the first 3D scene is frozen, healthy, drawing nonzero geometry and still under its own cover.

A true result means five consecutive observations with no pending reported compiles or pack work. The engine reports a hold only if one occurs. Covered frames may count toward the application's own stability window. Keep the renderer cover in place until it closes itself. Retain the game's normal path in case the counter never becomes ready. The helper does not certify visible pixels. Require the last GPU submission to finish and check owner, generation, visibility, error state, session and all pending work again before changing the page. A rejected fence invalidates the attempt. Never advance the simulation behind the cover.

For a frozen, covered and verified startup scene only, opt in with `GodotCoveredFrames(5, true)`. In a warm browser the scene can draw without ever holding a pipeline. When the first hold never comes, the normal cover allows two seconds for the scene to arrive. The opt-in supplies one fresh observation per acquisition after five consecutive quiet ticks. The renderer may use this evidence to end that initial wait. It checks the owner, demand, exact compiled count, pending counters, visibility, age and independent smooth-frame requirement. A held frame or active recorded-frame verifier uses its existing path. The host must keep the final GPU fence, revalidate the current scene and device and stop reporting stability on cancellation, loss, suspension or transition. Use the one-argument call to retain the original waiting policy. In a source checkout run `node misc/webgpu_scripts/test-covered-hold.mjs`.

For interior groups, use measured preparation times with `prepare-webgpu-groups.py groups --timings` and bind the timings to the exact generated group hashes. Supply remaining distance to the interaction boundary to the approach observer. Use zero after crossing that boundary. A camera can reach a usable door well before its centre. Preloading still depends on validated bytes, movement and scene generation. Avoid counting shader completion as proof that textures or nodes are attached.

## Acceptance

Compare cold launch, warm launch, navigation, first input, visible frame intervals and memory on the same content. Check a fast approach, reversal, device loss and damaged parts. Inspect visible detail, transitions and actor lighting on actual target hardware. Disable individual options that regress the project. No asset layout, gameplay distance or performance result is universal.

## Adaptive startup and shared textures

One Web export can serve a flat client, a touch UI and an immersive session. Author scene partitions once. Give each game its own inputs, cameras and evidence for which assets it needs before first exposure.

For a custom launch page, pass `webgpuAdaptiveStartup: true` alongside `webgpuAdaptive: "vr"`, `webgpuPrepareDevice: true` and `webgpuStreamParts: true` in the WebGPU configuration. Use the default 4 Godot and 8 Emscripten worker settings for automatic expansion. In an isolated, visible page with WebGPU, at least 16 logical processors and 8 GiB reported memory, this allows a 12-thread Emscripten reserve and up to 8 Godot workers for flat sessions. The reserve starts ahead of the XR support decision. Immersive and uncertain support keep the original Godot task count. Data saver suppresses expansion.

Call `engine.prepareCachedGame()` once after constructing the engine if preloading is appropriate before the Play gesture. Start with the same instance and configuration. Use `Engine.getMissingFeatures({threads:true, webgpu:true})` for a WebGPU-capable export. The preparatory call uses a local storage stamp for a completed pack and the browser's timing record for a cached, same-origin loader. Those are hints. An eviction can still trigger network traffic. Only opt in when this is acceptable. Startup remains gated by normal asset verification. It does not run gameplay or request immersive mode. Hidden, XR, data-saving and limited clients skip the early load. Do not change the executable, pack or preset during preparation. An interrupted early load can require a retry. Use `?no_cached_launch` to suppress it on a standard host that preserves query switches.

### First-scene dependencies

In `content_runtime`, `defer_pck.py` moves explicitly listed late dependencies to the tail of a plain directory-first Godot v4 PCK. Use only on trusted export output. Remove any eager references to those assets in the scene or scripts. Test startup with just the verified prefix, plus fast entry, cancellations, direct loads and returns. Publish the regenerated pack, parts, layout and hashes together. The prefix controls availability. Background transfer and the full memory allocation can continue.

Use `alias_zone.py` only when a matching pinned core stays mounted. It can redirect simple import records to byte-identical resident CTEX resources. Pin the exact base SHA-256, pass its resident byte limit and verify the final scene with all resources mounted. A matching name or source image alone is insufficient. Run `python -B test_layout.py` in that directory.

Run `python -B create_image_order.py index.pck paths.json --scene BYTES` to generate the bound v2 script. Supply arrays named prefix, hints and fallback. The hints array must match firstImageHints on the Web configuration. For a measured v2 image plan supply the same full 8 MiB part list and core length as the engine configuration, scene boundary, file name, prefix hint paths and ETC2 fallback paths. Validate every hinted range including firstImageHints against the scene prefix at export. Set the serialized plan and its SHA-256 in `window.__godotImageOrder`. Enable parallel_images, first_order and pack_parts. Devices that already support ETC2 avoid the corresponding fallback decode. A capable client with a verified plan can use the existing 192 MiB decode queue. Keep the normal memory budget on unqualified clients. The larger queue trades memory for parallelism.

During a verified frozen cover a host with the covered-frame helper can call `GodotCoveredBudget(device, frozen)` from its prime-frame pump's warmBudget function. The host should set frozen only for its initial, covered, healthy, unpaused scene on the current generation. The renderer keeps its own adapter, owner, visibility and demand checks. Profile the first real input separately from the visible marker.

### Renderer-specific calibration

`render_quality/compatibility_tone.gd` shallow-copies the active environment only on the compatibility renderer. Apply it once when attaching a WorldEnvironment. Select exposure and ambient compensation from matched poses in your project, check actors in shadow, highlight clipping, color and holdout views. Leave the profile empty when there is no usable reference. The WebGPU environment is unchanged.

### One export with a choice of presentation

Some handheld browsers advertise immersive VR through a legacy WebGL bridge while offering WebGPU on screen. A generic VR probe can time out on a cold navigation. When the player chooses a flat session, construct the engine with `new Engine({ ...config, webgpuAdaptive: 'screen' })` before canvas acquisition. This explicitly selects the flat device, streaming window and pipeline pack, while an active session still takes precedence. The delivery profile reports support as `screen` for this choice.

Keep a separate immersive action on the same launch screen when supported. For that action, use the original config with `webgpuAdaptive: 'vr'`, `'ar'` or `'either'` and the existing immersive gesture. Use a single Engine instance for the selected action. If the launch intent is undecided, wait before preparing the device or a cached game. Existing automatic presets keep conservative fallback behavior on timeout.

## M653 single export

Use one threaded Web release and a common asset manifest. The delivery profile chooses capabilities at runtime. Keep touch, mouse, settings and immersive session initiation on the same page. Enter immersive sessions from a user gesture. Continue to use the screen path when support is absent. Validate the target browser's secure context, cross-origin isolation and shader packs for actual devices.

* [Texture streaming](texture_stream/README.md#material-slots) documents verified coarse-to-fine material leases and a shared admission budget.
* [Prepared scenes and transfer](content_runtime/PACED_SCENES.md) describes explicit intent, cancellation, bounded work and optional precompressed HTTP representations. The [intent gate](content_runtime/INTENT_GATE.md) waits for confirmed gameplay progress before starting a costly follow-on download.
* [Geometry tools](content_runtime/GEOMETRY.md) measure and rebuild static batches offline. Validate representative and held-out views and actual frame times before adopting any rebuilt mesh.
* [Foliage](render_quality/FOLIAGE_SHADOWS.md) and [lighting and camera matching](render_quality/PROBE_AND_CAMERA.md) are visual experiments. Re-bake changed shader variants and check head, foliage and receiver coverage before use.
* The covered-frame optimization requires the existing ready proof, an eligible frozen desktop queue and a compatible host. Its extra work is bounded. Foreground input remains under game control. Re-test first visible input separately from page and scene readiness.

### Optional removal of idle GPU timing work

Before creating your Engine instance, set `webgpuTimestampQueries: false` in its configuration only if the screen path never needs GPU timing. Keep the default true for adaptive systems using GPU samples, viewport render-time queries, custom timestamp profilers or frame-time debugging. Disabling queries causes per-viewport GPU time to read zero. It leaves the project's frame limit, draw order, visible detail and shader choices intact. The engine still requests timestamps on an XR-compatible path or with `trace_gpu=1` on a capable adapter. CPU callbacks, compositor events and GPU measurements are distinct.

Use a locked representative scene and verify that the queue stopped resolving query sets before attributing a reduction to this option. Re-run with GPU tracing enabled to check recovery. A smaller API call count does not establish a faster frame, a lower memory peak or improved thermal stability.

### Reviewing stereo callbacks

Pass saved XRFrameMeter windows to `python -B misc/webgpu_scripts/xr_review.py windows.json`. The input can be a list of emitted windows or a report with a meters member. Check both interval-based miss estimates and callback frequency divided by reported session frequency. A slow but regular callback stream can have zero individually rounded misses. An unknown refresh has no rate fraction. Diagnose target loss and clock errors separately. For Quest and Galaxy XR validate against device compositor metrics, thermal state and memory under sustained load. The peak counters can overlap and should never be summed.
