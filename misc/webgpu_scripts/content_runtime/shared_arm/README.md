# Shared ARM sampling for static StandardMaterial3D assets

For materials where ambient occlusion, roughness and metallic channels share one texture, this helper samples that texture once per fragment. Albedo and normal still get their own reads. It keeps the same UVs, mip bias, original channel arithmetic, normal scaling, lighting expressions and alpha cutout. It does not move discard ahead of derivative-dependent samples. This is a reduction from five material reads to three. The total cost of a frame depends on other work, too.

## Install

Copy `shared_arm.gd`, `shared_arm_opaque.gdshader` and `shared_arm_cutout.gdshader` to the project root. The helper loads these two exact paths under `res://`. Include them in exports that use explicit file lists. Use the matching editor and template to bake WebGPU shader variants. Record new startup and room pipelines on the converted world. Keep the original resources available when disabling the conversion.

Call once after authoring or tinting the material and before the first draw. For independent instances, set an override on the mesh instance.

```gdscript
const SharedArm = preload("res://shared_arm.gd")

func prepare_static_surface(node: MeshInstance3D, surface: int) -> void:
    var original := node.get_active_material(surface)
    var snapshot := SharedArm.convert(original)
    if snapshot != original:
        node.set_surface_override_material(surface, snapshot)
```

This assumes no whole-node material override. For a shared mesh asset use `mesh.surface_set_material(surface, snapshot)` only if all its instances should use that snapshot. Leave animated materials and materials that change properties, textures or overrides at runtime on their original implementation. The converted snapshot is independent of subsequent property edits. It retains references to the same texture objects.

## Eligibility

The supported subset uses standard opaque or alpha-scissor rendering, disabled culling, repeating linear mip filtering, UV1, normal mapping and ambient occlusion. All three ARM slots must refer to the very same texture object with channels R, G and B respectively. All material features outside the allowlist in `shared_arm.gd` must retain the stock defaults. A different map object, UV2 AO, triplanar mapping, chaining or an unsupported material returns the input unchanged. Loading or assignment should be performed once per immutable material, outside a frame loop.

This helper selects individual materials before shader baking and recording. The adjacent legacy `arm_pack.mjs` specializes previously recorded shader text at the family level. Use only one approach per asset.

## Verify

Copy `test_shared_arm.gd` and the three runtime files into a scratch project. Run the Godot editor with `--headless --path . --quit-after 2 --script res://test_shared_arm.gd` and require the PASS line with no script or assertion errors. The test covers parameter transfer and unsupported cases. Compare real frame captures, shadow silhouettes, pipeline reuse and timing on target hardware before adoption. Keep the original material for any unvalidated shader permutation.
