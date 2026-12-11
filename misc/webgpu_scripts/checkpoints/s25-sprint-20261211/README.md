# S25 investigation snapshot, 2026-12-11

Read [`docs/webgpu-s25-claude-handoff.md`](../../../../docs/webgpu-s25-claude-handoff.md)
first. `evidence-summary.json` records the latest findings and validation;
`artifact-index.json` locates and hashes the full local evidence. Raw traces,
browser logs, binaries, screenshots and SSH authentication files are not copied.

`source/` is a frozen copy of the local capture and analysis scripts. Relative
structure is preserved, but absolute Windows paths, immutable export URLs and
historical device serials remain as originally executed. Consult the live
`C:/Users/davta/work/s25-sprint-20261211` directory to continue. Do not execute
historical orchestration/checkpoint scripts blindly or overwrite old outputs.
`source-index.json` maps each copied file to its original path and byte hash.

The raw pass capture remains failed due to a late trusted touch. A separately
validated 16-sample pre-touch subset supports the laboratory pass-cost finding.
Neither this snapshot nor restored cache hits establish a laboratory stutter fix.
