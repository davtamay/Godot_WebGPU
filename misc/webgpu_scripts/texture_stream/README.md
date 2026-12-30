# Opt-in WebGPU mip streaming

Use one URL for a texture with several authored GPU formats. A web extension that already renders with Godot's WebGPU device can bind the returned `GPUTextureView`. A normal export makes no extra requests. The direct extension API below creates no Godot RID. See [Material slots](#material-slots) for the optional ImageTexture bridge.

## Package an asset

```sh
python -B misc/webgpu_scripts/texture_stream/package.py public/oak oak-bc7.ktx2 oak-astc.ktx2 oak-etc.ktx2 oak-rgba.ktx2
```

The inputs must represent the same content and dimensions with the same transfer function. The packager checks dimensions and transfer. The author checks content and quality. The supported subset is straight-alpha 2D KTX2 with a complete mip chain, BT.709 primaries, linear or sRGB, the canonical libktx descriptor and the default right-down orientation. Accepted formats are RGBA8, BC3, BC7, ETC2 RGB8, EAC RG11, ETC2 RGBA8 and ASTC 4Ã—4. Compressed base sizes must be block aligned. The tool rejects arrays, cubes, alternative metadata, supercompression and Basis. The existing Basis decoder initializes from a complete source buffer. These sidecars use authored native blocks and have no shared transcoder tables.

Serve the resulting directory over same-origin HTTPS. Keep the JSON pin printed by the command in the trusted application build. Prefix its `url` with the deployed directory, for example `/oak/`. The SHA-256 filenames support immutable caching. The packager emits both sidecars and complete originals, so deployment storage for these assets is about twice the original size. No server range support is required.

## Bind a complete preview, then refine

Call the method on the initialized engine instance. The loader uses its existing WebGPU device and honors `nobc` and `noetc`. The first supported compressed variant wins, with RGBA8 as the portable option if supplied. Keep a regular material or texture available for unsupported devices.

```js
const cancel = new AbortController();
const asset = await engine.streamWebGPUTexture(pin, {
    signal: cancel.signal,
    maxTextureBytes: 16 * 1024 * 1024,
    maxTransferBytes: 34 * 1024 * 1024,
    fallback: () => null,
});
if (asset) {
    bindExtensionTexture(asset.view);
    // At a later visibility or distance threshold, promote one level.
    if (asset.baseLevel > 0) {
        try {
            const view = await asset.refine(asset.baseLevel - 1);
            bindExtensionTexture(view);
        } catch (error) {
            if (error.name !== 'AbortError') console.warn(error);
        }
    }
    // Call asset.destroy() or cancel.abort() when leaving this zone.
}
```

`bindExtensionTexture` represents the application's bind-group update. Existing bind groups keep sampling their old view until replaced. The first request verifies the pinned manifest, then one SHA-256 pinned sidecar containing the entire tail with dimensions up to 128. Levels upload smallest first. Each subsequent sidecar contains one finer level. `refine(0)` requests all remaining levels sequentially. Only one refinement can be active per handle. On a bad sidecar, the loader tries the selected complete KTX2 once within budget, verifies its independent digest and uploads only missing mips. If both fail during refinement the previously published view remains available for retry. An opening failure invokes the optional fallback or rejects. Cancellation and device loss invalidate the view without starting a fallback.

Abort on owner shutdown and destroy the handle before discarding it. Runtime and device changes are checked when consuming responses and publishing views. A signal also interrupts outstanding fetches. This loader does not run an animation loop or decide when detail matters.

## Keep distant previews small

Set `compactPreview: true` for assets that may stay distant. This creates a texture starting at the first tail level, with the same logical `asset.baseLevel` and sampling as the default preview. A compressed tail needs a block-aligned base. Ineligible dimensions and textures already at full detail use the usual allocation.

The loader retains the verified tail in CPU memory while the compact texture is active. The first finer level needs room for **both** textures under `maxTextureBytes` and the device budget. It replays the tail bytes once into the large texture. A failed promotion leaves the previous complete preview usable. A later level may fail after a successful promotion, so read `asset.view` again on retry. Existing bindings still work until explicit retirement.

```js
const asset = await engine.streamWebGPUTexture(pin, { compactPreview: true });
bindExtensionTexture(asset.view);
// After visibility changes, request one finer level.
if (asset.baseLevel > 0) {
    bindExtensionTexture(await asset.refine(asset.baseLevel - 1));
    // Submit any previously encoded work and replace all old bindings first.
    asset.releasePreview();
}
// Destroy on removal. This also frees any unreleased preview.
```

