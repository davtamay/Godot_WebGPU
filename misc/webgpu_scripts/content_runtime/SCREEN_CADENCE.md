# Screen cadence for expensive views

This optional Godot WebGPU hook uses the browser presentation clock. Install a synchronous predicate on the host before starting Godot. Return true only while a live screen has sustained rendering pressure. Keep loading, pause, and low-cost views outside the budget. For example

```js
window.godotScreenBudget = () => {
    const p = engine.getWebDeliveryProfile();
    return playing && expensiveView && !paused && !preparing &&
        !p.xrCompatible && p.godotWorkers > 0 && p.godotWorkers <= 4;
};
```

The export does not replace the global requestAnimationFrame function. With the predicate present, the module targets 30 callbacks per second. On a stable 120 Hz panel, three successive refresh intervals between 6 and 10 ms identify a high rate. The scheduler then waits for a 30.33 ms presentation or wall-clock gap so it avoids submitting at 40 fps while the rest of the pipeline targets 30. A slower callback releases the gate immediately. On slower or irregular displays the prior 25 ms fallback remains. When pressure is already present and the presentation timestamp advanced by at least 30.33 ms, a delayed callback may recover the next slot if the CPU gap is at least 1/60 second. The ordinary floor is 20 ms. The snapshot exposes held and recovered counters. It does not guarantee that the compositor displayed a frame or that the GPU met a deadline. A visible, non-immersive WebGPU view is required. Removing the application condition resets the clock. WebXR owns immersive timing.

Run `node misc/webgpu_scripts/content_runtime/test_screen_cadence.cjs` from the engine root. Check movement and browser callback intervals independently on device. Capture foreground visibility, actual viewport size, temperature, and transition times. Preserve the same content for both tests.

## Repeated missed frames

Within the existing screen budget, a rolling 30-interval history records gaps above 49 ms. After at least five such misses, an already pressured screen waits for the next real browser callback if the CPU interval would be shorter than 26 ms. Only the first callback can be deferred this way, and only if it arrives less than 8.33 ms after its presentation timestamp. The aim is to reduce alternating short and long intervals. It can also reduce the number of frames submitted. An isolated hitch retains normal recovery. Ordinary cadence resumes as pressure subsides, and bypass or suspension clears the history.

The snapshot field `spaced` counts callbacks deferred by this rule alone. No timer generates frames or changes the quality, visible resources or render resolution. Test actual display presentation on the device. A replay of browser timestamps cannot reproduce GPU feedback as submission times change.

## Finishing startup beneath a host cover

When a host owns an additional opaque startup cover it can report that state to the driver. Keep the function synchronous and inexpensive. Use only the first fully covered screen and release immediately when it is shown or abandoned.

```js
window.godotCoveredScreen = () => firstView && !playing && !aborted &&
    !document.hidden && !cover.hidden && !immersive;
```

The driver continues to observe loading mode 1 until the host releases the cover. This keeps speculative fallback requests from competing with required startup work. The built-in loading hold and verified desktop warmup have priority. This does not set, hide, or reset any pipeline counters. Required work, visible waits and the final queue fence are still enforced. Once visible, leave the cadence policy independent of unrelated background pipeline counts. Never advertise a visible scene as covered.

A shorter burst can also trigger a single deferral near the 25 ms boundary. Two or more misses in the rolling window, a pressure score of at least four and a healthy preceding interval must all be present. The CPU gap must be at least 24 and less than 26 ms. The existing callback age and first opportunity limits still apply. A slow interval itself does not trigger this exception. This trades a small number of submissions for steadier pacing and needs a live check on each display.

## Early dispatch during recovery

A skipped callback on an irregular display can be followed by a long gap. When four of the last 30 dispatch intervals have missed the deadline and at least two healthy frames have passed, the scheduler can use the first real callback between half a target period and 25 ms. This path applies only when still under pressure and the presentation stamp is early. The previous frame must have cost no more than half a target period on the CPU. Positive thermal pressure or a run of high-refresh callbacks disables the exception.

The exception is limited to once every six target periods (200 ms at 30 Hz). The ordinary due-frame, suspension and XR rules are unchanged. Track the cumulative `advanced` counter from `godotScreenCadence.snapshot()` alongside `spaced`, frame time tails, GPU completions and thermals. A recorded callback replay can find scheduling regressions but cannot predict the cost of adding submissions on a device.

### Recovery under light CPU load

At exactly the second consecutive healthy interval after a stall, an early dispatch may occur after three target periods (100 ms). This exception requires a callback less than one eighth of a period old and a preceding CPU cost of at most one third of a period. It retains all the existing pressure, minimum interval, missed-slot and thermal checks. The six-period cooldown still applies in all other cases.

The optional `cadence_probe.js` helper can be included on a test page. Call `createCadenceProbe()` once and pass each sample a monotonic time and the active `window.godotScreenCadence` object. Break the sequence at scene or visibility changes. The helper only compares consecutive engine ticks. Its summary counts gaps above 50 ms, how often they followed a deferred callback or a prior CPU interval over 18 ms, early dispatches and total deferred callbacks. The two categories may overlap. Neither establishes causation. The helper schedules no callbacks and sends no data on its own.
