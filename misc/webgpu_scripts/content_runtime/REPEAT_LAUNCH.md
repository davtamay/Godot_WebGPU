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
