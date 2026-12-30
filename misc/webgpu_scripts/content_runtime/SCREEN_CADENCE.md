# Screen cadence for expensive views

This optional Godot WebGPU hook uses the browser presentation clock. Install a synchronous predicate on the host before starting Godot. Return true only while a live screen has sustained rendering pressure. Keep loading, pause, and low-cost views outside the budget. For example

```js
window.godotScreenBudget = () => {
    const p = engine.getWebDeliveryProfile();
    return playing && expensiveView && !paused && !preparing &&
        !p.xrCompatible && p.godotWorkers > 0 && p.godotWorkers <= 4;
};
```

The export does not replace the global requestAnimationFrame function. With the predicate present, the module may skip an early callback that arrives less than 20 ms after the last accepted callback. Between 20 and 25 ms it waits if the presentation timestamp has advanced less than 30.33 ms. From 25 ms it accepts the callback immediately. Expect about 30 updates per second on a stable 60 or 90 Hz display. At 120 Hz it can reach 40. It does not guarantee that the compositor displayed a frame or that the GPU met a deadline. A visible, non-immersive WebGPU view is required. Removing the application condition resets the clock. WebXR owns immersive timing.

Run `node misc/webgpu_scripts/content_runtime/test_screen_cadence.cjs` from the engine root. Check movement and browser callback intervals independently on device. Capture foreground visibility, actual viewport size, temperature, and transition times. Preserve the same content for both tests.

## Finishing startup beneath a host cover

When a host owns an additional opaque startup cover it can report that state to the driver. Keep the function synchronous and inexpensive. Use only the first fully covered screen and release immediately when it is shown or abandoned.

```js
window.godotCoveredScreen = () => firstView && !playing && !aborted &&
    !document.hidden && !cover.hidden && !immersive;
```

The driver continues to observe loading mode 1 until the host releases the cover. This keeps speculative fallback requests from competing with required startup work. The built-in loading hold and verified desktop warmup have priority. This does not set, hide, or reset any pipeline counters. Required work, visible waits and the final queue fence are still enforced. Once visible, leave the cadence policy independent of unrelated background pipeline counts. Never advertise a visible scene as covered.
