# One read for packed ARM textures

The offline `shareArmReads` helper in `arm_pack.mjs` specializes a reviewed Godot StandardMaterial3D alpha-scissor fragment family. It replaces three reads of a shared ambient occlusion, roughness and metallic texture with one. The albedo and normal-map reads, channel vectors, bias, derivatives, original alpha test and all lighting expressions stay in place.

Apply only after checking **every** application material using this shader family, including scenes entered later. The three bindings must resolve to exactly the same GPUTextureView throughout the material's lifetime. Sharing an image file is insufficient if swizzles or mip ranges differ. Leave the feature off if user-generated material overrides, live asset replacement or unsurveyed scenes could violate this assumption.

```js
import {shareArmReads} from './arm_pack.mjs';
const text = shareArmReads(originalPipelinePack, {
    enabled: true,
    immersive: false,
    immutable: true,
    allViewsIdentical: true,
});
```

The first two lines remain identical, including Godot's lookup keys. Only matching third-line specialized modules change. Unknown templates or shared incompatible consumers stay untouched. Keep the XR pack unchanged. Recompute the output pack size and digest, every dependent group base digest, group filenames, gate-profile entries, order key and release manifests when exporting. Exercise the matched pack with `node test_arm_pack.mjs ORIGINAL_DIRECTORY OUTPUT_DIRECTORY` for the M667.1 test fixture.

The audited test fixture contained 184 meshes and 271 materials across 32 resources and four zones. Only three surfaces qualified. The WebGPU test on this specific content saw identical bound views on every observed candidate draw. A shader source reduction does not guarantee a faster frame. Compare representative route timings on target hardware before promotion.
