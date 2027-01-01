# Optional single-lightmap preparation

Use only for a sealed Godot Forward Mobile application with **at most one compact LightmapGI per view** whenever a selected descriptor can be drawn. A lightmap can contain many slices. Do not use on overlapping streamed interiors, arbitrary scene loads, dynamic lightmaps, mods or uncontrolled content. A descriptor can be reused in another scene or eye, so a one-camera observation alone cannot prove the invariant.

Verify each authored scene by instantiating its exported PackedScene and counting LightmapGI nodes, then inspect transitions for overlap and prove no programmatic lightmaps are introduced. Pin the checked core, zone digests and host assumptions in the export recipe. Any host change that affects active maps requires renewed qualification.

## Export steps

Use Python 3.10+ after normal JS assembly on a non-Closure launcher. Project pins, group names and entry numbers belong to the host. Example parameters are supplied by its verified build.

```python
import single_lightmap as sl

launcher = sl.install_xr(launcher, xr_pack_bytes, verified_groups, project_proof_sha256)
# Optional independent screen optimization, only for measured fallback rows
launcher = sl.install_group(launcher, flat_group_bytes, verified_rows, project_proof_sha256)
```

The host supplies a synchronous window.godotSingleLightmapProof() returning that same 64-character lowercase SHA-256 token only when the qualified static project is active. Return null otherwise. Guard any window registration in the launcher with typeof window !== 'undefined' for workers. The proof token binds the host qualification record, it does not replace digest verification. The launcher still verifies the original group or XR pack. Recalculate launcher size and hash and any parent metadata before publishing. Preserve all original packs and descriptors. For rollback omit the helper.

The optimizer checks for ten matching WGSL selectors over texture bindings 704–719 in group 1. It accepts the compact low 16-bit instance lightmap index or its zero specialization. Every switch arm must be identical except for the source texture. The trusted zero index permits substituting only the matching case. Slice, filtering, UV, eye and color operations stay intact. The full original source remains the descriptor key. XR preparation retains the existing trimmed pipeline rejection retry. A screen group uses normal on-demand compilation for misses. A missing or throwing proof callback, absent XR digest or different signed group leaves normal preparation in place. Runtime fallback cannot address an incorrect or outdated proof, so the host must enforce the one-map invariant for the entire session.

For small groups, specialize_group(group, rows) can instead return a deep copy with new trimmed fragment sources and original full descriptors. It requires the same sealed-content proof at export, and offers no runtime proof callback. Regenerate the group hash, URL, byte length and all parent pins. Avoid mixing it with install_group on the same rows. Prefer the offset installer to limit transfer size.

## Qualification

Run python -B test_single_lightmap.py. Use the actual signed inputs for browser and Node tests. Confirm stats.xrSingleLightmap, failed and trim_failed, both eyes, full returns, re-entry, flat fallback and a stale manifest. Compare identical camera and simulation times. A synthetic binding does not certify headset timing or compositor behavior.
