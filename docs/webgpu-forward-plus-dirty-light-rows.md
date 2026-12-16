# Forward+ dirty light rows

Engine commit `0c2b4e3174` updates only changed rows of the optional full-precision point-light texture. A row holds position, inverse range, RGB and attenuation in 32 bytes. The renderer compares these fields in GPU light-index order, groups adjacent changed rows, and skips the gaps. It retains the ordinary storage-buffer path as the default. The row uploader shares the existing staging, synchronization and texture-copy code with complete-layer updates.

## Workstation verification

The release Web template and matching Windows editor built successfully. Chrome 159 on the RTX 5080 rendered three frozen poses at 2118 × 853 with both paths. Each complete HDR image matched stock byte for byte. The shader modules contained zero light texture loads with the setting off and two with it on.

| Changes following initialization | Captured destination rows | Copies per change | Payload |
| --- | --- | ---: | ---: |
| 64 stationary lights | None after populating rows 0–63 | 0 | 0 |
| One moving light among 64 | 63 | 1 | 32 bytes |
| Three changing lights among 64 | 8–9 and 51 | 2 | 96 bytes |

The single-light and sparse tests each captured 308 changes. Redirecting the row-63 write to row 0 caused the moved image to differ from stock, confirming the image test detects a wrong destination. Before this change the same capacity texture uploaded 16 KiB in eight copies per change. Payload sizes describe texel data. Driver staging can include row alignment. The texture still receives a full initialization at allocation. [Prior engine checkpoint](webgpu-forward-plus-light-reads.md)

Stormbreak's 64-second High Showcase route reached extraction with all six crew. In a separate workstation run with GPU copy counting enabled, every upload after initialization covered one to three rows. The capture counted 227 one-row, 252 two-row and 2,631 three-row copies. The camera moves through the original level, changing camera-relative light data. The synthetic fixture moves a light in world space. No gameplay code or quality setting was changed in the game repository.

## S25 comparison

The phone page alternates a world-space moving-light fixture with the normal Stormbreak route. The arm order is stock, candidate, candidate, stock. Both use the same release WASM. Their baked shader packs select the standard Forward+ storage-buffer path and the optional dirty-row texture path respectively. All 2,979 game pack entries outside project settings and the shader cache are byte-identical. The game checks full render scale, 4× MSAA, High Showcase, viewport, and route outcome. Each leg saves to browser storage and to the workstation. The full workstation run saved all four moving-light reports and all four High gameplay reports in both run orders. None of the eight tests requested another full WASM or pack download.

## S25 decision

**Keep the standard buffer path as the default.** All eight results arrived from the Galaxy S25 Ultra. The experiment switched from stock to the texture path with sparse uploads. It cannot separate the cost of uploading the rows from the cost of reading them. The 32-byte update is a verified reduction in transfer size. The gameplay data give no reason to enable the texture path.

All four 64-second High Showcase routes completed with the same 1614 × 650 canvas, 4× MSAA, full scale, six survivors, matching game settings and zero content waits. Values below are main-loop milliseconds per frame, excluding warmup. The route mean weights each phase by its frame count within a visit. Each engine's mean weights its two visits equally. Positive differences mean the candidate took longer.

| Area | Stock mean | Candidate mean | Candidate minus stock, stock first | Candidate minus stock, candidate first |
| --- | ---: | ---: | ---: | ---: |
| Route | 24.65 | 26.94 | +4.22 | +0.36 |
| Forest | 22.15 | 25.16 | +5.55 | +0.47 |
| Laboratory | 29.39 | 30.86 | +2.18 | +0.76 |
| Extraction | 22.29 | 24.33 | +4.26 | −0.18 |

In recorded order the route took 22.52, 26.74, 27.14 and 26.78 ms per frame. The two stock visits differed by 4.26 ms, more than the 2.29 ms difference between engine averages. The laboratory 95th percentiles were 46.00, 63.75, 61.75 and 59.75 ms. Neither order showed better mean route time or better lab p95 with the candidate. With two observations per arm and that much baseline drift, the size of any causal penalty is unknown.

The server saved the first stock moving-light report 4 hours 15 minutes before the first gameplay report. The remaining seven reports arrived within 309.25 seconds of one another. Their route order is intact. The four fixture GPU means were 20.674, 50.535, 50.773 and 55.533 ms. Exclude the interrupted fixture comparison from the performance decision. The last pair alone cannot establish a repeatable gain.

The existing workstation coverage capture recorded a mean of 0.225 point lights per covered MSAA sample over 24 forest frames and 1.909 over 28 laboratory frames. Both maxima were three. A 64-light stress case amplifies a very different part of the frame.

## A slowdown across several passes in an earlier stock capture

A separate S25 GPU profile at the same canvas size and quality recorded 18 complete lab samples after excluding the phase boundaries. To find a change independently of the lighting shader, select the largest increase between successive lab samples in the sum of copy, tonemap and blit. It fell between frames 1701 and 1764, sampled 5.35 and 6.67 seconds after the lab began. These are observations 1.32 seconds apart. The profile did not time every intervening frame.

