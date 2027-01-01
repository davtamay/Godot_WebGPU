# Host data and prepared scene transitions

## Publish data before the first scene

If the first scene reads a manifest provided by the page, supply a second argument to `Engine.startGame`. Pass a promise that resolves **after** the host publishes the data.

```js
const ready = fetch(indexURL).then(response => {
    if (!response.ok) throw Error('Missing scene index');
    return response.json();
}).then(index => {
    sceneStore.install(index);
});
await engine.startGame({ canvas }, ready);
```

Engine preparation and the prerequisite overlap on first visits and cached visits. A rejected prerequisite propagates to the host and prevents the main loop from starting. The host owns cancellation, timeout and retry policy. The promise must not depend on a frame or any work inside the running project. Leave out the second argument for independent loads. A remote prerequisite on the launch path can delay scene entry.

## Immutable zone indexes

Use `zone_manifest.verified_literal(raw, expected, read_block)` in the final export step when the host and data are versioned together. The default index cap is 8 KiB. Pin the original JSON SHA-256 through the export manifest. The reader takes a lowercase digest and returns the bytes of that content block. Each zone must describe an ordered list of blocks with verified sizes and hashes. The function checks every occurrence, the total length and the reconstructed zone hash. It rejects unknown keys, malformed indexes, unverified data and unsupported sizes. A null entry denotes a local scene.

Place the returned JSON object literal in the existing startup script. Rebuild the release manifest, include the original JSON for other clients and preserve runtime verification of streamed content. Mutable server data must continue to use its network path. Never inline the actual zone payloads.

## Optional interaction window

`preparedDuringWindup(intent, epoch, time, isReady)` allows a host to check readiness again at normal simulation ticks during a brief interruptible part of an interaction. Supply the current scene generation, a monotonic simulation clock and a synchronous positive readiness check. Set `intent.epoch`, `intent.target`, `intent.started` and `intent.interruptible` at the original input. Both time fields are in seconds.

Use this only for optional visual anticipation. Respect mandatory interactions and keep the normal deadline, original readiness checks, final scene validation, cover and cancellation. A missing signal, failed readiness check, stale epoch, negative target or elapsed window cannot authorize early release. The owner must discard the ticket on cancellation and pause checks when the scene is inactive.

Run `node --test ../test-adaptive-startup.mjs test_intent_gate.mjs` and `python -B test_zone_manifest.py` in this directory.