`releasePreview()` is idempotent and leaves the active texture intact. After retirement, never submit a command or reuse a bind group referencing the old preview. The initial texture is 21,872 logical bytes for each 512-square D609 compressed asset. `stats().retainedBytes` reports another 21,872 CPU bytes at that point. The two textures briefly need 371,424 logical bytes together before retirement returns usage to 349,552. The default mode avoids replay and dual allocation for assets expected to refine immediately. Counts exclude driver padding, queued work and transient buffers.

## Limits and evidence

- Maximum manifest size is 16 KiB. Each original is at most 32 MiB with dimensions at most 8192 and within the device limit. Each device accepts 16 live handles and 64 MiB of logical texture allocations. The default lifetime transfer budget reserves up to two originals plus the manifest. Request budgets use declared decoded byte lengths, including failed attempts. Oversized bodies are canceled as soon as an excess chunk arrives.
- By default the full mip chain is allocated on the GPU at opening. `asset.stats()` reports received body bytes, logical unpadded texture bytes and whether the whole file fallback succeeded. Actual GPU allocation, browser caching, transient verification copies and transport overhead are separate costs.
- Run `python -B misc/webgpu_scripts/texture_stream/test.py` with Node 22+ on PATH, or pass `--node /path/to/node`. Optionally pass `--ctex /path/to/D609/project/.godot/imported` to wrap the D609 checks and prism payloads without recompression. These tests use a local observing queue and compare every submitted byte with its KTX2 level index.
- D609 checks BC3 and ETC2 each used 22,582 bytes for the initial preview including the two-variant manifest, and 350,262 bytes through full refinement versus 349,936 bytes for the complete KTX2. Prism BC7 and ASTC used 22,581 initially and 350,261 through refinement versus 349,920 complete. Both reserved 349,552 logical GPU bytes per texture. The initial saving applies only while detail stays deferred. These are offline fixture byte counts. Hardware timings, visible transitions, material integration and VIX suitability remain open.

## Hardware sampling check

Use Node 22+, Python 3, and the existing Playwright installation. Run from the engine root. Set `PLAYWRIGHT_ROOT` to the directory containing the Playwright project's `package.json` if it is elsewhere. Optionally choose a Chrome channel with `CHROME_CHANNEL=chrome`, an executable with `CHROMIUM_PATH`, or a Python executable with `PYTHON`.

```sh
node misc/webgpu_scripts/texture_stream/gpu.mjs --prepare-only
node misc/webgpu_scripts/texture_stream/gpu.mjs
node misc/webgpu_scripts/texture_stream/gpu.mjs --ctex /path/to/D609/project/.godot/imported
```

The first command checks the fixture and SHA-256 pins without starting a browser. Use the local GPU reservation for either hardware invocation. The default fixture is a generated BC3 pattern. The optional D609 path uses the original checks and prism blocks and selects from BC3, ETC2, BC7 and ASTC according to the negotiated features. Playwright intercepts all requests locally. The harness supplies one WebGPU device to the production loader without starting Godot.

The reference uploads each original KTX2 level directly from its index. A compute shader samples every texel at an explicit LOD with nearest filtering and compares RGBA8 readbacks. Each fixture must match 21,845 coarse texels and 349,525 full-chain texels, without a full-file retry. A separate fetch is aborted during refinement and must reject without publishing a finer view or retaining the allocation. A uniform reference, GPU validation error, software adapter or no supported fixture fails the run. Check the reported adapter and skipped fixtures before interpreting the result. This checks sampling and cancellation, with no frame-time or rendered-scene comparison.

The GPU harness checks both allocation modes. It reads the old view again after promotion and before retirement. To sample an authorized physical device, set `GODOT_TEXTURE_CDP_PORT` to a private, temporary loopback forwarding port for its Chrome session. The harness brings a new tab to the foreground, intercepts its fixture requests locally and closes it on completion. Clear the variable and remove the forward after use. With no port it launches its own desktop browser. Keep debugging endpoints private.

## Material slots

Copy `stream_material.gd` and optionally `refinement_budget.gd` into your project. Store the engine instance on the page before starting it, for example `window.gameEngine = engine`. Use one binding per owned BaseMaterial3D texture slot. Keep a fallback texture on the material and include the same material variant in the shader bake. This path requires pre-encoded, verified KTX2 assets packaged as above. It does not transcode Basis or rewrite a project's PCK.

