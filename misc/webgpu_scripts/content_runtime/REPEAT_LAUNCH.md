# Compiling the WebAssembly module on repeat screen visits

The same threaded WebGPU export can opt into a short-lived worker for repeat screen starts.

```js
const engine = new Engine(config);
engine.prepareCachedGame({ workerCompile: true });
// Call engine.startGame from the normal user gesture.
```

Use the same engine instance for preparation and start. The browser still owns HTTP cache freshness. A matching local export stamp and a cached loader are hints, and the WASM response can require a network request. No module, game state or GPU object is persisted by this feature.

The existing adaptive startup and verified part delivery requirements apply. The resolved adaptive mode must be screen, absent or unsupported. The initial export setting for XR can still be true at that moment. A pending or active immersive session, a changed export, low memory, fewer than 16 logical processors, cellular or data saving mode, hidden pages, recording, reusable binary loads and manually compressed engine copies retain the existing path. HTTP content encoding works with browser decompression.

Only same-origin HTTP(S) binaries with a known file size can enter this path. The worker rejects redirects, unexpected response status or MIME and an incorrect unencoded length. Compilation uses the native response. The main page still instantiates the module and initializes storage, application state, the WebGPU device and rendering. The worker never starts the main loop. No input or reveal condition changes.

The worker has a 1.2 second deadline. Policy rejection, communication failure, invalid data and page hide retire it. A failure returns to the regular streaming loader with its normal retry and resume logic. This can cause another request on a cache miss or error. For diagnosis inspect `window.__godotWebGPUStartup.worker_compile`. A successful transfer reports `ready`, a failed job reports `fallback`, and a regular start leaves the field unset. Worker transfers are outside the page's incremental download counter.

Test from the engine root with `node --test misc/webgpu_scripts/test-launch-worker.mjs misc/webgpu_scripts/test-adaptive-startup.mjs misc/webgpu_scripts/test-webgpu-startup.mjs`. Compare time from navigation through a real input response. Measure menu readiness and click-to-response separately so overlapping work is accounted for.

## Delaying offscreen work on a repeat screen visit

Use `screen_follow.py PACK PACKET SAMPLES` to produce an optional covered-demand packet on stdout. Supply the uncompressed recorded pipeline pack, the JSON value of `window.__godotCoveredDemand` and an array of comparable first-view recordings. The new packet replaces that value in the export. Keep the original pack and shader files.

Each sample contains the recorded base digest in `base`, the preferred canvas format in `canvas`, the Godot worker count in `workers` and an array of integer `requests` counters. Collect them from `window.__godotWebGPUPipelineTimings` in original index order, including the extra covered-demand rows. Collect only complete and successful preparations with this schedule disabled. Include samples at first reveal and after the quickest transition to each nearby destination so its dependencies stay ready. Exercise different starting views and device profiles independently. Only offscreen render pipelines unused across the entire set of views and transitions are candidates. The generator rejects a list larger than one third of the original pack. A profile is a scheduling hint and cannot establish coverage for unseen views.

The high-capacity repeat path checks the packet digest, base, canvas, worker count and device ownership. The existing ordered-demand host must provide a `cool()` predicate and call `window.__godotBeginOrderedDemand?.(device)` at reveal. The loader keeps the same shader descriptors and original indices. An early async request starts the matching job immediately. Synchronous misses retain native creation. Otherwise the engine starts one pending pipeline after three acceptable callbacks and waits for it to finish. A hidden document, active XR, busy host, gap over 41 ms or other compilation work resets this streak. Device loss stops the queue. Other profiles and invalid hints keep the original preparation path.

With `--demand-only`, the host still supplies the idle predicate but the repeat screen profile registers no background callback. This mode is intended for a profile recorded through the full latency-sensitive route. The remaining entries start on matching requests, so a different route may need to compile a shader the first time it is seen. Test alternative paths before promoting a profile.

To compare, set `no_screen_follow` in the query string. Measure total response and movement with actual input, plus entry into nearby scenes. Compare `screenFollow`, `followDemand`, `followSubmitted`, failed compiles and frame intervals. Deferred jobs still cost time. The counters describe preparation and do not confirm display timing.

Run `node --test misc/webgpu_scripts/test-screen-follow.mjs` and `python -B misc/webgpu_scripts/content_runtime/test_screen_follow.py` from the engine root.

## Reusing specialized shader stages

The verified covered-demand path looks up vertex and fragment specializations from the original pack. A new vertex buffer layout still gets its own native render pipeline with the requested buffer formats, bindings, targets and full request key. Both shader stages, module references, entry points, override values (including any override named `label`), pipeline layout and all other render state must match. The matching key ignores descriptor labels and the vertex buffer layout. Missing or conflicting complete recipes leave that request on the full shader path. WebGPU still validates the new pipeline. Rejection retries the original modules through the existing fallback.

This uses the existing pack and covered list. It does not add a shader download or extend covered demand to other delivery profiles. It also applies on the first visit when that profile is enabled. Use `?no_covered_reuse` to disable the lookup. Inspect `coveredSpecializations` (number matched), `trim_failed` (fallback attempts), `failed` and actual first-use times. Recheck visuals and input on each new export. From the engine root, run `node --test misc/webgpu_scripts/test-covered-specializations.mjs misc/webgpu_scripts/test-covered-demand.mjs`.

## Additional fragment programs

For repeated launches, specialize a measured list of expensive fragment programs offline with the same toolchain as the prepared groups. From the engine root run

```sh
python -B misc/webgpu_scripts/content_runtime/repeat_fragments.py pack.txt packet.json tools result.json 2 5
```

Use the exact three-line pack bytes, an existing covered-demand JSON object, a directory containing tint-trim and spirv-opt, a fresh destination, and the selected zero-based pipeline indices. The original pipeline array comes first, followed by the verified covered rows. Assign the result in place of the original `window.__godotCoveredDemand`. Only include rows that lack the fragment specialization. Avoid covered rows already eligible for exact shader reuse.

The new packet includes a SHA-256 digest for the supplement, which also names the digest binding the pack and covered rows. Validation is all-or-nothing. A stale, malformed or missing supplement falls back to the regular preparation path. The extra payload increases transfer and parsing even on cold visits, so measure both. Eligible launches use the same asynchronous pipeline creation, error handling, original descriptor keys and readiness gate. Compare `repeatFragments`, `trim_failed`, `failed` and scene timings with the `no_repeat_fragments` query flag. Check captures for the affected materials, especially if changing the shader toolchain.
