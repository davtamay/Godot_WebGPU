# Foliage cards with bounded geometric error

This offline step operates on static triangle components. Each level uses only indices into the original vertex buffers. For a mesh with separate fronds this preserves each connected component, unlike removing whole cards. It does not guarantee identical alpha coverage or lighting.

Use NumPy arrays for positions (N × 3), UVs (N × 2) and consistently wound indexed triangles (F × 3). The input must use up to 65,535 vertices, cover every vertex and have no degenerate faces. Use double precision during simplification. Verify the geometry after native import. Do not use the reducer with skinning, displacement or a second UV chart without extending its error checks.

```python
from foliage_cards import Reduce
model = Reduce(positions, uv, triangles)
near = model.run(0.003, 0.0015)
far = model.run(0.008, 0.004)
```

The first tolerance uses model-space units. The second uses normalized UV. Use increasing tolerances on one reducer. Save each result as an unsigned 16-bit little-endian index buffer. A repeated run can produce the same triangle count. Skip levels that offer no savings. Keep original indices as the closest level.

For an initial screen-space budget, scale the model-space error by the largest singular value across instance transforms, then divide by the target displacement in pixels. Use that distance parameter for the native Godot mesh level selector. It uses the closest point of each batch and the projection multiplier. Leave a margin for oblique views, mip selection, texture alpha, stereo projection, and specular highlights. Keep unchanged resources available to disable the optimization.

Check connected components and orientation in every UV chart, source locks, the exact imported index buffers, and visibility against each applicable static occlusion proof. Replay both translations and turns. Check images at switching thresholds on target devices. Matching counts can detect missing draws but do not establish pixel equality.
