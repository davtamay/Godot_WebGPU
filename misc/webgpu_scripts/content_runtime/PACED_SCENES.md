# Optional scene preparation and HTTP delivery

Neither feature changes defaults. Both work with a normal project. Use a trusted, verified export with one static destination per zone. Ensure that preparation of each candidate is permitted and that its resources are safe to load in the background.

## Generate a load plan

From this folder run `python -B scene_jobs.py room.pck room.tscn --dependency room.lmbake --base index.pck`. It emits a JSON plan of imported 2D textures, explicit dependencies in argument order and a final scene. It estimates unencrypted directory-first v4 pack lengths, including paths redirected to the shared core. These are transfer-size estimates. They exclude decoded images, driver costs and retained memory. The tool takes all textures in that isolated zone and does not infer dynamic loads. Partition separate scenes before using this plan. A heavy texture, lightmap or scene remains indivisible at runtime.

Bind both SHA-256 values and the trusted plan to the deployment. Copy `scene_chain.gd` into the project. Once the pack passes verification and its mount succeeds, call the following methods on the main thread.

- `prepare(scene_path, rows)` takes an ordered array of pairs. Each pair contains a String resource path and a positive int estimate. Convert JSON numbers to checked integers before passing them. Replacing an active target cancels unscheduled work. For a new generation of the same path, call `cancel()` before preparing it again.
- `advance(bytes_per_frame, busy)` polls and starts at most one operation per frame, with one retained request in flight. Excess bytes consume subsequent available frames. Busy or zero budget pauses admission. Use actual time and upload observations to set the caller's budget. Do not admit work during an unrelated import, pause, hidden frame or stale prediction. Use a single owner for each resource path.
- `demand(scene_path)` returns a PackedScene and joins outstanding work for that target. It falls back to Godot's ordinary synchronous loader when necessary. Call under the transition cover. Validate the result before changing the live scene. Keep existing shader, generation and first-frame checks.
- `remember(path, packed_scene)` optionally retains one explicitly requested return scene. It holds strong references to potentially large objects. Call `remember("", null)` to evict. This does not retain an instantiated world.
- `metrics()` reports jobs, debt, stale completions and readiness. `cancel()` drops retained preparation resources and invalidates future completions. Continue polling until the last outstanding request is collected, or call `close()` at shutdown to join outstanding work and release both slots. Complete all requests before unmounting content.

Test with `python -B test_scene_chain.py /path/to/editor` and `python -B test_scene_jobs.py`. The second command also exercises Python Brotli.

## HTTP representations

Run `python -B encode_delivery.py WEB_EXPORT FRESH_SIDECARS --quality 4` with Python Brotli. Originals remain unmodified. This skips tiny files, pre-encoded gzip, Brotli and ZIP files and cases saving less than six percent. The detached directory stores digest-named bodies and a manifest. Keep it outside the served tree. Use this only on public-to-the-player static assets. Avoid personalized or secret-bearing responses.

For a Node static preview, use `http_representations.mjs`. At startup, after reading immutable already-authorized static buffers, initialize:

```js
const select = representations(sidecars, name => data.get('/' + name))
```

After authenticating the request, validating the URL, evaluating preconditions and setting normal policy headers, call `const body = select(name, req, headers)` before sending a full 200 response. Use a fresh plain headers object per request. With a non-null result send the returned buffer for GET or no body for HEAD. With null continue the existing handler including range, identity and error processing. Preserve the original Content-Type, Vary, cache policy, CORS and isolation headers. Call only where identity fallback is permitted. Never compress an already encoded response. The adapter checks encoded and decoded integrity at startup and retains buffers, so measure host memory and avoid rebuilding this map on each request. Production CDNs may negotiate equivalent representations directly.

Use `node --test test_http_representations.mjs` for policy checks. Validate decoded hashes in the normal loader on every route. Compare bandwidth, decompression work and time on the target network before enabling delivery. Keep original file sizes in all engine and verified pack manifests.

## Protecting foreground work

Include `foreground_window.js` as a classic script, create one `godotForegroundWindow()` function per background producer and query it before issuing optional preparation. Pass a monotonically changing integer epoch, visibleAt and now from the same monotonic millisecond clock, the engine delivery profile, cumulative visible readyCount, estimated travel time etaMs, hidden and immersive flags. Set required on actual demand. Keep pumping in-flight work and clean up even while hidden. Use the same function for the life of each producer.

Defaults allow optional work after 800 ms. An active stream on a small flat WebGPU worker pool defers new background work to 2600 ms unless the estimated arrival is within 6000 ms. This is an admission rule, never a startup sleep or mandatory handoff barrier. Measure it in your own content. Re-evaluate the next destination on objective changes and avoid fetching a second interior on mere arrival when bandwidth matters.
