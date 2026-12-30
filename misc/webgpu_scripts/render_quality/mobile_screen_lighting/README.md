# Mobile WebGPU lighting and edge stabilization

This opt-in adapter runs between a resolved Godot Mobile opaque pass and tone mapping. It uses the existing 4× multisampled depth and resolved color. The game and engine do not load the adapter unless the host explicitly installs it. Keep it disabled by default and for headset, mobile hardware without a budget, and unknown views.

## Renderer inputs

The supported target is a single full-size, unjittered perspective view, 4× RGB10A2Unorm resolving into a sampled RGB10A2Unorm texture with COPY_DST, 4× sampleable depth24plus-stencil8, and a following single RGBA8Unorm pass of the same dimensions on the same command encoder. MSAA depth is preserved only on an authorized pass. The extension stores two RGBA16F histories and one RGB10A2Unorm output, 20 bytes/pixel or 28,800,000 bytes at 1600×900. Depth-store bandwidth and browser resource overhead are additional. Use one renderer, one view and one device per installed page.

The fullscreen pass reconstructs relative visibility from reverse-Z, limits contact attenuation to 7.5%, and fades it out before 10 m. It leaves sky, very near geometry, invalid sample discontinuities and excluded actors unchanged. Temporal edge stabilization reprojects static surfaces with the actual camera transform, clips history to local color bounds, and rejects disocclusions, large motion, incompatible lenses, missing frames, cuts, reactive color changes and uncertain coverage. It supplements MSAA without projection jitter. There is no native object velocity input. Dynamic content must be covered by exclusion spheres or the temporal setting must be zero. This module does not reconstruct hidden geometry or repair shadow atlas transitions.

Screen-space reflections require an author-certified, horizontal, glossy material rectangle. Receiver tests include world-space bounds, material height within tolerance and orientation. The ray marcher checks crossing thickness and refines the crossing six times. It samples forward-visible opaque color only. Sky, missing hits, excluded actors and unsupported roughness retain their prior appearance. Screen edges and occluded geometry can still cause lost reflections. No surface is inferred to be a mirror.

## Godot and web host

Copy `MobileFrame.gd` into the Godot project. Serve `godot-host.mjs`, `mobile.js` and `mobile.wgsl` together with the host under normal versioning, integrity and content-security controls. The JavaScript adapter must register before the WebGPU renderer creates textures. Only install in a dedicated flat WebGPU page whose device, view, presentation and render-pass order are known. A single-page host with XR mode must dispose the adapter before the transition.

```js
import {attachGodotLighting} from './godot-host.mjs'
let lighting = null
if (qualityOptIn && flatOnly && navigator.gpu) {
  const response = await fetch(new URL('./mobile.wgsl', import.meta.url))
  if (response.ok) lighting = attachGodotLighting(await response.text())
}
// Use lighting?.report to inspect lazy compilation, cuts and allocated bytes.
// Call lighting?.dispose() before XR, device replacement or teardown.
```

The compatibility adapter temporarily wraps texture and render-pass creation in this page. The WGSL pipeline is created asynchronously on the first valid opt-in frame. Until ready, the original render path is used. On a renderer port use `MobileScreenLight.create(device,wgsl)` directly. Store MSAA depth on accepted frames and call `schedule(encoder, encoder.beginRenderPass.bind(encoder), resolved, msaaDepth, ticket)` before the consumer of resolved color. Use `validTarget` before promising the store. Issue at most one pass per frame, submit the producing encoder before the next frame, call `reset()` on invalidation and `dispose()` on shutdown. Use the original render path if pipeline creation fails.

In Godot publish after the camera and visible actor transforms are final. An example for a static scene with one moving actor follows.

```gdscript
const MobileFrame = preload("res://MobileFrame.gd")

func after_pose(cam: Camera3D, actor: Vector3, cut: bool):
    var options = {
        "active": true,
        "revision": "hall-7",
        "cut": cut,
        "budgetBytes": 32000000,
        "ambient": 0.30,
        "temporal": 0.55,
        "staticExceptExclusions": true
    }
    var bounds = [Vector4(actor.x, actor.y + 1.0, actor.z, 1.55)]
    MobileFrame.publish(cam, options, bounds)
```

Supply a fresh revision on scene, lighting, material or animation changes. Set cut on discontinuities. Use up to five conservative world-space sphere bounds in metres, covering the visible player as well as actors. Set temporal to zero for untracked wind, particles or moving geometry. Set `active` false or call `publish(null, {}, [])` when the host cannot authorize a frame. Tickets are consumed once. The adapter rejects unsupported projections, XR, multiview, unverified resources, stale history, invalid strength or memory settings. A supported receiver can be described as follows, only when that exact world-space region is author-certified.

```gdscript
options.reflection = 0.65
options.receiver = {
    "materialId": "polished-stone-01",
    "bounds": [-1.0, -5.8, 1.0, -2.0],
    "height": 0.0,
    "tolerance": 0.028,
    "roughness": 0.05,
    "reach": 6.0
}
```

Bounds are minimum X, minimum Z, maximum X and maximum Z in metres. A material change requires a new revision. Set `diagnostic` true only for inspection. Red, green and blue report visibility attenuation, temporal weight and reflection weight on the pre-tonemap target.

## Reproduction

Run the portable checks from a writable copy of this directory. Node 24 and a Godot 4.9 editor were used.

```
godot --headless --path . --resolution 1600x900 --rendering-method mobile --script res://camera-test.gd > camera.log
node guard-test.mjs camera.log
```

Use a UTF-8 log if running the ticket check. The CPU guard suite also runs independently with `node guard-test.mjs`. The perspective reflection test uses a deterministic WebGPU fixture with the target attachment layout, a finite receiver and visible wall. It requires Playwright and Chrome. Under the shared GPU wrapper run `node reflection-test.mjs`. On an independent authorized system set GODOT_LIGHTING_OFFSCREEN=1. If required, use PLAYWRIGHT_PACKAGE to point at an absolute path to the Playwright project's package.json. Output goes to `logs/reflection.json`. No phone, headset or shipping quality claim follows from this fixture.
