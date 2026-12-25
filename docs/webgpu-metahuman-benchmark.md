# MetaHuman benchmark

A close-up of one MetaHuman ("CoolGuy") in real time in a phone's browser. The goal is the
look of Unreal, with the load time and frame rate of the best web engine. It is the
character counterpart of the outdoor and laboratory scenes: skin, hair cards, eyes and
cloth under four spot lights, instead of many objects.

Files: `misc/webgpu_scripts/metahuman_benchmark/`. The character himself is not in the
repository, because his face, hair and clothes are Epic's presets.

## Where it stands

Samsung phone, Adreno 8xx, 120 Hz, December 25, 2026. `results.json` has every run.

| | Godot, first export | Godot now | PlayCanvas |
|---|---|---|---|
| First picture, coming back | - | 1.0 and 1.2 s | 1.0 and 1.8 s |
| First picture, new files | 14.6 s | 1.6 s | not measured |
| Engine before the first picture (Brotli) | 7.65 MB | 2.84 MB | 0.79 MB |
| Scene (compressed) | about 9.4 MB | 7.6 MB | about 8 MB |
| Frame rate, slowest frame | - | 120 fps, 8 ms | 120 fps, 8 ms |
| GPU time a frame | - | 5.6 to 6.2 ms | 6.0 ms |

One second of zooming in close fell to 81 fps once in Godot. Otherwise both
hold the display's limit, so neither frame rate shows which one has more to spare.
Look is judged by eye, not measured. PlayCanvas's was preferred in the first side by side
tests, and there has been no blind comparison since the skin and lighting were redone.

## Rules for comparing engines

1. **Same pixels.** Compare the drawn size, not the canvas: Godot once drew 1.7 times
   fewer pixels because of a pixel ratio cap, and the comparison was worthless.
2. **Same cache.** Note what the browser had kept. PlayCanvas's 1.0 MB against Godot's 17
   was mostly that. Compare first visits with first visits.
3. **Same time.** GPU milliseconds change with the clock speed, and at the display's limit
   the clock drops. Alternate the engines and take several runs.
4. **Let the page report.** It saves timings, frame rows, errors and network sizes of every
   visit. A blank white skin went unnoticed for three hours because a screenshot was
   judged and the error was only in a phone's console.
5. **One odd reading is not a finding.** 79 fps at the end of a stress test did not come
   back in the next 40 seconds of real use.
6. **A hidden tab draws about once a second.** Load times from one mean nothing.

## Lessons

### Loading

- **The engine was the largest part.** A build profile (`build-web-profiled.sh`, 156)
  took it from 7.65 to 5.54 MB; also leaving out modules the scene never uses, to 4.08;
  splitting that by a recorded run (`split-engine.py`, 453), to 2.84 before the first
  picture. Splitting the full engine alone, with no compiler, gave 3.95.
- **A scene uses little of the engine:** 17% of the full engine's functions, 20% of the
  stripped one's.
- **A recording on one GPU does not cover another.** The first split was recorded on a
  desktop and in a software renderer; the phone called a signal handler neither had. Now
  everything recorded functions can call comes along, the second part is ready as start-up
  ends, and a page that still misses one starts over with the whole engine.
- **Let the browser unpack images** (452). It was about half the start-up.
- **Ask how an API gets its result.** `ImageDecoder` looked right and changed pixels by up
  to 95 of 255. Compare with the engine's own output before trusting a faster way.
- **Large files are not kept.** The phone's browser cache kept a 4.5 MB file and never a
  9.4 MB one. The page keeps its files in Cache Storage under their fingerprints.
- **Start downloads in the page,** before the engine's script has arrived.
- **Look at which files are read.** 0.95 MB of shaders were for devices with other
  features. They are now in a second pack that only such devices load.
- **Plain scenes compress better.** Godot's own compression inside a scene costs a quarter
  against Brotli outside it (4.06 to 3.08 MB).
- `wasm-opt -Oz` on a finished engine saved nothing worth having (0.1%).

### Rendering on phones

- **Phones pass at most 16 values between shader stages,** desktops up to 28, and Godot
  needs 15 for a lit, normal-mapped surface. Two extra varyings made the shader invalid,
  and Godot draws an invalid material as blank white. The export warns now (456). To test,
  force the limit:
  `requiredLimits.maxInterStageShaderVariables = 16`, and a phone's user agent.
- **Screen-space skin scattering leaves the fast path of tile-based GPUs.** Wrapping light
  by the skin's curvature, stored in vertex color, looks close and needs no extra pass:
  `godot/mat/skin.gdshader`.
- **Bake ambient occlusion** into the color maps for a character that never changes shape
  much; live occlusion cost about 1 ms of GPU time.
- **Touches also arrive as mouse events.** Ignore
  `event.device == InputEvent.DEVICE_ID_EMULATION`, or a drag turns twice as far.

### From Unreal 5.9's web build

Read from its documentation; no code was used.

- Phones get the mobile renderer, 1024 shadow maps and ASTC textures; a check of the GPU
  picks the level when the game starts.
- Shaders are prepared from a list, part before the game is ready and part after, like the
  recorded pipelines here.
- Shadows of things that do not move are kept between frames, which halves the draws in
  their sample game. Not done here yet.

## Run it

1. Put a character in `godot/coolguy.glb`, passed through `curvature.py`, and the textures
   the materials name in `godot/tex/`. Record the pipelines (`webgpu-startup-tooling.md`)
   and export single-threaded.
2. Build a stripped engine with `build-web-profiled.sh`, or take the full template.
3. `split-engine.py instrument`, run the game with that engine on a real GPU, turn and zoom
   him, save the recording, then `split-engine.py split`.
4. `pack-page.py` puts the page together. Open it from an HTTPS host on the phone, twice.
5. Add both visits to `results.json`.

## Next

- Several first and later visits of both engines with the current page.
- Fast Start (455) replaces the scripts for splitting. Keeping large files on the phone and
  plain scenes in the pack are still only in this benchmark's page.
- Cached shadows for lights and objects that do not move.
- Eyes, stubble and facial motion; then the character inside a realistic scene.
- Unreal's own web export of the same character as a third column.
