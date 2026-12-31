# Verify render-group readiness counts

A host that compares a group's completed pipeline count to a launch setting must keep that setting synchronized with the actual group rows. A stale count can block prepared transitions or permit a mistaken count match. Derive it after every change to the recorded groups, before signing the export or publishing its manifest.

Run this in the tools directory against a completed web export. Repeat `--bind` for each group with its own count property.

```
python -B sync_render_group_counts.py EXPORT --bind 1=interiorReadyCount
python -B sync_render_group_counts.py EXPORT --bind 1=interiorReadyCount --output updated-config.js
python -B test_sync_render_group_counts.py
```

The first command checks the current setting and exits nonzero if stale. The second writes a new file and refuses overwrites. For direct use within an exporter call `bind(config_text, export_directory, {"1": "interiorReadyCount"})` and use its returned config string and before/after counts.

The tool expects config.js with one-line window assignments, an index.pipelines.pack, and version 1 group files named by their SHA-256 digests. It checks the launch binding, group digest and size, header, group ID, row table and layout, module and trim references. Count the verified rows, including any newly recorded fallback descriptors. Keep the host's ordinary checks for resource availability, device ownership, pending work, preparation failures and the final GPU fence. The operating assumption is a counter dedicated to the specified group. A cumulative counter covering other groups also needs a generation-specific or group-specific readiness check.