```gdscript
var lease = preload("stream_material.gd").new()
var budget = preload("refinement_budget.gd").new()

func prepare(pin: Dictionary, material: StandardMaterial3D) -> void:
    if OS.has_feature("web"):
        var engine = JavaScriptBridge.get_interface("window").gameEngine
        if engine:
            lease.start(engine, pin, material, BaseMaterial3D.TEXTURE_ALBEDO)

func tick(target_us: int, spare_bytes: int, peak_bytes: int, needs_detail: bool,
        gpu_us: int, suspended: bool, hot: bool) -> void:
    # Observe once per frame, then process all leases sharing this budget.
    budget.observe(Time.get_ticks_usec(), target_us, spare_bytes, gpu_us, suspended, hot)
    var state: String = lease.poll()
    budget.settle(lease, state)
    if state == "bound" and lease.level > 0:
        budget.request(lease, peak_bytes, needs_detail)
    elif state == "failed":
        lease.close()

func _exit_tree() -> void:
    lease.close()
    budget.settle(lease, "closed")
```

The page method `streamWebGPUMaterial(serializedPin, maxTextureBytes)` returns a pollable ticket. Its compressed chain is passed through JavaScriptBridge into a Godot Image. An ImageTexture takes the place of the previous texture only after validation. There is no parallel WebGPU extension texture. Supported chains are RGBA8, BC3, BC7, ETC2 RGB8, EAC RG11, ETC2 RGBA8 and ASTC 4Ã—4 with all levels through 1Ã—1. Compressed top dimensions must be block aligned. Use sRGB only on albedo and emission. A call to `refine()` requests one finer level. Poll on the main thread until bound, failed or closed. Closing cancels requests, drops the ticket and restores the original texture only if the lease still owns the slot. Close before changing zones or replacing an engine. Retain independent leases only on independently owned materials.

Use a conservative estimate of additional peak bytes for staging, bridge and Image copies, GPU overlap and driver overhead. The loader limit covers asset storage only. It cannot enforce a process memory cap. Pass the current display or headset period, measured GPU duration (âˆ’1 if unavailable) and real spare budget. Suspend for hidden or transitioning views and pass explicit thermal pressure only when a host actually reports it. Late frames or GPU pressure also pause admission without needing temperature access. One admission at a time, at least 500 ms of stable cadence between promotions. Keep polling until settled even during a hold. Check projected need for both eyes. Mandatory assets follow normal demand. No automatic reduction of viewport, mesh or shadow quality occurs.


## Hidden material residency

Preserve authored textures through full resolution. Use this for independently owned hidden material instances with lightweight placeholders. Holding a full texture as a fallback keeps that full allocation alive. An export must remove the original dependency separately for any transfer saving. Visible first-frame surfaces require full resolution and the ordinary scene and submission checks. The API makes no visibility decisions.

The bridge accepts exact ETC2 RGB8 color or masks, ETC2 RGBA8 cutouts and EAC RG11 linear normals via Godot 4 GST2 or native KTX2. Use EAC only for the normal slot. Use the original channel mapping and transfer function. An ARM texture must be a single shared linear placeholder in the material's ambient occlusion, roughness and metallic slots. Never supply unrelated image variants under a common pin.

```gdscript
var lease = preload("stream_material.gd").new()
# Call once, then poll on the main thread.
lease.start_arm(engine, pin, material, 33554432, true)
# For a linear compressed normal map on its own independent lease
normal_lease.start(engine, normal_pin, material, BaseMaterial3D.TEXTURE_NORMAL, 33554432, true)
```

With the final argument enabled, calling `evict()` on a settled lease offers one coarser complete chain. Poll for `bound` after each successful request. Eviction uses the previously verified CPU suffix with zero additional network requests. Refinement with `refine()` requests one finer level at a time under the ordinary admission budget. For a required surface, verify `level == 0` and a successful bind before allowing visibility. Retain the conventional full material fallback for unavailable formats, transfer errors and unsupported devices. Closing the lease restores its original slots wherever ownership is intact.

At full resolution `tail_bytes` reports the retained compressed CPU suffix starting at mip one. This is roughly one quarter of the chain on a square texture. At lower detail the current level and all smaller mips remain available as a CPU chain. The bridge may temporarily hold two GPU allocations plus CPU staging during a change. The lifetime transfer limit also applies to repeated refinements, so anticipate closed or failed tickets during long sessions. Reopen under the host's budget if necessary. This opt-in path never automatically evicts a visible asset or claims device memory savings.
