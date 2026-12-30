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
* The new preset choices are suppressed on WebXR exports. Validate XR separately.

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

## Acceptance

Compare cold launch, warm launch, navigation, first input, visible frame intervals and memory on the same content. Check a fast approach, reversal, device loss and damaged parts. Inspect visible detail, transitions and actor lighting on actual target hardware. Disable individual options that regress the project. No asset layout, gameplay distance or performance result is universal.
