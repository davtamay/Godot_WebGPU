# Forward+ point-light reads on frozen pixels

The [dirty light-row follow-up](webgpu-forward-plus-dirty-light-rows.md) covers sparse uploads, exact HDR checks and the S25 gameplay protocol.

On the RTX 5080, putting the two most frequently used point-light records in a texture recovered 60.7–60.9% of the 64-light opaque-pass gap between Godot and PlayCanvas running Godot's light equations. It recovered 9.1% at two lights and zero at zero lights. In the compiled Godot web export, the corresponding change saved 86.016 µs at 64 lights in both run orders. The candidate is an opt-in engine setting. Whole-viewport results with a moving light varied by run order.

## Attribution

Times are GPU microseconds per opaque pass. Each cell gives the median within-round difference in the forward and reverse sessions. The percent uses the matched-equations gap measured in the same session. Each difference is paired before taking its median, so independently rounded columns need not add up.

| Overlapping point lights | Godot minus PlayCanvas with Godot equations | Saved by changing Godot's two reads | Gap remaining | Share recovered |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 24.576 / 24.576 | 0 / 0 | 24.576 / 24.576 | 0% |
| 2 | 30.037 / 30.037 | 2.731 / 2.731 | 27.307 / 27.307 | 9.1% |
| 64 | 174.763 / 166.571 | 106.496 / 101.035 | 66.901 / 65.536 | 60.9% / 60.7% |

Godot's record has a 224-byte stride. The tested data were position and inverse range in one texel, then RGB and attenuation in a second. At 64 lights, switching just the first group saved 41–46 µs and switching just the second saved 52–57 µs. The compiler may change scheduling when a resource access changes. These timestamp deltas measure the consequence of the change, including that scheduling effect.

An independent control ran identical WGSL lighting and surface reconstruction with identical light values, order and pixels in both engines' draw calls. The PlayCanvas-style texture layout saved 65.536 µs over the wide storage-buffer layout in Godot's draws and 60.075 µs in PlayCanvas's draws. Packing the same fields tightly in another storage buffer saved 0–5.461 µs in this control. With the full light equations, dense storage saved Godot 27–31 µs and slowed PlayCanvas by 71 µs. The texture access path accounts for substantially more than record compaction alone on this GPU. The exact division among cache hits, memory transactions and instruction scheduling remains unmeasured.

The percentage above uses PlayCanvas with Godot's point-light equations. The [earlier light-count test](C:/Users/davta/work/perlight-20261214/cross-engine/light-count/CHECKPOINT.md) measured a wider 341 µs gap at 64 lights with each engine's standard equations. This experiment also leaves the zero-light floor and the remaining matched-equations gap open.

## Compiled engine check

The opt-in project setting is `rendering/lights_and_shadows/forward_plus/omni_light_texture`. The engine uploads the original float bits into an RGBA32Uint texture, loads two texels in the Forward+ fragment shader and reinterprets the bits as floats. Integer texels work without float texture filtering. Ordinary light buffers still supply masks, baking, projectors, shadows and other fields. The default setting uses the existing storage-buffer path. The fixture supplies lights, surfaces and camera poses. All runtime changes in this candidate are in the engine.

Both arms used the same release WASM, separate editor-baked shader packs, the original cluster traversal and original engine-generated WGSL. Capturing the live pipelines found zero versus two texture loads. Complete RGBA16F images matched byte for byte at 0, 2 and 64 lights and matched the archived baseline. A two-light shadowed scene produced a distinct image that also matched between arms. A moving-light exercise verified repeated GPU uploads and exact parity after the light returned to its original pose.

| Overlapping point lights | Compiled setting off, µs | Compiled setting on, µs | Paired saving, µs |
| ---: | ---: | ---: | ---: |
| 0 | 34.816 / 34.816 | 32.768 / 32.768 | 2.048 / 1.024 |
| 2 | 57.344 / 56.320 | 53.248 / 53.248 | 2.048 / 2.048 |
| 64 | 770.048 / 770.048 | 684.032 / 684.032 | 86.016 / 86.016 |

The timed editor and release template were built at `170d21cf75`. After restoring three existing editor setting labels and documenting the new option, both were rebuilt at `85cc377315`. All 159 shader cache payloads per arm were byte-identical to the timed build, and the final export reproduced the 64-light and shadowed HDR images.

The 64-light saving is about 11.2% of Godot's compiled opaque pass. The compiled timer step was 2.048 µs per pass, so the low-count differences are near the measurement resolution. This compiled comparison uses the branch that already includes the standalone empty-spotlight optimization. The attribution comparison uses archived stock patch 393. Their denominators differ.

## Cost outside the opaque pass

A separate test opened one export at a time, kept normal render bundles enabled, and collected the engine's viewport GPU timing during live rendering. Each observation covers a three-second window after two seconds of settling. These are GPU viewport means. Browser presentation and main-thread time require separate measurements.

| Live condition | Off then on, ms (off → on) | On then off, ms (off → on) |
| --- | ---: | ---: |
| 2 lights, one moving | 0.792 → 0.538 | 0.500 → 0.521 |
| 64 stationary lights | 1.482 → 1.432 | 1.596 → 1.433 |
| 64 lights, one moving | 1.973 → 1.512 | 1.489 → 1.562 |

The moving case reversed direction at both counts. In the instrumented 64-light run, each change uploaded the configured 512-light texture, 16 KiB in eight buffer-to-texture copies. Stationary data skipped repeat uploads. The renderer also needs one extra sampled-texture binding. The next engine experiment is to update just the dirty light rows and time a moving view in both orders, with a material at the texture-binding limit and an S25 run before considering a default change. The present results establish a desktop fragment-pass saving. They do not establish S25 gameplay performance or sprint-hitch attribution.

## Measurement and reproduction

- Chrome 159.0.8154.59, NVIDIA Blackwell, PlayCanvas 2.23.3, Godot stock `a1f9af5db3`. The frozen fixture covered exactly 1,331,726 pixels at 2118 × 853, with 26 triangles, three instances, a loaded depth attachment and an RGBA16F target.
- Physical lights were identified from both GPU data sets before selecting subsets. Both engines used the same light IDs. The matched-equations diagnostic bypassed cluster lookup and retained each engine's accumulation order. The separate identical-WGSL control also matched accumulation order and used colors representable in PlayCanvas's packed format. Godot's native candidate retained all original color bits. A deliberate wrong color-record index failed the HDR gate at two lights.
- The four diagnostic sessions recorded 4,392 GPU timestamp batches of 24 opaque passes, with every case in every timing slot. Preparation and readback were outside the timed interval. The production-export sessions alternated order over 32 paired batches of 32 passes per count. All timings are from the workstation.
- The [evidence archive](../misc/webgpu_scripts/checkpoints/forward-plus-light-reads/evidence.zip) contains the raw timestamps, image hashes, engine and asset identities, and the workstation harness and fixture source. To verify the saved observations on any Python 3 installation, run `python misc/webgpu_scripts/checkpoints/forward-plus-light-reads/verify.py` from this checkout. The [workstation directory](C:/Users/davta/work/perlight-20261214/cross-engine/light-reads) also contains the original exports, individual JSON files and build logs.
- On the original workstation, reproduce the diagnostic with `node run.mjs`, `node run.mjs --reverse`, then the same pair with `--payload-texture`. Recompute the tables with `python attribute.py`. After building a matching editor and release Web template, `python stage.py` stages benchmark-only projects. Run `node native.mjs`, `node native.mjs --reverse`, and `node live.mjs` sequentially. The local HTTP servers use loopback.