| S25 GPU interval in ms | Frame 1701 | Frame 1764 | Median of four samples before | Median of four samples after |
| --- | ---: | ---: | ---: | ---: |
| First pass to last pass | 12.85 | 25.10 | 12.94 | 24.25 |
| Copy, tonemap and blit | 1.57 | 3.34 | 1.67 | 3.34 |
| Shared lighting and fog compute | 3.28 | 5.51 | 2.92 | 5.47 |
| Opaque geometry and sky | 4.46 | 9.96 | 4.72 | 8.98 |

Opaque draws fell from 348 to 335. Both samples recorded ten copy dispatches and 28 plus 11 lighting and fog dispatches. The combined copy, tonemap and blit time stayed between 3.28 and 3.54 ms across all 14 remaining lab samples and all 11 extraction samples, compared with 1.57–1.70 ms in the first four lab samples.

A workstation replay verified the SHA-256 hashes of the earlier stock WASM and pack. All 450 canvas acquisitions in the logged 26–34 second route windows used the same ordered compute pipelines and workgroup dimensions for the ten copy and 39 lighting and fog dispatches. The phone recorded counts only. This checks the workload structure on desktop. Shader inputs, runtime branching, memory contention and available GPU throughput can still change. Neither capture measures clock speed or temperature. The evidence supports a sustained slowdown across multiple GPU passes. It cannot identify thermal throttling or assign this change to the newer comparison.

## Reuse these measurements

Run `python misc/webgpu_scripts/checkpoints/forward-plus-dirty-light-rows/verify-s25.py` from the checkout. The [offline verifier](../misc/webgpu_scripts/checkpoints/forward-plus-dirty-light-rows/verify-s25.py) reads [S25 evidence and workstation command audit](../misc/webgpu_scripts/checkpoints/forward-plus-dirty-light-rows/s25.zip) and the original workstation build manifest. The evidence includes the eight reports as a single sequence, receipt offsets, the earlier stock pass samples, point-light counts and the command replay script. No device or fresh export is needed.

### Engine follow-up identified from texture bindings

At 30.08 seconds on the archived workstation route, the ten interleaved `CopyShaderRD` dispatches wrote two separate RGBA16F textures. In one-based order, dispatches 1, 2, 4, 6, 8 and 10 built [the six-level SSIL history](../servers/rendering/renderer_rd/effects/ss_effects.cpp#L424). Dispatches 3, 5, 7 and 9 built [four glow levels](../servers/rendering/renderer_rd/renderer_scene_render_rd.cpp#L617). Both started from the same scene color. The binding audit captured the source and destination texture identities, mip indices and dimensions. The phone measured only the entire pass.

The first operation writes a sanitized 1614 × 650 history image. The next reads its four texels per output to make level 1 at 807 × 325. This accounts for 8,392,800 bytes of logical reads per frame. Cache hits and actual hardware traffic were not measured. Test producing both levels together in the engine with a workstation replay first. A candidate must preserve [the four-tap addition order and non-finite handling](../servers/rendering/renderer_rd/shaders/effects/copy.glsl#L82), RGBA16F rounding, all edge texels at odd sizes, temporal history and the separate glow inputs. Reject mismatched pixels or a regression in the full pass. No gain is assumed. Keep the original HDR values and High settings as acceptance checks. Use the saved controls to flag drift and compare changes on the same frozen frames before considering any device validation. No repeat of this S25 comparison is planned.

## Download recovery history

The S25 reached the workstation through the earlier private test port, 48005. Its first download ended about three minutes after the initial request. That attempt stopped before timing. The resumed session subsequently completed. The original test page counted time from navigation even while files were transferring.

The landing page now preloads data before the first timed leg. It retains completed 128 KiB pieces in browser storage, verifies each piece by SHA-256, reuses byte-identical pack entries and checks all five files against the original release manifest. The preloader uses 40,871,242 compressed payload bytes across 315 pieces. Downloading the four original engine and pack pairs separately required 91,054,957 compressed payload bytes. These figures exclude HTML, JavaScript, the transfer manifest, network overhead and retries. This change is in the test harness. The engine, game content, shaders and measurement settings are identical to those used for the original comparison.

On the workstation, a forced request failure and a page reload interrupted the download. Chrome resumed from stored pieces and passed the checks for every reconstructed asset. The [workstation instructions](C:/Users/davta/work/perlight-20261214/cross-engine/dirty-rows/CHECKPOINT.md) include the current link and the S25 result location.

[Measured copy counts and image hashes](../misc/webgpu_scripts/checkpoints/forward-plus-dirty-light-rows/results.json) · [Build records, raw captures and benchmark harness](../misc/webgpu_scripts/checkpoints/forward-plus-dirty-light-rows/workstation.zip)
