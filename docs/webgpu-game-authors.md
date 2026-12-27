# Making a game for the WebGPU web export

What a game needs to know to ship on this renderer. Most of it came from
building Dino Pals, a mobile game made on this stack to find exactly these
problems.

On Windows, the
[ready-made editor](https://github.com/davtamay/Godot_WebGPU/releases/download/webgpu-windows/godot-webgpu-windows.zip)
has all an export needs. Unpack it and start `godot-webgpu.exe`.

## Project settings

Set both lines, or a web export silently boots the OpenGL renderer:

```ini
[rendering]
renderer/rendering_method="mobile"
renderer/rendering_method.web="mobile"
rendering_device/driver.web="webgpu"
```

Export single-threaded (`variant/thread_support=false`) so the game runs on
any static host, without cross-origin isolation headers. Turn on
`shader_baker/enabled` in the Web preset; the `godot_webgpu` addon's export
toggle does both.

The editor itself must run the Mobile or Forward+ renderer while it exports. On
Compatibility, which it also falls back to when Vulkan does not work, and with
`--headless`, it cannot bake: the export warns that "Shaders were not baked",
and the game will not display correctly.

## Materials are baked at export

Browsers cannot compile Godot's shaders at runtime, so every shader the game
draws with is translated when it is exported. A material the export never saw
is not drawn as authored, and the console says the shader is "missing from the
baked shader cache".

- Author materials as `.tres` files. Changing colours, textures or numbers on
  a duplicate at runtime is fine; turning features on or off (transparency,
  emission, unshaded, billboard) creates a different shader and is not.
- A material only ever made in code needs its `.tres` twin referenced from a
  `BakeAnchor` node (the `godot_webgpu` addon) in an exported scene.
- To find what an export misses, play a debug export (see below).
- `Label3D` and `Sprite3D` build internal materials; `FontBakeAnchor` covers
  text.
- If an export prints that a shader variant was excluded, or a shader failed
  to translate, read the line: the variant is missing from the game.

### Bake what testing finds

A debug export keeps a list of every material shader it misses, with the code
the shader was made from:

1. Export with debug and play through the game, with every item, effect and
   setting that makes a material in code.
2. Each miss is an error in the browser console. It names the shader's file, or
   the render modes of a material made in code, and the line of the script that
   made it when that line caused the error.
3. Run `__godotWebGPUSaveMissedShaders()` in the console. It downloads
   `webgpu_shaders.missed`.
4. Put the file in the project folder (`res://webgpu_shaders.missed`) and
   export again. Those shaders are now baked, in debug and release exports.

Lists add up: a new one starts from the list the debug export shipped with and
from what the same browser found before in this project with the same engine
build. `?missedshaders=fresh` in the page's address starts from nothing, which
is worth doing after an engine upgrade: the code of `StandardMaterial3D` can
change, and the old entries then only make the export larger. Shaders baked once
stay in the project's exports until its `.godot/exported` folder is deleted. The
export warns about entries that no longer compile and leaves them out. A release export does
not contain the list.

The list belongs to a renderer. If the export warns that shaders were missed
with another one, the game fell back to it on that device, and the list cannot
help there.

This finds what testing plays. Shaders that depend on a player's data are still
missing from an export. **Shader Baker > Missing Shaders** is therefore
*Compile in the Browser* unless you change it. The export then contains a shader compiler of about
1 MB, which the page downloads when the first shader is missing and not before.
The object appears when its shader is ready, roughly a second after the download
on a fast phone, and at once on the next visit. The compiler is two
files that belong next to the editor; an export without them warns, and names
the release to take them from.

## Things that now work, and what changed

- Meshes built at runtime with any index count, including odd ones
  (patch 199).
- `msaa_3d` at 2x or 8x runs as 4x; WebGPU has no other counts (200).
- HUDs drawn with `draw_circle`, `draw_arc` and `draw_colored_polygon` every
  frame no longer cost tens of milliseconds a frame (201).
- `Mesh.surface_get_arrays()` and `PrimitiveMesh.get_mesh_arrays()` return
  real data (204). Reading back a buffer a shader writes (storage) is still
  unsupported and says so on the console.
- Orthogonal and 2-split directional shadows no longer draw the ground black
  past the shadow range on Adreno phones (203).

## The GPU can be lost

Phones drop the GPU of a tab that goes to the background. The page then
reloads (after the user returns, if the tab is hidden). Save before that
happens by listening for the page's `godot-webgpu-device-lost` event; the
reload waits up to 5 seconds for promises pushed into `detail.pending`:

```gdscript
var _on_lost_cb := JavaScriptBridge.create_callback(_on_device_lost)

func _ready() -> void:
	if OS.has_feature("web"):
		JavaScriptBridge.get_interface("window").addEventListener("godot-webgpu-device-lost", _on_lost_cb)

func _on_device_lost(_args: Array) -> void:
	save_game() # Write to user:// as usual.
```

`?noreload` on the page URL keeps the page up to read the report.

### First visits

A browser compiles each pipeline the first time a site uses it. Record the
pipelines a play-through uses and ship them as `res://webgpu_pipelines.keys`
(the `godot_webgpu` add-on's README has the steps); a first visit then
compiles them in the background as soon as their shaders exist. An export with
the shader baker on includes the file by itself. Without a
list, scene materials compile in the background at start-up while their
draws are skipped and frames are held, so a first visit takes longer to show
the scene but does not freeze on a large pipeline.

On a phone most of a first visit is shader compiling, and most of the code in
a scene shader is for features and light counts the scene does not have. A
pipeline pack (`res://webgpu_pipelines.pack`, saved with
`__godotWebGPUSavePipelinePack()` in the same `?recordpipelines` session)
compiles during the download, and an export with the trimming tools
(webgpu-testing.md) removes the unused code from it: the picture of a test
scene came after 2 to 3 seconds instead of 15 on a Galaxy S25. Pack and list belong
to the engine build that recorded them. Record on the kind of device the game
is for: phones and desktops use different pipelines, and one missing from the
pack is compiled in full when the game needs it.

Record again after shaders, materials, lights or graphics settings change. An old
recording does not fail: it compiles pipelines nobody asks for while the real ones
wait behind them. On a phone that cost the MetaHuman benchmark over two seconds; the
console says so when a quarter of the pack goes unused. Never ship a page that opens
itself with `?recordpipelines`: recording keeps the engine on its full shaders, up to
seven times the size of the trimmed ones.

Recordings add up: one started with `?recordpipelines` adds to the list the
export shipped with (when that list came from the same engine build), and
the browser keeps what earlier recordings on the same origin found.
`?recordpipelines=fresh` starts from nothing. The file names the engine build
that recorded it; a list from another build is missing every pipeline whose
shader changed. When start-up ends, the console says how many scene pipelines
the list was missing.

Record every way the game draws its materials. The renderer prepares spare
shaders for each material, for example one for the material without its
lightmap. For materials the recording drew, the list marks the spares as
`standby:` and the engine leaves them out, because each one compiled during
play costs a phone a few frames. The same goes for the materials a mesh was
imported with, if every object covers them with others. If the game then does
something the recording did not show (it switches a `LightmapGI` off, takes a
covering material away, or a moving object uses a material only seen on baked
walls), that object is invisible until its
shaders are ready, two seconds or more, and the console asks for a new
recording. Deleting the `standby:` lines from the file brings the spares back.

### Graphics settings changed while shaders compile

On some Android phones (seen on a Galaxy S25 Ultra, Adreno 830, Chrome 158)
the browser kills its GPU process when a large pipeline compiles
synchronously while background compiles are running. A settings change that
switches the 3D render targets (MSAA, HDR, render scale) recreates many
pipelines at once. The engine keeps scene materials out of the way (their
draws are skipped for a few frames while they compile in the background) and
starts background compiles only between frames that compile nothing
synchronously. Shaders keep compiling in the background for a while after
start-up, though, and effects such as fog, glow or reflections still compile
synchronously the first time they run. Apply settings changes when
`window.__godotWebGPUCompilesPending` reads 0. It counts the pipelines, and the
shaders the export lacks that the browser is still compiling:

```gdscript
func compiles_pending() -> int:
	if not OS.has_feature("web"):
		return 0
	return int(JavaScriptBridge.eval("window.__godotWebGPUCompilesPending || 0", true))
```

A console warning, "compiled synchronously while N background compile(s)
ran", names any shader that still overlapped.

A game that lets players switch MSAA can set
`window.__godotWebGPUPrecompileOtherMsaa = true` (or test with
`?precompilemsaa`). Once nothing has compiled for about 180 frames, the
engine then compiles each scene pipeline's counterpart for the other sample
count, two at a time, so the switch finds most of them ready. The ones
running count in `__godotWebGPUCompilesPending`, so before a settings change
pause them and wait for the last two to finish:

```gdscript
func apply_graphics_settings(apply: Callable) -> void:
	JavaScriptBridge.eval("window.__godotWebGPUPrecompileOtherMsaa = false", true)
	while compiles_pending() > 0:
		await get_tree().process_frame
	apply.call()
	while compiles_pending() > 0:
		await get_tree().process_frame
	JavaScriptBridge.eval("window.__godotWebGPUPrecompileOtherMsaa = true", true)
```

Shader variants that only exist with MSAA off still need recording in the
pipeline list.

## Measuring

- A headed desktop Chrome window that is not focused caps the frame rate at
  32 fps, so desktop frame-rate numbers mean little; measure frame time, or
  measure on the phone.
- `?perfcounters` prints the driver's counters every 120 frames and sets
  `window.__godotWebGPUPerf`.
- Many URL switches turn one optimization off for an A/B comparison
  (`?nobundles`, `?nolazyunmap`, `?nopcdiff` and others; see the patch table
  in `webgpu-patch-stack.md`).
- The device check (`testbed/devcheck`, outside this repository) runs a set
  of rendering cases on any phone and reports pixel mismatches against
  desktop reference colours.

## Phones reject shaders that desktops accept

A phone passes at most 16 values between the vertex and fragment stage, a desktop up to
28. Of these a lit material uses about 5 itself (position, instance, normal, UV, UV2) and
a normal-mapped one with vertex colors 8, which leaves a custom shader 8 or more varyings.
A material beyond the limit is not drawn there, with one error in the console. The export
warns: "Phones cannot draw a material of shader ...". Compute in `fragment()`, or pack
several numbers into one `vec4`.

## Hair, fur and leaves in two passes

`ALPHA_ANTIALIASING_EDGE` (Alpha Antialiasing in a StandardMaterial3D) moves an alpha
scissor material to the transparent pass. Nothing sorts or hides its layers by depth there,
so every card of a hairstyle is lit, and gaps appear where cards draw in the wrong order.
Draw it in two passes instead:

1. The solid middle: `ALPHA_SCISSOR_THRESHOLD` around 0.6 and no alpha antialiasing. The
   depth prepass sorts it and each pixel is lit once.
2. Its `next_pass`: the same, blended, with `depth_draw_never` and `shadows_disabled`, and
   `discard` before lighting where the first pass drew or nothing is left to draw.

A blended material of mostly empty cards (brows, lashes) should `discard` below an alpha of
0.04 as well: an invisible pixel costs as much light as a visible one. Both shaders are in
`misc/webgpu_scripts/metahuman_benchmark/godot/mat`.

## A sharp shadow for the one light that matters

A spot or omni light gets a tile of the positional shadow atlas, not all of it. With the
default settings the largest tile is a quarter of its width: 512 texels of a 2048 atlas,
which is what phones get when asked for 2048. One spotlight on a whole person then spends
6 mm per texel, and the shadow of a nose is smaller than that: it comes and goes in blobs as
the head moves, which looks like flickering. More filtering does not help.

For one or a few close-up lights set `atlas_quadrant_0_subdiv` to "1 Shadow" (half the
atlas width for the most important light) and, if that is not enough, `atlas_size` to 4096,
for phones too (`.web_android`, `.web_ios`). Keep the spot's angle as narrow as it can be.
Shadows that still come and go while a face moves, at any resolution, have other causes:

- The light only skims the skin. Where it is nearly parallel to a cheek, a turn of one
  degree moves the shadow by centimetres. Turn the light 10 to 15 degrees towards the front.
- The edge is too narrow, or hops. An edge moves in steps of one texel of the shadow map,
  and shows it when the filter is not much wider than that. The medium
  `soft_shadow_filter_quality` is a smooth filter five texels wide, the high one seven, at
  about the cost of the medium one away from edges. Leave the light's `shadow_blur` at 1:
  past that the shader goes back to scattered points, which are noisy. For the MetaHuman
  2048 texels for the light with the high quality made the hops under the chin less than
  half of what 1024 with the medium one gave, with an edge of about 9 mm.
- The bias eats the shadow. `shadow_normal_bias` grows with the size of a texel. Too much
  leaves ragged holes where a chin nears the neck. Too little draws stripes where the
  light grazes the skin, since a wide filter compares with the slope beside the point: at
  0.12 the MetaHuman grew gills below the ear when he turned away. No value cures both.
  Take a middle one (0.3 there), fade the light out where it grazes, in the material's
  `light()`, and see the next point.
- Two parts of one body nearly touch, as a jaw and a neck do. Thin strips then lie on the
  neck and slide as the head turns, like fish scales, and they come from the jaw. Move the
  caster, not the light: in `vertex()`, with `IN_SHADOW_PASS`, push the vertices of both
  parts a few millimetres in along the normal (`shadow_inset` in the benchmark's
  `skin.gdshader`, 6 mm). `neck_inset.py` marks them in the alpha of the vertex color, so
  ears, lids and nose keep their shadows. To find the part that casts a flaw, switch
  `cast_shadow` off for one mesh at a time, then inset one part at a time.
- The depth is too coarse. A spotlight's map starts 2.5 cm from the lamp, so 16 bits leave
  steps of 4 mm at 2.6 m. Turn `atlas_16_bits` off and halve the `shadow_bias`.
- The animation jerks. A clip with 15 poses a second, blended in straight lines, changes the
  speed of the head at every pose. Set the tracks of the
  spine, neck and head to cubic interpolation. On the MetaHuman that made the largest
  jump in speed four times smaller. Leave the face as it is: where an import left out keys
  that did not change, a curve swings far past the next one, and a blink turns the eyelid
  inside out.
- The place is a deep hollow. In the bowl of an ear or a nostril a shadow map decides
  between fully lit and dark, and lights without shadows shine in through the head. Bake
  how open the skin is into a vertex color and dim all direct light by it
  (`misc/webgpu_scripts/metahuman_benchmark/hollows.py`, about 3 seconds). It costs one
  multiplication per light and gives ears, nostrils and lips the depth they lacked.

Skin that looks like ridges or scales along the edge of the light has other causes again:

- The normal map. Where light only skims the skin every pore turns into a ridge. Real skin
  scatters that away: use the smooth normal for the diffuse light there and the full map
  only where light falls straight on it, and for the highlight (`skin.gdshader` of the
  MetaHuman benchmark). A varying that is set in `fragment()` and read in `light()` carries
  the smooth normal and takes none of the values a phone can pass between the stages.
- Detail painted at one size on a map that is stretched in places, such as on a neck. Size
  and point it by the surface instead (`stubble.py`).
- The normal map itself, where it is stretched. Smooth it there (`neck_smooth.py`).

A light from behind that only draws a rim can have its shadow baked into a vertex color
(`misc/webgpu_scripts/metahuman_benchmark/rim_shadow.py`).

Hair edges and other fine blended strands can use `vertex_lighting`: up close, together with
a cheaper shadow filter, it took the MetaHuman from 60-115 to 120 fps on a phone.

## Touch and mouse together

Godot also sends made-up mouse events for touches. A script that handles both kinds must
skip events whose `device` is `InputEvent.DEVICE_ID_EMULATION`, or every drag counts twice.

## Faster loading

- Turn on **Fast Start** in the Web preset. Copy `wasm-split` and `wasm-dis` (Emscripten's
  `upstream/bin`) next to the editor and export. Open the export with `?recordengine`, play
  the first minute, press the button, put the file into the project folder and export
  again. The engine then starts with about half of itself while the rest arrives, and loads
  your project once it is whole. Record on a desktop and on a phone; every
  `web_engine*.recording` counts. Changing the game needs no new recording. Record again
  after an engine update (the export says so), or when the console says that a device
  started over: move the old recordings out of the project first, or the export has no
  recorder.
- Make the release with `misc/webgpu_scripts/ship-web.py`: an engine with only what your game
  uses, recorded and trimmed shaders, compression, and a comparison with the full engine.
  See `webgpu-shipping.md`.
- Without threads, opaque WebP images are unpacked by the browser while the game downloads.
- An export with thread support starts before its download is complete: once the main scene
  and everything it refers to has arrived. Put into the main scene what the player sees
  first. Other scenes follow, and the larger sizes of the textures come last (above 512
  pixels; see the export option **Textures > Size at Start**). What the game loads before it has
  arrived is waited for: use `ResourceLoader.load_threaded_request()` for the next scene, since
  `load()` makes the game stand still meanwhile.
- Browsers may not keep very large files. See `webgpu-metahuman-benchmark.md` for a page
  that keeps them itself and for splitting the engine.
