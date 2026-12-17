# Forward+ instance metadata on dense geometry

**Keep `rendering/lights_and_shadows/forward_plus/forward_instance_metadata` off by default.** Passing instance flags and the light layer mask through the vertex shader helped in 11 of 22 workstation tests. It slowed 8 and the other 3 were inconclusive. All 22 pairs produced byte-identical opaque HDR color in both orders. These counts describe the chosen stress tests. They do not estimate how often the setting will help in games.

![Paired changes in opaque GPU time for standard, custom and wide shaders with one mesh and two MultiMesh draws](../misc/webgpu_scripts/checkpoints/metadata-stress/stress.svg)

## Why one threshold would fail

At 131,072 triangles the same screen area took **6.54% less** opaque pass time with the standard material. A custom material with many more varyings took **3.61–3.67% more**. At 524,288 triangles all three materials ran slower. With 2,048 MultiMesh instances, simple tiles gained 6.4–8.9%. Subdividing the same tiles removed the clear benefit. Neither triangle count nor instance count alone predicts whether the change will help.

The previous [resolution test](webgpu-resolution-cost.md) found a small saving in a scene with 26 triangles. This follow-up compares the compiled Godot setting off and on with increasing geometry complexity. Both arms retain the same single-sun and omni texture options as that experiment. No game setting or rendering feature changed. This comparison measures the cost of the opt-in within Godot. It does not establish an overall speed ratio against PlayCanvas.

The table gives the forward and reverse medians of paired savings in GPU microseconds. A positive value means the enabled path was faster. Each arm has the same projected area of 1,274,382 pixels. The largest penalty of 21.504 µs is about **0.022 ms** in this pass. These figures exclude the rest of the frame.

| Geometry | Triangles | Standard | Custom | Wide |
| --- | ---: | ---: | ---: | ---: |
| Single mesh | 2 | +1.408 / +1.408 | +1.216 / +1.088 | +1.088 / +1.152 |
| Single mesh | 8,192 | +1.664 / +1.792 | +1.536 / +1.536 | +1.152 / +0.960 |
| Single mesh | 32,768 | +2.048 / +2.112 | — | — |
| Single mesh | 131,072 | +2.560 / +2.560 | +0.128 / +0.256 † | −5.760 / −5.632 |
| Single mesh | 524,288 | −3.072 / −3.072 | −6.144 / −6.144 | −21.504 / −21.504 |
| MultiMesh | 4,096 | +1.664 / +1.664 | +1.600 / +1.536 | — |
| MultiMesh, half lit | 4,096 | +1.664 / +1.664 | — | — |
| MultiMesh | 262,144 | 0.000 / −0.512 † | −2.048 / −2.560 | −10.240 / −10.240 |
| MultiMesh, half lit | 262,144 | −1.024 / −1.024 † | −2.560 / −3.072 | −8.960 / −9.728 |

A dash marks an untested combination. † indicates a result within the repeat variability or below the consistency criterion.

## What changes when depth rejects every pixel

A second paired test reused seven of the same scenes, GPU pipelines, bindings, draw counts and meshes. For each arm the harness alternated the original prepass depth with a separate depth attachment cleared to 1.0. It prepared the attachment outside the timing interval. A white output probe confirmed zero surviving pixels. Every hidden pass matched the same clear-color hash. Restoring the original depth restored each original HDR hash.

The table reports a separate set of 32 paired rounds per order. Each comparison uses the same visibility condition for both arms. Timings are paired savings in µs.

| Test | Visible, forward / reverse | Fully hidden, forward / reverse |
| --- | ---: | ---: |
| Standard, 2 triangles | +1.536 / +1.280 | 0 / 0 |
| Standard, 131,072 | +2.560 / +2.560 | 0 / 0 |
| Standard, 524,288 | −2.048 / −2.048 | 0 / 0 |
| Custom, 524,288 | −6.144 / −6.144 | 0 / 0 |
| Wide, 131,072 | −5.632 / −5.120 | 0 / 0 |
| Wide, 524,288 | −20.480 / −22.528 | 0 / 0 |
| Wide MultiMesh, 262,144, half lit | −10.240 / −8.704 | −3.072 / −3.072 |

