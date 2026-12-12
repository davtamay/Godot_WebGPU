# SSIL and shadow buffer experiment

This directory preserves the native renderer diff tested on patch 373
(`58abe1ba3d`). The profiling branch and its release binary retain baseline
renderer behavior. In a clean checkout of this research branch, run the
following commands from the repository root to build or inspect the candidate.

```sh
git apply --check --whitespace=error-all misc/webgpu_scripts/checkpoints/s25-lighting-experiment-20261212/lighting-candidate.patch
git apply misc/webgpu_scripts/checkpoints/s25-lighting-experiment-20261212/lighting-candidate.patch
git diff --stat
```

The native diff creates SSIL importance-map resources and clears their
counter only at the adaptive Ultra quality level. It also retains the last
implementation uniform data for each Forward+ buffer slot and updates that
buffer when the bytes change. The per-view camera and light matrices use a
separate buffer. All authored lights, shadow settings, sample counts and
resolutions stay at their configured values.

The test scene in `fixture/` renders six stages, including switching SSIL
quality and disabling each effect as a positive control. To render native
reference images, create an empty output directory and pass its absolute path
as the first user argument to the matching Vulkan editor.

```sh
godot --path misc/webgpu_scripts/checkpoints/s25-lighting-experiment-20261212/fixture --rendering-method forward_plus --rendering-driver vulkan --fixed-fps 60 -- /absolute/output/directory
```

* All six compared images matched the baseline on desktop WebGPU and Vulkan.
  The effect-off controls changed thousands of pixels.
* A 60-frame command census recorded 177 baseline copies of 144 bytes and
  59 four-byte clears. The candidate recorded zero of each.
* At full quality on the S25, baseline versus candidate averaged 44.9 versus
  31.9 fps in baseline-first order and 25.7 versus 42.4 fps in candidate-first
  order. Each engine ran faster in first position. A sustained S25 speedup
  remains unverified.

`s25-results.json` records the native diff digest, both tested runtime
digests and the two orderings. The pixel and command JSON files record the
desktop checks. The parent branch contains the independent diagnostics
and the handoff for further engine work.
