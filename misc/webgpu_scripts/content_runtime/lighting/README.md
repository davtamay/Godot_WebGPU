# Mobile lighting invalidation tests

## CPU checks

Run `python -B check.py` from this directory in a Visual Studio x64 developer prompt. It builds the local renderer methods and a negative control from revision `1fd99b10675de71d1bc2b2736a3693f407fe1770` in a temporary directory. That commit must be available locally. These tests use lightweight stand-ins for GPU resources and containers. They exercise the actual invalidation, allocation and capture setter bodies. If those methods move, update the extraction checks alongside them.

The tests cover retained atlas slots, paired omni slots, growth, eviction, atlas recreation, object and light layers, casters independent of receivers, material changes, movement, multi-camera dirty state and all nine probe coefficients. The expected previous behavior is deliberately checked to show whether the tests can detect a regression.

## Browser checks

Use Chrome with WebGPU, Playwright, Python with NumPy and Pillow, a matching editor and two threaded WebGPU release templates. Build the reference and patched templates from the same base, toolchain and flags. Keep other jobs off the GPU. Use a fresh output directory and run the following from a directory where Node can resolve Playwright.

```powershell
# Set $tools to misc/webgpu_scripts and $check to a new absolute output directory.
$test = "$tools/content_runtime/lighting"
python -B "$tools/build-shadow-pass-fixture.py" --lighting-check --editor $editor --tint $tint --template $patchedZip --output $check
node "$test/check_browser.mjs" control $check $originalUnpacked
node "$test/check_browser.mjs" patched $check $patchedUnpacked
node "$test/check_browser.mjs" forced $check $patchedUnpacked
python -B "$test/compare.py" $check
```

The unpacked directories contain godot.js, godot.wasm and the two audio worklets. The harness serves one scene pack over loopback, records draws at the selected ticks, lets the scene settle, and captures the same 960 × 540 canvas in each run. The page needs the test driver to advance between poses. The final run alternates the lights' shadow caster masks twice per frame starting at tick 300, restoring the final mask before rendering. This forces fresh maps for the caster-only poses. Earlier frames follow the normal patched path.

At tick 91 the moving object is excluded from the caster mask. At 134 it must update shadows. Removing the lighting volume at 170 and restoring it at 200 must change the image and then return to the original. Ticks 241 and 271 change visibility fade settings. The last phase switches to an object outside the lamp's receiver mask that can still cast. The old reference can leave a stale shadow there. Compare against the forced run and verify that the reference actually took fewer draws at 360. Images are compared exactly on the same GPU. The harness tests correctness and draw decisions. It does not time the GPU or measure headset presentation.
