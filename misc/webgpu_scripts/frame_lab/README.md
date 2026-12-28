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
