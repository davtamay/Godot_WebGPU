# WebGPU render quality checks

These CPU tools use Python 3.10+, NumPy and Pillow. They read existing captures and native mesh buffers. They do not start Godot or a GPU session. Run from this directory.

```sh
python -B test_render_quality.py
python -B capture_sequence.py shots.json reference candidate --report images.json
python -B lod_borders.py inventory.json meshes.bin --report borders.json
```

Exit 0 means all selected checks passed. Exit 1 identifies reviewable changes or rejected levels. Exit 2 signals invalid evidence. Without `--report` each command writes JSON to standard output. Treat the exit code as authoritative.

## Moving subjects, exposure and stereo

Use synchronized camera and animation ticks, identical settings and scale, and a fixed random seed. Record two baseline runs first to quantify normal variation. Exclude dynamic telemetry during capture. Compare opaque SDR RGB or RGBA images at native resolution. The [static screenshot check](../compare-pictures.py) masks moving regions. This tool retains them and compares the change between matching frames.

A minimal `shots.json` follows. Frame order is chronological. Each frame uses a unique label and a path relative to each capture root. Add `reference_sha256` to a frame to pin the original bytes.

```json
{
  "version": 1,
  "layout": "mono",
  "size": [1600, 900],
  "window": 12,
  "limits": {"local_temporal": 10, "clipping_change": 0.005},
  "frames": [
    {"id": "turn-1", "reference": "001.png", "candidate": "001.png", "max_channel": 0},
    {"id": "turn-2", "reference": "002.png", "candidate": "002.png"},
    {"id": "room", "reference": "003.png", "candidate": "003.png", "cut": true,
     "probes": {"mono": {"face": {"rect": [740, 230, 764, 253], "max_delta": 8}}}}
  ]
}
```

- Set `cut` at scene changes to reset temporal comparison. A single frame exercises spatial checks only. To check changing shadows, sample every tick across the transition and include the frames on either side. Move face or branch probe rectangles with the subject on each frame.
- For `side_by_side`, specify the **combined** frame size and use `left` and `right` probe keys. Optional top-level `crop` and probe rectangles are integer, eye-local `[left, top, right, bottom]` coordinates, right and bottom exclusive. The same crop applies to both eyes. Keep the entire subject inside it. Duplicate reference eyes invalidate the test. Duplicate candidate eyes fail it.
- The sign of the candidate-minus-reference luma error is preserved before comparing consecutive frames or opposite eyes. This cancels expected motion and stereo differences when the recordings align. Reports include the top-left coordinate of the worst sliding window for each check. A single-pixel cap can be set on any frame with `max_channel` from 0 to 255.
- [Default limits](capture_sequence.py) are starting points in 8-bit code levels. The clipping metric is the larger of the absolute changes in near-black and near-white pixel fractions, with every channel at most 3 or at least 252. Rec. 709 coefficients are applied to display code values. These measurements cannot prove internal FP16 accuracy, HDR quality, depth correctness or GPU bandwidth savings.
- A temporal change shared by both recordings cancels. Use a fully resident or otherwise trusted baseline to catch streaming pops. Comparing separated poses only checks those poses. The script cannot establish actual camera alignment or detect an event between two captures.

## Native LOD borders

Use a surface inventory and a packed little-endian byte buffer. Each level must reuse the original surface's vertex array and material slot. This matches Godot ArrayMesh index-only LODs. A four-vertex square might have this inventory.

```json
{
  "surfaces": [
    {"scene": "hall", "name": "wall", "surface": 0, "material": "stone",
     "points": [0, 48], "indices": [48, 24], "lods": [[2.0, [72, 12], 2]]}
  ]
}
```

Every byte span is `[offset, byte_count]`. Positions use float32 XYZ, full triangles use signed 32-bit indices. Each LOD row contains a strictly increasing nonnegative distance hint, a triangle index span and an unsigned index width of 2 or 4 bytes. The hint sets ordering only. Give each mesh a unique name within its scene. Include all its surfaces to classify shared borders correctly. Optional `material`, `alpha` and `deformed` fields are reported as context.

The check counts undirected edge incidence per surface, then compares **directed vertex-index pairs** along the original and candidate borders. An edge with a coincident partner in another surface is classified as a surface boundary. A coincident partner in the same surface marks a possible attribute split. Remaining edges are open. Exact float positions are used only for classification. No vertices are welded. An edge may separate two material slots with the same material class.

The policy conservatively rejects any lost or added border edge, repeated edge direction, non-manifold edge or zero-area triangle. The report lists every level, including examples of missing index pairs. It can reject acceptable changes such as simplifying an isolated outer silhouette. It cannot certify global winding, closed components, UV values, normal maps, material identity, deformation, projected error or visibility. Rebuilt vertex arrays need a separate correspondence map.

For offline meshlet or cluster experiments, protect these borders before simplification, then test each candidate against its original native surface. Keep native geometry where correspondence is unverified. Follow with projected error and residency checks, aligned images from both eyes, and target-device timing. The approach follows the border protection and attribute-aware simplification questions in [three-virtual-geometry](https://github.com/elad12390/three-virtual-geometry) and [meshoptimizer](https://github.com/zeux/meshoptimizer). No third-party code or runtime dependency was added.
