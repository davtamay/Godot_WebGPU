# WebGPU scoreboard

One scene in this engine and in PlayCanvas, and what a frame of it asks of the
GPU: calls, draws, triangles, uploads and memory. It answers two questions: did a
change make the renderer do more work, and where does the other engine do less.

`work.mjs` counts. Counts are the same on a runner without a GPU, so CI can hold
every push to them. They do not say which engine is faster: `time.mjs` does, on a
real computer or phone.

Files: `misc/webgpu_scripts/scoreboard/`.

| | |
|---|---|
| `godot/`, `playcanvas/` | The scene, once per engine. Both read `godot/scene.json` |
| `probe.js` | Counts WebGPU calls, the same way for both |
| `work.mjs` | Exports, plays every case, compares |
| `compare-work.mjs` | The rules, tested by `test-compare-work.mjs` |
| `work-baseline.json` | What a frame needs today |
| `time.mjs` | Exports, plays the cases in turn on a computer or phone, compares |
| `timer.js` | Times a page's frames, the same way for both |
| `compare-time.mjs` | What the times say, tested by `test-compare-time.mjs` |
| `kit.mjs` | What both commands share |

## Counting

    cd <a directory whose node_modules has playwright>
    xvfb-run -a node <repo>/misc/webgpu_scripts/scoreboard/work.mjs --editor <editor> --template <release_template.zip>

It needs the single-threaded release template, and Tint for the export. `--dry`
leaves out the pictures and takes about a minute; add `--packs <dir>` to play an
earlier export again. When a change is meant to alter the counts, record them with
`--update` and say why in the patch.

CI runs it in the `scoreboard` job of "WebGPU stack - baseline".

## Timing

    node misc/webgpu_scripts/scoreboard/time.mjs --editor <editor> --on both

The editor is `godot-webgpu.exe` of the unpacked
[Windows package](https://github.com/davtamay/Godot_WebGPU/releases/tag/webgpu-windows),
or another one with its export templates installed. It needs Node and Chrome, and
npm once to fetch PlayCanvas. `--on` is `pc` (the default), `phone` or `both`. The
phone is connected through adb with USB debugging allowed, and stays unlocked and
untouched. `--against <editor>` plays a second build in turn with the first,
which is how to measure a change. `time.md` and `time.json` hold the result.

Each page reports to the command and goes on to the next case, so nothing drives
the browser from outside.

| | |
|---|---|
| Frame | From one frame to the next. On a computer without the display's limit; a phone shows no more than its screen can |
| CPU | In the engine's frame callback, on the main thread |
| GPU | First pass to last, by the GPU's clock |
| Finished | From the start of the frame until the GPU is done. It includes the browser's own work on every call |

How to read it:

- A number is the middle of three rounds, each the median of 240 frames, once
  around the scene. Behind it is the range of the rounds.
- "Not clear" means that the ranges overlap: do not claim a difference.
- PlayCanvas never changes. If its times move by over 10% during the run, the
  device did, mostly by heat, and the report says so.
- When both engines reach the limit of a phone's screen, compare CPU and GPU. A
  phone lowers its clocks when it has little to do, so times far below the limit
  look longer than they need to be.
- Cases only count if both engines drew the same objects at the same size on the
  same GPU. A renderer that fell back to another is a failure.
- `timer.js` replaces `probe.js`: hooks on 30,000 calls a frame would be a good part
  of what is measured.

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
