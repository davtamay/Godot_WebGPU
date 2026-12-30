# Optional release pack compaction and scene cut

Use the tools at export time on verified copies. They do not change ordinary exports.

## Eliminate discarded work

Use `shader_inputs.gd` only for a mesh whose listed StandardMaterial3D texture slots are discarded by replacement shaders before **every** render, including XR, shadow and return passes. Confirm this separately in the host. `strip(mesh, removed)` expects a dictionary of surface numbers mapped to arrays of unused BaseMaterial3D texture slots. It returns a new ArrayMesh or null. Save a separate native resource and recheck it with `matches(original, candidate, removed)`. Preserve any runtime dependency that cannot be proven unused. This tool does not infer shader semantics or scan dynamically built paths.

`compact_pack.compact_pack(source, omit=..., replace=..., aliases=..., late=...)` takes bytes from an ordinary unencrypted directory-first v4 PCK, an explicit set of omitted entries, a dictionary of replacement bytes and optional late paths. It returns compacted bytes and the new scene boundary. Dictionary entries in `aliases` may refer to earlier raw GST2 v1 records with identical bytes apart from the editor-only DETECT_3D bit. Use aliases for release builds only. Do not use them with consumers that hash the original file header. Shared physical bytes are always available by the original deadline.

Keep the exported UID cache, import remaps, startup hints, directory table, pipeline dependencies and any external hashes in sync. Use `prune_uid_cache` for entries whose logical source is intentionally removed. Recheck all binds and return paths with actual game content. Use new output directories and sign or repin the final export.

## Publish the first scene before a short pack tail

For a verified pack with a scene boundary inside the second-to-last 8 MiB part and at most 8 MiB of later data, call `scene_tail.scene_tail(pack_path, mainPackScene, mainPackParts)`. The function checks the original file against every SHA-256 pin, writes two newly pinned siblings and returns a JSON-serializable plan.

Set `window.__godotSceneTail` to this trusted plan from the same export before starting the engine. Ship both new chunks using the same access policy and cache rules as their originals. The optional loader waits for publication of the first scene before issuing the later request. All bytes before each publication have an independent hash check. On a bad part, the ordinary full-file recovery path checks the new boundaries as well. The application still verifies and waits for all resources it needs. When the plan is absent or stale the loader uses the original chunks. Preserve those files and the whole PCK.

This does not reduce the total transferred bytes of a complete visit. It changes the point at which the engine may begin scene work. Extra deployment storage is the size of the original last two parts. No changes to the main pack's ordinary hash list, native ABI, network permissions, shader cache or scene readiness tests are needed.

## Regression checks

```sh
python -B misc/webgpu_scripts/content_runtime/test_compact_pack.py
node misc/webgpu_scripts/test-pack-parts.mjs
node misc/webgpu_scripts/test-preloader-stream.mjs
node misc/webgpu_scripts/test-scene-tail.mjs
```
