# M655, M657 and M662 geometry paths

## Runtime scope

* **ClusterVisibility** permits deferring CPU transform updates for purely decorative, static-parent instances with shadow casting disabled. The host owns the visible simulation clock. Advance fades every original tick and remember both logical and applied weights. A pending band must be tested for re-entry on every frame, including unassigned slots. For each instance, union the AABBs of its full transform, axial collapse and origin. Positive linear blend weights in [0,1] stay inside this union. Use a conservative world-space guard. Disable the optimization for XR, multiple views, shadow casters, reflection probes, moving parents, displaced or procedurally animated geometry, unverified transforms, and any camera updated after the visibility decision. This path reduces scene writes. It does not replace native per-instance culling.
* **godotStreamWalker** compiles a validated local ADD hierarchy to a pre-order buffer. The end of each subtree is known before visiting. Query current and predicted centres plus a larger retention sphere. Output preserves first-seen order within each set. The returned arrays are walker-owned and expire on the next call. Treat the tree as immutable, validate incoming assets and invalidate all job polls when the generation, residency, loaded asset set, retry state, or verified bytes change. A change of view updates priority separately. No change to network hashes, integrity validation, reach or residency policy is required.
* **Cluster compute** is opt-in for explicit WebGPU hosts. Prepare plain, opaque or alpha-tested indexed groups with immutable transforms, no per-instance colors, custom data, LOD, visibility ranges, dynamic shading, parent motion, material overrides or shadow passes. Require no shader use of instance ordinal. Caller certifies static independence and conservative world-space AABBs. Supply no views if there is uncertainty, so every instance is submitted. The uniform supports one camera or two eyes with outward normalized planes in Godot order [nx,ny,nz,d], signed distance dot(n,p) minus d. Always include both eyes for stereo. Disable the optimization if the full late-pose envelope is unknown. Never reuse a color visibility result for shadow maps or probes.

## WebGPU example

```js
import {create} from './cluster_cull.mjs';
// groups[i] contains rows of [cx,cy,cz,hx,hy,hz] and a flat array of
// 12 floats per transform in Godot MultiMesh order. commands is an array of
// [indexCount,firstIndex,baseVertex]. Bind the matching mesh and index buffer.
const visible = await create(device, kernelSource, groups);
const encoder = device.createCommandEncoder();
visible.encode(encoder, conservativeEyes);
const pass = encoder.beginRenderPass(passOptions);
for (let i=0; i<groups.length; ++i) {
    const offset = visible.offsets[i];
    pass.setVertexBuffer(instanceSlot,visible.output,offset.rowByteOffset);
    for (let j=0; j<offset.surfaces; ++j) {
        bindMeshAndMaterial(pass,i,j);
        visible.drawIndexed(pass,i,j);
    }
}
pass.end();
device.queue.submit([encoder.finish()]);
```

Each group uses one 64-lane workgroup for up to 2,048 transforms. The coarse bounds classify fully interior and exterior groups. Edge groups use stable compaction, retaining every 48-byte transform in order. No CPU readback or first-instance feature is needed during use. Call destroy on scene teardown and recreate on device replacement. Submit the previous encoder before encoding a new view, or use distinct helper instances. On unsupported layouts, limits, validation failures or changing transforms, use the existing renderer. Rebuild and validate the source data before changing back to the optimized path.

## Evidence boundaries

The CPU replay used camera positions and 485 stream events from the full S25 route with 1,026 callbacks. Both the original and modified scripts ran in a headless desktop Godot build. With the 1600 × 740 projection, scene writes fell from 468,369 to 227,477. There were no missed visible instances in 1,701,086 additional checks. The 1600 × 536 view and yaw reversals every seven ticks passed. The reversal case raised p95 host blend cost from 591 to 680 microseconds. The screen gate should remain conditional. The sources are reusable independently of any particular project.

The hierarchy matched all 5,790 point, predicted, malformed, duplicate and retention queries. The complete request fixture made 826 requests and 2,189 jobs with 64 injected errors and 326 stale deliveries across both paths. The test verified ordering and stream counters through detach and reattach. This establishes equivalent decisions, not faster physical presentation.

The WebGPU validation used 86 eligible groups from the actual forest, 7,334 static transforms, 83 test views, 608,722 per-instance checks and 1,332 indexed indirect smoke draws on NVIDIA Blackwell. Every retained transform matched the CPU oracle bit-for-bit. The forward subset went from an estimated 464,111 to 342,665 triangles per view. This is a geometry count for selected batches only. The smoke render used a minimal validation pipeline, not production foliage shading. No GPU time claim or physical headset result follows from it. This optional WebGPU host module still needs binding to a production renderer and validation of real draw costs before enabling it.
