# Reuse of visibility across bounded camera motion

Build-time opt-in extension of the native anchored indirect provider. Install on a trusted export that already passes all direct-only exclusions in ANCHORED_INDIRECT.md. Keep every static source mesh alive. Request the feature in the entry URL with `?fieldcompact=1`, captured by prepending optin.js to an existing same-origin script before any URL normalization. No configuration means no compute pipeline, registration or per-frame calls into the JS provider. The opt-in requires WebGPU, an affirmative nonmobile client hint, zero touch points, fine pointer and hover. XR flags, XRCamera3D, an XR viewport, unknown capabilities or a late camera change keep or restore native direct rendering. An ordinary tab reload after normalization drops the diagnostic opt-in.

1. Use `install.install(index_js)` with the unmodified supported WebGPU host ABI. Keep anchored_indirect.js, anchored_indirect.wgsl and install_anchored_indirect.py in the parent content_runtime directory.
2. Include the parent anchored_indirect.gd as the ResidentField class. Include guard.gd in the static scene root. Provide resident_reviewed(leaf) for the reviewed immutable, identity, non-shadowing, non-displaced batches. No camera-, ordinal-, transparency- or time-dependent transform behavior is permitted. Native LOD meshes must stay direct, because the indirect ABI has a fixed count per surface.
3. Read the request once at scene setup. Only when requested call resident_update with the JS __godotFieldCompaction bridge after camera movement. Call resident_exit(sleeping) at detach. A provider is bound to one field and device. New unrelated fields do not inherit its output. Keep the original geometry available if allocation, validation or submission fails.
4. Test with `node test_sweep.cjs`. This checks malformed inputs and gates, bounded translation and rotation, no accumulated drift, stereo fallback and 180,240 box corners. Run the parent native indirect tests too when changing the host.

## Safety argument

Each source world AABB must conservatively enclose all resident positions. For an axis-aligned envelope with center c and half-size h, the largest possible absolute coordinate is bounded by abs(c)+h. We take the per-axis maximum over all registered groups and add one world unit. For plane n·x−d the absolute change over the envelope is at most

    abs(newD−oldD) + dot(abs(newN−oldN), reach)

Evaluate this for all six planes relative to the last GPU submission. A cached result is legal only if every bound is at most 0.32 m. The kernel excludes rows beyond 0.5 m plus numerical padding. Therefore each previously excluded row remains at least 0.18 m outside its rejecting plane before numerical error. The complete/empty group shortcut uses 0.8 m and separate numerical padding. A stationary view is the zero-drift case. A set of individually small steps cannot accumulate, since the reference changes only when new commands are submitted. An invalid envelope disables this optimization for all groups. The test is mono only. Stereo and XR use the original direct fallback in this integration.

## Limits

One compute pipeline and one extra copy of the immutable transform rows incur memory and synchronization overhead. Fewer indexed triangles are not evidence of faster frames. Device loss must follow the host's normal recovery path. Keep this capability diagnostic until matched warm launch, sustained frame time, image quality, movement, entry, return and power measurements support promotion.
