# WebGPU scoreboard

One scene in this engine and in PlayCanvas, and what a frame of it asks of the
GPU: calls, draws, triangles, uploads and memory. It answers two questions: did a
change make the renderer do more work, and where does the other engine do less.

It counts, it does not time. Counts are the same on a runner without a GPU, so CI
can hold every push to them. They do not say which engine is faster. That needs a
real GPU, and is the next part (roadmap item 0).

Files: `misc/webgpu_scripts/scoreboard/`.

| | |
|---|---|
| `godot/`, `playcanvas/` | The scene, once per engine. Both read `godot/scene.json` |
| `probe.js` | Counts WebGPU calls, the same way for both |
| `work.mjs` | Exports, plays every case, compares |
| `compare-work.mjs` | The rules, tested by `test-compare-work.mjs` |
| `work-baseline.json` | What a frame needs today |

## Running it

    cd <a directory whose node_modules has playwright>
    xvfb-run -a node <repo>/misc/webgpu_scripts/scoreboard/work.mjs --editor <editor> --template <release_template.zip>

It needs the single-threaded release template, and Tint for the export. `--dry`
leaves out the pictures and takes about a minute; add `--packs <dir>` to play an
earlier export again. When a change is meant to alter the counts, record them with
`--update` and say why in the patch.

CI runs it in the `scoreboard` job of "WebGPU stack - baseline".

## The scene

500, 2,000 or 4,000 boxes, spheres and rings with a sun that casts shadows, 16
point lights and 4x MSAA, seen by a moving camera. The objects share 8 materials,
or each has its own (`unique`), and stand still or all move.

Mobile runs as on a phone, with direct draws, and Forward+ as on a desktop, with
indirect ones: the driver chooses by the GPU.

## What fails

- More than 2% over the baseline in any count.
- An error in the console.
- Scenes that differ: another random sequence, or 10% more or fewer triangles.
- Pictures that differ by more than 30 of 255 on average. The engines differ by
  about 22, because their lighting and tone curves do. Without its lights the
  scene differs by 96.

Doing less than the baseline never fails; it is printed, to be recorded.

**Not judged for now:** calls, encoded and indirect draws, uploads, bind groups and
buffers of the Forward+ scenes with 2,000 and 4,000 unique materials that stand
still. They are printed. The driver records a pass for reuse when a cache slot is
free or was idle, and which ones are depends on the frames drawn while shaders were
compiling. The same engine then uploads 1.1 to 1.9 MB a frame at 4,000. Since patch 512
CI met two of these states: 1.63 and 1.91 MB. Tried without success: 40 to 320 more
new views before counting, `?alwayscapture`, and new render targets after the shaders
are ready. The last makes the 500-object scenes repeat, so what is left may be outside the
cache of each render target.

## First counts, 2026-12-26

Per frame, patch 487 against PlayCanvas 2.25.0.

| Scene | Engine | Calls | Draws | Uploads |
|---|---|---|---|---|
| 4,000 shared, still | Mobile | 16,094 | 7,632 | 2.46 MB |
| 4,000 shared, still | Forward+ | 68 | 76 | 1.39 MB |
| 4,000 shared, still | PlayCanvas | 8,171 | 7,822 | 115 KB |
| 4,000 unique, still | Mobile | 27,219 | 7,632 | 2.45 MB |
| 4,000 unique, still | Forward+ | 32,191 | 11,334 | 3.32 MB |
| 4,000 unique, still | PlayCanvas | 46,863 | 7,822 | 115 KB |
| 4,000 unique, moving | Mobile | 27,386 | 7,684 | 2.72 MB |
| 4,000 unique, moving | Forward+ | 34,279 | 11,406 | 3.58 MB |
| 4,000 unique, moving | PlayCanvas | 46,997 | 7,842 | 563 KB |

- **Merging works.** With shared materials Forward+ needs 68 calls for 4,000
  objects. Mobile on a phone's path does not merge them, and makes twice
  PlayCanvas's calls.
- **Uploads grow with the scene.** 4,000 objects that stand still cost 2.5 MB a
  frame in Mobile and 3.3 MB in Forward+; PlayCanvas uploads 115 KB. This is what
  persistent instance data (roadmap item 3) is for.

Patch 509 lets draws reuse their push constants. Uploads per frame at 4,000
objects:

| Scene | Mobile | Forward+ |
|---|---|---|
| Shared, still | 2.46 to 1.73 MB | 1.39 to 1.40 MB |
| Unique, still | 2.45 to 1.72 MB | 3.32 to 1.88 MB |
| Unique, moving | 2.72 to 1.74 MB | 3.58 to 1.39 MB |

Its baseline has 6 to 14% more calls for the Forward+ scenes with unique
materials that stand still. The four frames that count are the first with new
views, and there a bundle is built once more to get slots of its own. Over 40
frames, 4,000 objects need the same calls as before, and 500 objects 2 to 3%
fewer once the bundles have settled (after about 300 frames).

Patch 512 keeps one copy of a mapped buffer rather than one for each frame in
flight. Buffers take about 2 MB less in every scene, and a repeated pass finds its
bundle twice as often: over 40 frames, 500 unique objects in Forward+ need 21 to 22%
fewer calls.

Patches 516 and 517 upload an instance record in Mobile only when it changes: 4,000
objects that stand still take 0.22 MB a frame rather than 1.72. Over 40 frames it is
0.44 MB, because the lights are numbered by their distance to the camera and a swap
changes the records they light.

## What made the counts wrong at first

- **A camera that repeats its views.** Everything was in the bundle cache, and
  Mobile seemed to need 41 calls instead of about 2,100. The frames that count now show
  views nothing has drawn before.
- **Counting too early.** The driver holds its last pipelines back until several
  frames were quiet. The warm-up lasts until six rounds needed no new pipeline.
- **Staging pools.** They grow while the GPU is busy, so their size is shown in
  `work.json` and not judged, and an upload is what is copied out of them.
- **One large floor.** Mobile lights a mesh with 8 point lights at most, so half
  the lights were missing. The floor is in tiles.
- **A sun from another side.** PlayCanvas's lights shine along their own -Y axis;
  the benchmark this scene comes from aimed -Z.
