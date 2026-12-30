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

## Tracking actors and illumination

Add the following fields inside a frame. Move each rectangle with its subject on each frame. For a stable light reference, choose an adjacent diffuse patch under the same illumination, clear of the character and moving shadows.

```json
{
  "probes": {
    "mono": {
      "face": {
        "rect": [456, 132, 476, 149], "max_delta": 9,
        "anchor": "wall", "max_contrast_delta": 8, "max_step": 6,
        "min_luma": 35, "dark_below": 12, "max_dark_fraction": 0.15
      },
      "wall": {"rect": [620, 132, 656, 168], "max_delta": 5}
    }
  }
}
```

- `max_delta` bounds the absolute change of mean luma against the reference. Optional `min_luma` and paired `dark_below` / `max_dark_fraction` catch silhouettes even if the reference is also dark. Set them per subject and lighting condition.
- `max_contrast_delta` bounds the change in the subject-minus-anchor luma difference between recordings. This helps separate changes to overall exposure from changes to character lighting.
- `max_step` follows that signed error across consecutive samples, using the subject alone if no anchor was specified. A missing tracked probe, changed anchor or changed step limit requires a new shot with `"cut": true`. Cuts also reset the whole-frame motion comparison. Align camera, actor, HUD and post-effects before interpreting any difference.

## Optional perceptual comparison

Install [flip-evaluator](https://pypi.org/project/flip-evaluator/) in an isolated Python environment with NumPy and Pillow. The adapter uses [NVIDIA FLIP](https://github.com/NVlabs/flip) in LDR mode, independently for each cropped sRGB eye. Tested with version 1.7 on Windows x64. No package is downloaded by the tool.

```sh
python -m pip install numpy pillow flip-evaluator==1.7
python -B capture_sequence.py shots.json reference candidate --report comparison.json --flip-maps errors
```

Add `"flip": {"ppd": 67, "max_mean": 0.002, "max_local": 0.05}` at the manifest root. Pixels per degree depend on resolution and viewing geometry. The values here illustrate the syntax. Calibrate against repeated controls for each capture route. Omit either limit to measure without rejecting on that metric. Omitting `flip` entirely skips the dependency.

The report includes mean, p99, peak and worst sliding-window mean plus its eye-relative location. Optional `--flip-maps` writes lossless float32 NumPy arrays with one scalar per cropped pixel into a separate directory. Use a new directory for each run. Existing maps are never replaced. FLIP measures still frames. Use the separate motion and probe checks for temporal changes.

## Foliage alpha coverage

Audit the actual stored mip levels. From a trusted Godot editor tool with access to the active `Texture2D`, save the chain to a fresh path. Check the shader and material overrides for the actual cutoff and sampler. Example for an RGBA8 source using clamped linear mip filtering follows.

```gdscript
func save_mips(texture: Texture2D, output_path: String) -> void:
    var image := texture.get_image()
    assert(image and image.has_mipmaps() and image.get_format() == Image.FORMAT_RGBA8)
    assert(not FileAccess.file_exists(output_path))
    var output := FileAccess.open(output_path, FileAccess.WRITE)
    assert(output)
    output.store_buffer(image.get_data())
    output.close()
    print(image.get_size())
```

```sh
python -B foliage_mips.py needles.rgba --size 512 256 --cutoff 0.32 --report coverage.json
```

Supply headerless RGBA8 with every level through 1×1. The script validates the byte count and hashes the input. It compares texel-center coverage to a bilinear model sampled at least twice per axis per texel on a grid at least 32×32, plus half-LOD trilinear transitions. The audit defaults to `--address clamp`. Specify `--address repeat` for a tiled source. A sample survives when its alpha is at least the cutoff. `--band` measures cutoff sensitivity in byte levels on each side.

`--max-drift` compares coverage with the base level. `--max-step` compares adjacent levels and their halfway samples. `--max-sensitive` limits the fraction whose classification changes across the band. All three default to 0.05, or five percentage points. Solid and empty levels are also flagged. Levels below `--min-texels` (default 32) are still reported. Set it to 1 to gate the full tail including 1×1, where a deterministic binary cutoff can only yield zero or full coverage.

For each non-base level, `closest_byte_cutoff` is the integer threshold from 1 to 255 that best approximates the base coverage under bilinear sampling. Ties favor the current cutoff. This diagnostic does not change measured results. Consider testing a coverage-preserving mip authoring adjustment when `coverage_at_closest` is good. Avoid changing the global cutoff based on one level.

This is a texture-space diagnostic for direct alpha scissoring. It cannot reproduce perspective, per-card UV density, anisotropy, mirrored wrapping, alpha-to-coverage, shader modulation or the actual LOD selected in motion. Confirm a suspected transition in matched moving captures before adjusting authored mips or a distant LOD.

## Optional offline alpha authoring

Use `author_foliage_mips.py` on a separate authored RGBA8 chain when the audit shows filtered coverage loss. Provide the **actual** direct alpha cutoff and sampler address mode. Only linear mip filtering with clamp or repeat on both axes is supported. Use straight-alpha textures whose RGB and other channels are independent of the stored alpha. Do not apply this to premultiplied colors, atlas islands requiring separate treatment, packed masks or alpha-to-coverage.

```sh
python -B test_author_foliage_mips.py
python -B author_foliage_mips.py source.rgba --size 512 256 --cutoff 0.32 --address clamp --levels 6 7 --output trial.rgba --report trial.json
python -B foliage_mips.py trial.rgba --size 512 256 --cutoff 0.32 --address clamp --min-texels 1
```

The author requires new output and report paths. It searches a uniform per-level alpha gain from 0.5 through 1.5 in 1/256 steps by binary search, comparing filtered coverage to the unchanged base. When several gains give the same improvement, it checks the middle and ends of the range for sensitivity within two alpha code levels. RGB, fully opaque and transparent texels, original per-texel scissor decisions and every unselected mip remain byte-identical in their respective channels or masks. No shader, address state or cutoff changes are made. A changed alpha can still change filtered fragments near an edge.

Only explicitly selected non-base levels with at least eight texels and both dimensions at least two are eligible. The report includes both audits and a denser check of adjacent transitions at eighth-LOD intervals. Exit 0 writes a separate candidate when the audit through eight texels and eligible transition checks pass. Exit 1 writes just a rejection report for failed gates or no improvement. Exit 2 means invalid input or I/O failure.

Always inspect the untouched tail and its incoming transition. The last full-chain audit in the example deliberately includes collapsed levels and can reject an otherwise usable candidate. A partly covered cutout cannot maintain coverage at 1×1 by scalar rescaling. If the distant LOD remains visible into that transition, test an aggregate crown or earlier handoff before promotion. Validate motion and cast shadows in actual captures.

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
