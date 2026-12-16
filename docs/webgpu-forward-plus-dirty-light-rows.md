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

The moving-light result measures mean viewport GPU time when browser timestamps are available. The gameplay result measures actual main-loop intervals through the forest, laboratory and extraction, including phase p95/p99 and the rate of intervals over 33, 50 and 100 ms. The collector compares both run orders and excludes warmup. This engine checkpoint precedes the phone measurement. Its status is **awaiting an S25 run**. The [workstation checkpoint](C:/Users/davta/work/perlight-20261214/cross-engine/dirty-rows/CHECKPOINT.md) identifies the phone result location and how to resume.

## Resuming the phone comparison

The S25 reached the workstation through the earlier private test port, 48005. Its first download ended about three minutes after the initial request. That session had zero timed legs. The original test page counted time from navigation even while files were transferring.

The landing page now preloads data before the first timed leg. It retains completed 128 KiB pieces in browser storage, verifies each piece by SHA-256, reuses byte-identical pack entries and checks all five files against the original release manifest. The preloader uses 40,871,242 compressed payload bytes across 315 pieces. Downloading the four original engine and pack pairs separately required 91,054,957 compressed payload bytes. These figures exclude HTML, JavaScript, the transfer manifest, network overhead and retries. This change is in the test harness. The engine, game content, shaders and measurement settings are identical to those used for the original comparison.

On the workstation, a forced request failure and a page reload interrupted the download. Chrome resumed from stored pieces and passed the checks for every reconstructed asset. The [workstation instructions](C:/Users/davta/work/perlight-20261214/cross-engine/dirty-rows/CHECKPOINT.md) include the current link and the S25 result location.

[Measured copy counts and image hashes](../misc/webgpu_scripts/checkpoints/forward-plus-dirty-light-rows/results.json) · [Build records, raw captures and benchmark harness](../misc/webgpu_scripts/checkpoints/forward-plus-dirty-light-rows/workstation.zip)
