# Checked WebGPU projection views

This opt-in post-link adapter targets Godot's threaded, non-Closure WebGPU launcher. It follows the [WebXR WebGPU binding draft, view descriptors and viewport](https://immersive-web.github.io/webxr-webgpu-binding/#dom-xrgpusubimage-getviewdescriptor). It runs in one export. Nothing changes in an unmodified launcher. Existing WebGL and flat renderers keep their original rendering logic.

From the engine root, after JS assembly and before digest publication, use the helper on the launcher's UTF-8 string.

```python
import runpy
checked = runpy.run_path("misc/webgpu_scripts/content_runtime/xr_views/install.py")["install"]
new_index_js = checked(index_js)
```

The transformation checks that each required bridge call site exists once. A duplicate or incompatible launcher raises ValueError. Preserve the original export on failure. Recompute the launcher digest, size and dependent manifest before serving. To roll back, rebuild without the adapter.

## Paths and boundaries

* Inspect every XR view once in the active frame. Prefer getViewDescriptor(), with legacy imageIndex support. Verify subresource bounds, rectangle bounds, format and attachment compatibility. Pose order controls rendering. Full views on a single texture array stay direct, including permutations through engine-owned 2D slice creation. Never reorder the pose matrices.
* For separate, offset, side-by-side or unequal color views, allocate one reusable single-sample color array. Composite each completed eye into exactly its requested viewport and scissor with one additional draw. A full-slice overwrite clears its own attachment. Partial rectangles preserve the rest of the layer. The shader forwards all four components and applies no additional tone mapping. Filtering happens in the texture's selected format. Godot's final color transform remains required.
* The current native bridge caches a render extent per session. The first usable frame chooses the maximum view width and height. A later change to this layout maps the old internal size into the new output rectangle. A growing target may therefore be upscaled until restart. This fallback can add a pipeline compilation, an extra submission and a full shared staging allocation. It is a correctness option, with no guaranteed frame-time reduction.
* The renderer supports paired depth and motion only with compatible full, in-order, shared views. Reject invalid, overlapping, unsupported depth, motion or ambiguous views. A skipped target generates one diagnostic per owner. Unsupported layouts are not automatically converted to another session type. Retain the normal native recovery policy.
* Release compositor import references after the callback. Layer and session changes invalidate stale ownership. Reimporting a rotating or stable texture can cost more CPU than a browser-specific persistent swap-chain cache. Device loss invalidates the stage and suppresses reuse. No device replacement is attempted here.

## Optional accounting

Assign `window.godotXRProjectionObserver = record => { /* collect aggregate counters */ }` before boot. Store bounded aggregates. Callbacks run synchronously and include no pose or texture handles. A throwing observer is disabled. Check `record.event` and `record.error` before interpreting counters.

Each projection record includes per-view rectangle and slice, the native render extent, native encoded render pass count, additional copy draw count, observed color resolves, largest observed resolved sample count, color-load and resolved pixel footprints, staging texture bytes and completed eye attachment writes. The counters track attachments encoded by the instrumented WebGPU bridge. Cached views created before instrumentation can lack size metadata. Cleared pixel counts refer only to full overwrites in the added fallback. They describe logical operations and do not measure physical traffic, GPU duration, process memory, power or presentation. The callback deadline comes from session.frameRate and is null for unknown rates. Use the adjacent xr-frame-meter.js for callback intervals and estimates, keeping compositor statistics separate.

Run from the engine root.

```powershell
node --test misc/webgpu_scripts/content_runtime/xr_views/test_projection.mjs misc/webgpu_scripts/xr-frame-meter.test.mjs misc/webgpu_scripts/test-xr-foveation.mjs
```
