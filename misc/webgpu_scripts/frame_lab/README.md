# WebGPU and WebXR validation branch

Compare against e354fa7cfed5d2de99dbfd6a591dad95e7adc889 in a separate worktree. Run from the repository root with Python 3, Git, Node 24, g++ with UBSan and Godot 4.8 available. The following checks cover the JS bridge, extracted C++ driver logic and scene generation. They cannot certify browser or headset performance.

```sh
node --test misc/webgpu_scripts/frame_lab/xr/frame.test.mjs misc/webgpu_scripts/frame_lab/xr/indirect15.test.mjs
node misc/webgpu_scripts/test-xr-foveation.mjs
node misc/webgpu_scripts/test-pipeline-pack.mjs
node misc/webgpu_scripts/frame_lab/layers/pacing.mjs
node misc/webgpu_scripts/frame_lab/layers/check.mjs
python misc/webgpu_scripts/frame_lab/driver/regression.py .
python misc/webgpu_scripts/test-bundle-buffer-lifetime.py
python misc/webgpu_scripts/frame_lab/driver/windows.py --test
python misc/webgpu_scripts/frame_lab/test_compare.py
python misc/webgpu_scripts/frame_lab/bench/smoke.py --frames 30 --warmup 5
```

Also record texture_fingerprint, reference_workload, hdr, fog, lod and gpu_timing_source alongside the comparison settings below. Identify the actual imported textures, other active scenes and timing method.

Each metric needs samples from every frame of every run to produce paired deltas. A missing GPU timestamp can hide a slow frame. The comparator preserves each run’s descriptive statistics and lists counts in input order under `incomplete_metrics` when some observations are missing. An entirely absent metric has null deltas and zero samples. Complete frame timings remain comparable independently. For example, if GPU counts are 100, 100, 100 and 99, no GPU delta is reported for the series. Check frame counts before interpreting tail statistics. With fewer than 100 frames the nearest-rank P99 equals the maximum.

For WS-01 check hostname, nvidia-smi and browser GPU diagnostics first. Serve the frame_lab folder on localhost and open adapter.html. Reject fallback, software and ambiguous adapters for RTX results. Confirm the adapter in the actual engine run too. Run layers/probe.html and xr/indirect15.html separately. Verify the web template uses the current checkout and WebGPU before collecting samples. Use the existing scoreboard and the exported bench project with matched browser, quality, resolution, refresh and paths. Compare default against WEBGPU_TRIM_INDIRECT_UPLOADS and WEBGPU_SKIP_UNBINDABLE_EPOCH separately as C++ compile definitions. Both experiments default off. The replay guard and XR fixes are active on this branch.

Use ?scene=moving&warmup=2700&frames=5400&build=baseline&perfcounters or change scene to empty, identical, unique, churn, golf, cockpit, forest, lights or particles. Add xr=1 for immersive runs on a supported headset. Compare at least three alternating run pairs via python misc/webgpu_scripts/frame_lab/compare.py A1.json B1.json A2.json B2.json A3.json B3.json. Feed plain perfcounters console logs into driver/windows.py on stdin. Capture complete windows one client at a time. Keep raw reports outside source control. Browser timing does not measure missed compositor frames. Reject any visual regression and defer noisy changes.

Every sample requires frame_ms. If any row has a frame index, all rows must be numbered consecutively from zero. GPU samples may still be unavailable. For matched comparisons, record camera, camera_path, aa, quality, effects, lighting, refresh_hz, render_scale and workload as top-level JSON fields in each trace. Use the same units and stable identifiers across engines. Any supplied field must be present, non-null and equal across all runs. The stock fixture does not supply these extra fields. Check unreported_settings against capture records before claiming parity. The comparator cannot verify the rendered image.

## Check a visual change against an independent renderer

The optional image gate uses Python 3.10+, NumPy and Pillow. Save final, opaque, 8-bit RGB or RGBA PNGs in sRGB with the same exposure. Normalize color profiles before comparison. Store captures outside source control. Use separate files for each backend, switch state and eye. Keep the camera, animation tick, assets and all other effects fixed.

```sh
python misc/webgpu_scripts/frame_lab/test_compare_effect.py
python misc/webgpu_scripts/frame_lab/compare_effect.py capture-set.json
```

Use one JSON manifest per tick. The test module's `fixture()` builds a complete synthetic example. The four entries per view are reference off, reference on, candidate off and candidate on. For a shader effect the reference could be native Vulkan and the candidate WebGPU. To check an invisible optimization, use independently captured repeats of the original renderer for the reference and disabled/enabled visits for the candidate.

| Manifest field | Value |
| --- | --- |
| mode | `effect` expects a visible change in both backends. `invariant` requires unchanged pixels within each backend. |
| views | `["mono"]` or `["left","right"]` |
| limits | Object with `endpoint_peak`, `delta_peak`, `delta_mean` in 8-bit code values and `min_changed` in pixels. Choose tolerances from repeated controls before scoring. Use zero for all four for exact invariance. |
| regions | Object keyed by view. Each value is an array of objects with unique `name`, `kind` and `xywh` in integer pixels from the top left. Supply a `protected` region such as text in each view. Effects also require a `target` region. |
| captures | Array of the records below. Record provenance at capture time. |

Each capture includes these fields.

- `file` is a PNG path relative to the manifest directory. `sha256` is the lowercase hex digest of the file. `view` identifies an eye or mono. `side` is `reference` or `candidate`. `state` is `on` or `off`.
- `tick` is a nonnegative simulation frame. `resolution` is an array of two integers, width then height. `color_space` is `sRGB8`.
- Match nonempty string identifiers for `scene`, `assets`, `camera`, `lighting`, `effects`, `aa`, `quality`, `exposure`, `pass`, `feature`, `texture_fingerprint`, `hdr`, `fog`, `lod` and `render_scale`. Use a separate nonempty `pose` identifier for the view and projection matrices in each eye.
- Match nonempty strings for `backend`, `browser`, `device` and `build` within each side. Use `native` for the browser on a native build. Match devices across sides and browser versions when comparing the same backend. Never change binaries between off and on within a side.

The gate compares the off and on images across backends and the signed change (on minus off) between them. It rejects opposite signs, changed protected pixels, and an effect that fails to change the minimum count of common target pixels in at least one shared color channel. It reports code-value errors, not perceptual quality. Exit codes are 0 for pass, 1 for a visual mismatch, and 2 for invalid input. An identical left/right frame or a uniform frame requires review. Reported metadata and file hashes cannot prove which renderer produced a frame, true stereo, motion comfort or optical readability. Review actual headset views separately.
