# Optional offline geometry experiments

Run in a separate staging directory with a matching headless editor, Python 3.10+, NumPy and zstandard. Use trusted local packs only. The editor instantiates scenes and executes their scripts. The tools neither install themselves nor change a running project. Test using `python -B test_geometry.py`.

## Distant static cutout leaves

Use a scratch Godot project with an empty project.godot, a copy of leaf_lod.gd, and absolute input/output paths. The surface must be a static indexed 16-bit triangular ArrayMesh with positions, normals and one regular UV map. Skip animated meshes, vertex-shader displacement, custom attributes that depend on interpolation, UVs that fold, side-dependent shading, mesh metadata, existing levels, skinned meshes and custom shadow geometry. Review materials and bounds before use. A typical invocation from this tools directory uses the following commands.

```
godot --headless --path SCRATCH --script res://leaf_lod.gd -- dump res://foliage.res 0 PATH/input.json PATH/core.pck
python -B leaf_lod.py PATH/input.json PATH/plan.json --threshold 0.056 --max-error-ratio .226 --normal-error .35 --min-savings .1
godot --headless --path SCRATCH --script res://leaf_lod.gd -- apply res://foliage.res 0 PATH/result.res PATH/plan.json PATH/core.pck
```

A plan must match the dumped source. Generation fails closed below the requested savings. Apply adds a single alternate index array and checks saved surface attributes, base indices, bounds and material properties by reloading the output. Only consume a file after successful exit. Repackage the asset with new pack hashes, delivery bindings and sizes. Keep the original available.

The reducer locks boundary edges, UV seams, coincident splits and invalid UV fans. It changes only interior triangulation within a single-turn UV disk. It checks the norm of the change in object-space position and raw interpolated normal at the removed vertex and the intersections of old and new spokes. These bound differences on the common piecewise affine UV subdivision. Subsequent edits conservatively accumulate prior limits over the affected faces. This controls displacement at corresponding texture coordinates. Filter derivatives, normalized shading, subpixel coverage and raster order can still differ. Compare matched rendered views including oblique angles, moving transitions and shadows.

Choose threshold E in model units. The native mobile renderer selects the level when

    E * max_scale * lod_bias <= nearest_box_distance * 2 * tan(horizontal_fov / 2) * pixel_threshold / rendered_width

For an ordinary perspective camera an off-axis differential can amplify center projection by up to 1 + tan(horizontal_fov/2)^2 + tan(vertical_fov/2)^2 over the visible field. Set the error ratio conservatively below the desired pixel budget divided by that factor and by pixel_threshold, assuming unit bias and no shear. Include padding for clipping and projection changes. Re-evaluate for every camera, resolution policy, view and threshold. Avoid automatic adoption in XR, asymmetric frusta or unbounded bias. An index count win can still fragment instancing into extra draws.

## Static MultiMesh

1. Decode transforms from a trusted, unencrypted directory-first Godot 4 pack with a v6 single-precision Zstandard PackedScene. The dummy headless renderer can return identity transforms. Preserve the binding to the specific scene and PCK used to generate the snapshot.
2. Mount the same pack and instantiate the matching logical scene via inspect_multimesh.gd in a separate project. Place transforms.json in its root. Verify skipped groups and bounds. Omit assets with gameplay changes, material displacement, instance-index effects, per-instance custom data, color, nonidentity parent transform, multiple consumers, overlapping aliases, differing layers or cull settings.
3. Estimate the upper geometry opportunity using perspective camera records with position, yaw and pitch in radians, vertical fov in degrees, aspect, near and far. Yaw zero looks down negative Z. The full-detail color-pass model excludes shadow passes, true LOD choice, occlusion and GPU sorting. The indirect estimate is an idealized per-instance AABB test, including no dispatch cost. The output contains the estimated compacted transform bytes and indexed command sizes. It is unsafe to reuse a single eye's camera visibility for shadows or other eyes.
4. Only after human review of immutable interchangeable groups use an explicit policy with scene_sha256, snapshot_sha256, static_independent_instances set to true, paths as a list of node paths, views as camera records augmented with width, threshold and optional scale, levels as ascending [edge length, total triangles] pairs starting at zero, and batch_cost expressed in equivalent triangles per visible group. The fit uses the same mesh, render flags and existing node count. It changes only serialized instance buffers, counts, bounds and required offsets. Groups can be reassigned and instance ordering changes. Preserve the original scene for rollback.
5. Rebuild the PCK with the new scene, regenerate all delivery metadata and repeat steps 1 and 2. Verify mesh names and IDs, exact multiset of transforms, per-group bounds, total placement count and unchanged remaining members. Test with held-out paths, camera turns, frame timings and matched views before release.

```
python -B multimesh_buffers.py PATH/core.pck MEMBER.scn SCRATCH/transforms.json
godot --headless --path SCRATCH --script res://inspect_multimesh.gd -- PATH/snap.json res://SCENE.glb PATH/core.pck
python -B visibility_replay.py PATH/snap.json PATH/cameras.json PATH/replay.json
python -B rebalance_batches.py PATH/SCENE.scn PATH/snap.json PATH/policy.json PATH/candidate.scn
```

The rebalance command expects the exact member bytes extracted from the same PCK. Recompression reuses untouched blocks. These prototypes have no effect unless deliberately included in an export.
