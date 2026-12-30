# Desktop startup demand under a loading cover

The optional plan schedules repeated missing render descriptors in front of the ordinary pipeline list. It reuses the exact shader identifiers, constants, formats, vertex buffers and explicit layouts from the verified native pack. Existing pack, group and XR file hashes and ordinals stay unchanged. This tool cannot invent missing shader code.

## Capture from a private development copy

Use the unminified JavaScript engine bundled in the export. Run the following command to produce a diagnostic loader and point only the test copy at its output.

```sh
python -B misc/webgpu_scripts/covered_demand.py instrument index.js diagnostic.js
```

In the test build set `window.__godotCaptureCovered = {base: window.__godotRenderGroups.base, rows: []}` between configuration and engine startup. Do not enable the supplement during capture. At first playable reveal, save the JSON serialization of that object, then clear it. Repeat using the same export and device profile. The exporter rejects mismatched traces, unknown modules and layouts, duplicates, more than 16 rows or more than 64 KiB of descriptor data.

```sh
python -B misc/webgpu_scripts/covered_demand.py plan index.pipelines.pack cold.json warm.json
```

Set `window.__godotCoveredDemand` to the returned JSON object in trusted release configuration. Keep the normal production engine. The recorder is unnecessary for replay. Create a fresh plan if the pack changes. Preserve your authenticated shipment manifest. SHA-256 alone does not authenticate a modified release.

## Admission and fallback

Supplemental work requires the exact base digest, the native canvas format, matching shader features, the ordinary tracked render-group path and an eligible desktop image queue owned by this device. XR, inaccessible pins, missing owners, recording, alternative verification paths and hidden views keep ordinary demand. All future matching uses the engine's full descriptor key. Failure falls back to normal demand with failure counters intact. No additional file, external fetch or service worker is required.

For a frozen scene with a participating covered-frame host, `window.__godotReserveCovered = true` reserves the existing short bursts for useful work. While a native hold merely polls pending pipelines, up to 48 such polls can stay on normal requestAnimationFrame without spending the 32-callback allowance. The host must still submit actual complete frames, own its loading cover and observe all of its ordinary readiness, visibility and final fence requirements. Never use these callbacks to advance visible gameplay or simulate early input.

Measure startup, first real input, scene crossings, and complete routes. Inspect `__godotWebGPUPackStats.coveredDemand`, compilation failures and descriptor hit counts. Run `test-covered-demand.mjs` and `test-reserve-covered.mjs` alongside the normal pipeline and grouped replay suites. Disable by omitting both configuration fields.
