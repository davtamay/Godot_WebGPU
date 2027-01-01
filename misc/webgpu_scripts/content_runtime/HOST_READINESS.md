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

## Prioritize a prepared scene during a covered transition

A prepared shader group can be ready while the driver is still compiling optional fallbacks one at a time. Each new compile can restart a host's quiet-frame count. Keep the existing completion checks and use `Engine.createWebGPUTransitionGuard(name, count, covered, budgetMs)` to defer the next speculative fallback only while the host is covering a transition. The guard returns a synchronous predicate or `null` when the group or cover cannot be confirmed.

```js
let transitionGuard = null;
const bootCovered = window.godotCoveredScreen;
window.godotCoveredScreen = () => transitionGuard?.() === true || bootCovered?.() === true;

// After validating the data and joining the exact destination group
function beginCoveredEntry(transition, gpu) {
    transitionGuard = Engine.createWebGPUTransitionGuard(
        transition.name, transition.pipelineCount,
        () => activeTransition === transition && device === gpu &&
              transition.covered && !visible && !paused && !failed,
        500);
}
```

Use a stable, positive ownership check. Clear the predicate on reveal, cancellation, replacement, failure and device loss. Do not renew it each frame. Use the correct expected row count for the pinned group. The upper bound is 500 ms. A failed check permanently releases the guard. Hidden documents and immersive sessions cannot opt in. The engine keeps required binds, verified downloads, actual pending counts, submission fences and final presentation checks. After reveal the ordinary fallback scheduler resumes. Measure both the entry time and the next few seconds of interaction.

For a separately interruptible input, `Engine.canRetryWebGPUTransition(name, count)` checks for a prepared group and a single outstanding compile with no pack or frame hold. A host can then choose a slightly longer optional recheck window in `preparedDuringWindup`. For example, a 30 Hz game can check up to 200 ms instead of 80 ms when this predicate is true. This never grants access to a scene. Continue to require the original readiness test, honor the current generation and preserve the normal interaction deadline. Leave mandatory animations and unconfirmed predictions alone.

## When a verified group is still building

A confirmed interaction may arrive before the last pipelines finish. The read-only `window.__godotWebGPUPrepareGroup?.isPreparing?.(name, count)` predicate applies only to the current, bounded group after verification and the first submitted pipeline. It returns false for incomplete downloads, incorrect counts, an obsolete manifest, cancellation, failure, hidden pages, immersive sessions and a finished batch. Calling it does not join a speculative request or allow a pipeline lookup.

When this signal is positive at input, a host with an optional reach animation may continue calling `preparedDuringWindup` until the original deadline. For an optional 550 ms animation set `intent.interruptible` to 0.55 seconds. Use the earlier deadline if another part of the interaction is mandatory. Keep the original animation length, cancellation and epoch checks. The synchronous readiness callback still has to approve the current destination and all foreground work. The host must verify data and join the matching group on crossing before installing the covered transition guard.
