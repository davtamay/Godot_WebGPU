# Forward+ motion vectors and first-use fallback coverage

The [draw metadata comparison](webgpu-draw-shared.md) exposed missing geometry when a scene first enabled temporal anti-aliasing (TAA). The original WebGPU template showed the same failure. Waiting for compilation in a desktop diagnostic restored the draw, but the motion texture stayed at its clear value. These needed separate corrections.

## Renderer corrections

* `0c562ff1a6` matches the WebGPU shader outputs to the color targets. Forward+ normally reserves slot 1 for specular and slot 2 for velocity. The WebGPU driver packs the active targets. Without separate specular, it placed velocity at slot 1 and disabled writes because the shader still declared slot 2. With separate specular, WebGPU rejected the two-component output against a four-component target. The WebGPU bake now emits a four-component result at slot 1 or 2 as appropriate. The live framebuffer and the precompile description use the same layout. Other backends retain their original two-component declaration and location. The motion equation is unchanged.
* `a62240f667` corrects the depth binding used by subsurface scattering. The three-target test exposed an invalid compute bind group with Depth24PlusStencil8. The WebGPU layout and sampler now agree on non-filtering access for set 2, binding 0. That shader reads depth at the exact pixel center. The diffuse samples in set 0 still use linear filtering at fractional offsets. The test inspected both bound samplers in four dispatches per arm across the two blur directions.

Use a matching editor and Web template and re-export the shaders. Re-record pipeline coverage after rebuilding. Neither correction depends on the experimental metadata setting.

## What the workstation observed

Chrome 159.0.8154.59 on an RTX 5080 ran a 2118 × 853 orthographic scene. The plane moved right and left by 0.125 world units, alternating with stationary frames. In a frame with horizontal motion the expected velocity magnitude was `0.125 / (4 × 2118 / 853)`, about 0.012586. A sampled foreground texel gave 0.012581 with the correct sign and negligible vertical motion. Stationary samples were within the test tolerance. The previous shader left the velocity attachment clear even on the moving frames.

* The original and corrected opaque color hashes agreed on 36 sampled frames with TAA enabled at startup, disabled and restored. With normal scheduling both corrected arms drew the expected geometry in all 390 measured passes each.
* A separate diagnostic forced compilation to finish for the three-target comparison. All 60 frames per arm had matching color and motion hashes between metadata off and on, including 12 samples with a separate specular attachment. Both arms passed without a WebGPU validation error. We compare color before temporal accumulation. Corrected motion should change the final temporal reconstruction when objects move. This does not establish final-image equivalence to broken TAA.
* A fresh High gameplay export with both corrections and metadata enabled completed a 90-second Stormbreak mission with six saved, 64 drones disabled, 82 pipelines created, no reported errors or device loss. The same quality settings as the earlier missions include 4× MSAA and TAA off. The highest recorded post-warmup engine interval through 64 seconds was 23.339 ms. Browser callback intervals over the last 26 seconds peaked at 19.88 ms. Startup still included a 3.720-second interval. The mission does not exercise the TAA switch.

## Why a prepared build could still miss one draw

A normal asynchronous recording included the specialized two-output pipeline, but could miss the temporary fallback that was still compiling. The renderer can switch to the specialized pipeline before the fallback ever binds. The recording then lacks the key the driver needs on the first frame after a change. A pack containing a compiled pipeline is insufficient if the driver cannot request it early.

The following counts cover 520 scheduled color passes per run. Each 130-pass segment toggled between ordinary output and TAA, starting with TAA off. The first two rows used the motion-only build. The remaining rows used the build with the depth correction. The same-build key removal and restoration isolate the effect of the fallback key.

| Workstation run | Missing with metadata off | Missing with metadata on |
| --- | ---: | ---: |
| First switch during ordinary recording | 66 | 63 |
| Replay with the nine recorded pipelines | 1 | 1 |
| Replay with 12 pipelines including the fallback | 0 | 0 |
| Ignore just the fallback key and keep the 12-pipeline pack | 1 | 1 |
| Restore the key and reverse the initial arm order | 0 | 0 |

The control replaced the first character of key `b24a68036e0090c1` with a comment marker in the staged key list. The verifier hashes the recorded vertex and fragment sources with the driver's algorithm and finds fallback shader `5fe9441a7849191a`. The pack, shader code, WASM and other key entries were unchanged. The missing draw occurred at transition tick zero, before the first HDR sample. Counting every pass caught an interruption that a screenshot comparison alone missed.

### Export workflow

For selected scenarios, enable `record_fallbacks` in the [startup preparation profile](webgpu-startup-tooling.md). Only the first desktop recording waits for compilation. Verification and the resulting game keep normal asynchronous scheduling. The setting defaults to false. Waiting synchronously in production risks stalls and device loss on some drivers.

The 12-pipeline packs were 598,276 bytes enabled and 570,114 bytes disabled. The nine-pipeline examples from the preceding build were 494,568 and 396,062 bytes. Pack size and startup cost depend on the scene, the recorded variants and compression. These runs do not isolate incremental startup time. The complete export tool also collects startup dependencies. It produced a 20-pipeline pack of 810,076 bytes with transport compression disabled, verified the replay and confirmed the source fixture was unchanged. A separate inspection of that final export observed zero missing draws across all 520 passes and matching HDR and motion hashes at all 48 sample points.

These checks address the covered transition. They cannot guarantee smooth presentation on another GPU, with an unvisited shader variant, during a device reset or under thermal pressure. No phone or immersive XR runs were made. No changes were made to a game's source or fidelity settings.

## Checks and evidence

Run these from the engine root. The first test uses a C++17 compiler and preprocessor. The last two audits use Python with assertions enabled.

```text
python misc/webgpu_scripts/test-forward-motion-output.py
python misc/webgpu_scripts/test-prepare-startup.py
python misc/webgpu_scripts/checkpoints/draw-shared/verify.py
python misc/webgpu_scripts/checkpoints/forward-motion/verify.py
```

[Results](../misc/webgpu_scripts/checkpoints/forward-motion/results.json) and [evidence](../misc/webgpu_scripts/checkpoints/forward-motion/evidence.zip) include the regression controls, staged fixture sources, shader packs, build hashes, browser captures and export diagnostics. The engine binaries, game, and framebuffer images are omitted. The audit verifies recorded hashes, sampled half-floats and pass counts. It cannot reconstruct images from hashes. The captures use local paths and toolchains. The negative controls in `reject.py` exercise ten failure cases.

The motion-only build embeds `cce4529c6b` plus the archived motion patch. The build with both corrections embeds `bc0bc84ec3` plus the archived combined patch. These are pre-commit binaries. Use their actual embedded hash for local replay. A fresh rebuild must generate its own recording. For the automatic run, the input was the staged `depth/staged/on` fixture and the archived `fallbacks.json` profile. In this fixture `cold` selects the first-use route. It has no special meaning in other games.
