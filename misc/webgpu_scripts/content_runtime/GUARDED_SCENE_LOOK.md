# Reflection strip and guarded scene lighting

These helpers are independent. Neither registers an autoload nor changes project defaults. Copy the scripts you use into a Godot project. Run the tests in a debug project with all three scripts in the same folder.

```sh
godot --headless --rendering-method mobile --script res://test_guarded_scene_look.gd
```

The same checks exercise Forward+ with `forward_plus` and rejection of unsupported light controls with `gl_compatibility`. Headless runs exercise the math and resources. They do not draw frames.

## Four-face reflection atlas

Use `reflection_strip.gd` at authoring time on an uncompressed horizontal RGB8 strip of four square, power-of-two faces with sRGB colors and no mip chain. Each face must have the same vertical orientation. Confirm which face touches its right edge from the sampling shader. Use +1 for ascending face indices or -1 for descending, wrapping modulo four. For example, a strip ordered −Z, +X, +Z, −X with increasing u pointing toward +X on the first face uses +1. Pass the shader's face-local UV clamp.

```gdscript
const Strip = preload("res://reflection_strip.gd")
var baked := Strip.prepare(original, 1, 0.006, true)
if baked != null:
    baked.generate_mipmaps()
    var reflection := ImageTexture.create_from_image(baked)
```

The last parameter opts in. A disabled or incompatible call returns null and leaves the original intact. Check the result before replacing any asset. The routine averages paired colors in linear light, pads the clamp footprint, then tapers toward the interior. At 512 pixels and inset 0.006 the outer four columns on each side meet and another four transition. Bake once and store losslessly. If a platform decodes the original JPEG separately, an edge-only patch can be applied by blitting narrow RGB8 rectangles before generating the usual mips. Pin the patch to the exact original asset, face convention and shader inset.

Validate bilinear samples at all joins and the largest steps in the surrounding columns. Check the entire mip chain and the animated camera separately. This correction operates at base level. It cannot fix discontinuous atlas derivatives, an incorrect capture origin, parallax, or reflection of moving actors.

## Experimental lighting controls

`guarded_scene_look.gd` works on an in-tree WorldEnvironment with a non-XR viewport on Mobile or Forward+. Use one controller per scene. Programs that can enter XR must call `restore()` before any switch. The viewport check occurs at attach time. Reserve exclusive control of the temporary environment copy until restore. Changes inside that copy will be discarded. Restore also releases tags and returns the original lamp energy and fade if they are still controller-owned. The caller must keep the controller alive.

```gdscript
const Look = preload("res://guarded_scene_look.gd")
var look := Look.new()
var ev := Look.meter(key_linear, desired_key, high_linear, highlight_limit, 0.25)
var changed := look.attach(world_environment, {"enabled": user_opt_in, "ev": ev})
# Before XR or release
look.restore()
```

Measure positive linear luminances in one common space. The helper computes a fixed exposure offset in stops and clamps it to the selected bound, at most half a stop. A cap requiring more attenuation than the bound may still be exceeded. Recheck output highlights after tonemapping. Do not feed it 8-bit display codes. It provides no readback, autoexposure, or continuous adaptation.

The optional `fill_ratio` from 1.0 through 1.25 increases the energy of an existing positive unshadowed OmniLight3D. Supply that lamp as argument three and the exact single-bit `actor_mask` used only by the intended dynamic meshes. The caller must verify layer membership. An actor-only fill is a local artistic adjustment, separate from bounced light or irradiance probes.

The optional `fade_start` uses argument four, a shadow-casting orthographic DirectionalLight3D. `Look.fade_start` limits the derivative of the smoothstep envelope for a stated upper bound on camera-relative depth change. It can move the start closer and reduce fully shadowed range. Reject this change whenever the protected near band or art direction requires the previous start. It leaves the shadow map, cutoff distance, geometry, alpha and caster visibility unchanged. It cannot stabilize light projection or guarantee bounded luminance when surface visibility changes.

None of the lighting options should ship before representative paired capture, motion, highlight and frame-time checks on each target.
