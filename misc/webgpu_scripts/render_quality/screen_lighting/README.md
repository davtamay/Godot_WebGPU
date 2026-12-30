# Screen lighting and certified static shadows

These opt-in components have separate input contracts. No project gains a new render pass by default. An unsupported renderer keeps its original output.

## Godot Forward+ compositor

Copy `addon/ScreenLighting.gd` to a Godot 4.9 application. Use one effect per mono camera. A camera must have a nonzero scene revision before activation. For a camera without another compositor the integration is as follows.

```gdscript
var lighting = preload("res://addon/ScreenLighting.gd").new()

func install(cam: Camera3D):
    lighting.scene_revision = 1
    if not lighting.activate():
        print(lighting.status)
        return
    var stack := Compositor.new()
    stack.compositor_effects = [lighting]
    cam.compositor = stack

func reset_after_cut():
    lighting.scene_revision += 1

func _exit_tree():
    lighting.release()
```

Append to an existing camera compositor when one is present. Do not share it between cameras or mutate it concurrently with a threaded render. Use `release()` during teardown. Increment the revision on teleport, scene or material replacement, abrupt lighting changes or discontinuous animation. The effect also rejects stale frames, projection or target changes, large pose jumps and disoccluded pixels. Leave it disabled for reactive content without a reliable revision or velocity.

The native effect requests resolved color and depth, view normals with packed roughness, and motion vectors at PRE_TRANSPARENT. It reads the corrected reverse-Z camera projection directly, reconstructs view positions in meters and checks measured velocity against the prior camera. A neighborhood clamp and depth/normal comparison bound reprojected history. The shader uses eight ambient visibility probes, forward-facing reflection rays with a 24-step limit and six interval refinements, surface orientation and roughness gates, screen-edge falloff and a second ordered compute dispatch to copy back the result. Reflections have no data for offscreen surfaces, geometry behind the camera or transparent objects. This is same-resolution temporal reconstruction. It does not upscale the frame.

Only native Forward+ mono symmetric perspective, non-MSAA, unjittered geometry with storage-capable RGBA16F color is supported. Forward Mobile, compatibility and Web builds return false at activation. The Web release cannot expose all the required attachments or compile this native shader. Multiview, MSAA, missing attachments, unsupported projection or excessive size skip dispatch and release history. The default 64 MiB budget covers the four RGBA16F history/working images at 32 bytes per pixel, about 43.95 MiB at 1600×900. Additional engine G-buffer allocation, shader compilation and GPU time are outside that budget. Allocate only after a hardware-specific test. The shader compiles on first accepted frame, so warm it privately before enabling gameplay. Gains are bounded. Set `diagnostics` to draw occlusion, reflected contribution and accepted history as red, green and blue.

## WebGPU integration for engines that expose the required buffers

`screen-lighting.mjs` and `screen-lighting.wgsl` supply an independently tested WebGPU implementation. Initialize once, only after capabilities and application settings permit it. No global graphics functions are patched by this module.

```js
import {createLighting} from './screen-lighting.mjs'
const fx = await createLighting(device, wgslSource)
const out = fx.render({
  enabled: true, cut, frame, viewId, sceneRevision,
  budgetBytes: 64 * 1024 * 1024,
  tanHalf: [Math.tan(fovX/2), Math.tan(fovY/2)], center: [.5,.5],
  color, depth, surface, motion
})
// Sample out.color in the following pass. out.reason explains any bypass.
// At shutdown call fx.dispose().
```

Use one instance per view and device. Submit the geometry producer before `render`. All inputs are single-sample, matching-size, texture-bindable 2D surfaces at mip zero. Color is linear RGBA16F or linear RGBA8. Positive metric depth is R32F with zero reserved for the sky. Surface is RGBA16F holding a unit normal in right/down/forward axes and perceptual roughness. Motion is RGBA16F holding previous UV minus current UV, the previous predicted metric depth and a reactive weight from 0 to 1. Mark uncertain samples with a weight of one. Do not pass reversed hardware depth or packed Godot normals directly. Frame IDs are consecutive integers. Supply stable, nonempty scene and view identifiers. Missing inputs or a budget below 36 bytes per pixel return the original input. Allocation excludes host attachments. `out.reused` indicates history eligibility, while `out.diagnostic` records per-pixel acceptance. Reset between incompatible views. Color output is borrowed and remains readable until reuse of its ping-pong slot.

## Static depth cache

`shadow-reuse.js` is a separate experimental driver adapter for a dedicated empty clear followed by one depth-only load pass on an application-certified, single-sample depth16unorm or depth32float directional atlas. It copies static depth into the live target before resubmitting all dynamic casters. It requires enough memory for one additional atlas and COPY_DST on the live target. Account for copy bandwidth and any render-bundle promotion before adoption.

Prefer the explicit driver entry point `ShadowReuse.createAtlasReuse(options).begin(encoder, originalBeginBoundToEncoder, descriptor, texture, device)`. The optional `shadow-host.mjs` browser adapter intercepts WebGPU prototypes only after explicit attachment. Use only on a dedicated page or worker. Install before texture creation, provide a tightly constrained atlas predicate, and dispose during teardown. Browser glue adds COPY_DST on accepted textures.

A host certificate returns `{staticScene:true, tick, key}` only with an exact frame counter and a proof covering the active camera, projection, shadow caster membership and transforms, skinning, world, light, material, alpha atlas, animated uniforms and visibility revisions. Any uncertainty must return null. A separate `staticDraw(args, proof, state)` must return true only for positively identified immutable draws. The third argument exposes the bound index buffer, vertex buffers, pipeline and groups. Counts alone cannot prove identity. The browser helper accepts an application-authored immutable content revision and an exact camera ticket from its host. Untagged actors always redraw. Nonempty clears, unsupported operations including indirect submissions and render bundles, changing signatures and nonconsecutive ticks bypass reuse. Do not use for passes with side effects, noncommutative depth writes, changing alpha content, extra atlas writes, stereo or shared views. This experiment is disabled in the release.

## Reproduction

Run the CPU tests with Node 24 from this folder.

```
node screen-test.mjs
node shadow-test.mjs
godot --headless --path . --rendering-method mobile --script res://test.gd
```

Run offscreen jobs only under the host's shared GPU lock. Use an isolated writable copy of this folder. The native perspective scene requires Vulkan Forward+ and a real graphics device. The verifier uses Python with Pillow and NumPy.

```
godot --path . --position -32000,-32000 --resolution 512x288 --rendering-method forward_plus --rendering-driver vulkan --audio-driver Dummy --disable-vsync --script res://test.gd
python native-verify.py logs
```

For the separate WebGPU analytic controls, use Node 24, Playwright and installed Chrome. Supply PLAYWRIGHT_PACKAGE as an absolute path to the local Playwright host package.json when Playwright is installed outside this folder. The harness requires VIX_LOCK from the host GPU wrapper or explicit GODOT_LIGHTING_OFFSCREEN=1 in an independently authorized test environment. Run `node lighting-test.mjs` in this folder. Outputs go to `logs/`. Neither fixture measures headset or mobile performance.
