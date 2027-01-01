# Verified first-scene loading

On exports with a common initial pack, the host can request the first two 8 MiB parts during the launch menu. Enable only after measuring first play and the extra data transferred before consent to play. The worker reserves a shared buffer for the entire pack, with a 128 MiB ceiling. An abandoned menu can use up to 16 MiB of data for the first two parts, plus the independent binary hint and any application requests. On constrained connections these requests can compete with the initial WASM download. The API is opt-in.

Call these hooks after installing the export configuration and split-tail metadata, before starting a screen or immersive session.

```js
Engine.preloadLaunchBinary(config);
Engine.prepareSceneLead(config, { parts: 1 });
```

Pass the optional parts value of 1 to bound work before a decision to one 8 MiB part. Omitting the option retains the two-part cap. This limit ends at adoption and the ordinary delivery window applies. The preloader returns a Boolean indicating whether it started the worker. Normal game startup works without it. Retain the normal startGame and preloader path. The host must keep the same document location, filenames, sizes, part hashes and scene metadata until adoption. Use only single-origin, directory-relative exports with no base URL override. A new call while one is pending is ignored. Until the handoff, no adapter or presentation mode is chosen by the worker.

The common startup path accepts a matching screen load with the standard three-request window. It checks the identity again and transfers the status, verified bytes and completion promises. Changing the pack, choosing XR, disabling parts, narrowing the request window or waiting 30 seconds retires the speculative job. An unavailable worker leaves the ordinary path available. Integrity failures do not permit unverified bytes. The worker waits before making a full-file retry. Unobserved page startup, data saver, cellular or slow connections reported by the browser, a missing isolation or crypto feature and insufficient device capabilities bypass the option. It requires at least eight reported threads and 8 GiB of reported device memory. An active screen session continues to use its own delivery checks.

Inspect window.__godotWebGPUStartup.sceneLead for the start, adoption time, selected part limit and bytes already verified when adopted. Preserve the no_scene_lead query parameter in hosts that normalize their URLs, or omit the call completely for a control. Confirm the metric is absent on the control. For cold comparisons use fresh profiles or unique paths for every asset, including worker requests. Disabling the page cache alone can leave worker responses cached.

Run node --test test-scene-lead.mjs test-pack-parts.mjs test-preloader-stream.mjs test-adaptive-startup.mjs test-covered-prefetch.mjs test-launch-binary.mjs in this directory. To compare first play on hardware, record initial engine and pack transfers, actual tap time, first accepted input, device state and mesh availability across reversed-order trials.

When a lead is adopted while the first read is still in progress, the verified worker can fill the remaining approved slots immediately. The pre-adoption cap still applies until the resume message. Publication stays ordered, with no expansion of the resident queue. Split tails still wait for the verified scene boundary. The original-file fallback is independent of this optimization.