For the widest single mesh, depth rejection removed the measurable median penalty despite the same submitted geometry. In the MultiMesh case a smaller penalty persisted in 27 and 31 of 32 rounds. This suggests the largest differences depend on what the GPU does with visible primitives. The test cannot attribute them to a specific cache, varying bandwidth or occupancy limit. Depth rejection can change several hardware stages together. A zero median can hide a sub-tick cost. Per-pass timer steps range from 0.256 to 2.048 µs after batching.

## What was verified

* The production Web template is the same one used in the resolution checkpoint. The two packs contain their own baked shaders and use the same release WebAssembly and JavaScript. The build manifest names `b636da4c87`, the checkpoint immediately after engine change `8faebbcac1`. The template's embedded revision predates that commit. Its SHA-256 matches the previously recorded build.
* One orthographic camera, one directional light, a 2118 × 853 target and the same area of a front-facing plane are used throughout. Each additional subdivision changes the number of submitted triangles. MultiMesh uses two groups of 1,024 tiles on alternating layers. The split mask preserved the hash of the 1,024 lit tile centers and changed the hash for the other group relative to lighting both layers.
* The standard shader uses four interstage locations. The custom material uses nine, including color, two UV sets, tangent, binormal and one custom vector. The wide material uses 21, with 13 custom four-component vectors extending through location 27 on a device reporting 28. The captured WGSL confirms the same locations in both arms. Only location 10 widens from a flat unsigned index to three flat unsigned integers. The shader families also differ in arithmetic. Comparisons isolate the metadata change **within** each family.
* The recorder freezes the native opaque draw list and copies the prepass depth and original RGBA16F attachment. Each replay and duplicate must hash to the corresponding original and match across arms. A separate untimed white output checks coverage. The archived hashes allow comparison of these checks. Full framebuffer contents are not archived.
* Chrome 159.0.8154.59, RTX 5080, driver 32.0.16.1060. Each order rotates four timed batches per round, including a duplicate of each arm. Each batch contains 32–256 native pass replays, with the first and last pass timestamped. One extra replay precedes the timed region. After four warmup rounds, the analysis averages each arm's two measurements per round, subtracts enabled from disabled, then takes the median of 32 paired differences. Percentages use the median disabled time. The second run reverses scene order and mirrors batch order.
* A clear direction requires at least 24 of 32 rounds in that direction in **each** order. The median difference must also reach one timestamp tick per batch and exceed both arms' median absolute duplicate differences. This is a descriptive screen for this experiment. It does not establish a population confidence level.

## Decision and next experiment

Leave the feature opt-in. Keep the original shading, precision, layer masks, geometry and quality settings intact. A useful next comparison would test a draw-uniform lookup for draws that share one instance record. MultiMesh and ordinary auto-batched draws have different indexing rules. Any such experiment must preserve per-instance indexing when records differ and validate both paths with mixed masks. This checkpoint changes only the setting description, test evidence and documentation.

These are steady-state opaque pass timings on one workstation. CPU cost, full-frame presentation, transparent draws, other GPUs, multiview, mobile and full repository CI remain untested here.

## Reproduction

The [evidence archive](../misc/webgpu_scripts/checkpoints/metadata-stress/evidence.zip) includes the fixture, export scripts, shader captures, export logs, paired samples and depth controls. The [results](../misc/webgpu_scripts/checkpoints/metadata-stress/results.json) include the archive hash and all medians. From the repository root run the offline audit with Python 3.

```text
python misc/webgpu_scripts/checkpoints/metadata-stress/verify.py
```

For a new capture, extract the archive into a fresh directory. Use the same editor and template from the resolution test or rebuild following its instructions. Adjust the local engine and Playwright paths in the scripts. The template hash in `stage.py` pins the original measurement. Record a fresh hash separately when comparing another build. WebGPU timestamp queries and enough interstage locations for the wide material are required. Run these commands serially from the extracted directory.

```text
python stage.py
node stress.mjs
node stress.mjs --reverse
node depth.mjs
node depth.mjs --reverse
```

The offline verifier targets the archived hardware, browser, template and shaders. Use a separate directory for other configurations to preserve the evidence.
