# Shipping a game with one command

`misc/webgpu_scripts/ship-web.py` makes the release export of a game: the engine without
the classes the game does not use, with recorded and trimmed shaders, compressed, played
through, and compared with the full engine. It ends with a report, or with the reason why
the game is not fit to ship. While you work on the game, keep using quick exports and
`preview-web.mjs`; nothing about them changes.

```sh
python misc/webgpu_scripts/ship-web.py \
  --project /games/mine --routes /games/mine/routes.json \
  --editor /godot-webgpu/godot-webgpu.console.exe \
  --output /releases/mine-1.0 --playwright-root /tools/browser-tests
```

The release is `/releases/mine-1.0/export`. That folder only exists when every check passed.
Upload it to a host that serves the `.br` files with `Content-Encoding: br`.

## What it needs

- The editor and its web export templates, both of one commit. The
  [ready-made Windows editor](https://github.com/davtamay/Godot_WebGPU/releases/download/webgpu-windows/godot-webgpu-windows.zip)
  has them, with `tint`, `tint-trim` and `spirv-opt` (see webgpu-testing.md for other systems).
- This repository, for the scripts. `git` has to be installed (on Windows its bash is used).
- Python with `pip install brotli pillow zstandard`.
- Node, Chrome, and a folder in which `npm install playwright` was run: `--playwright-root`.
- A computer with a graphics card. Recorded pipelines are only good for devices with the same
  WebGPU features, so a recording made without one is refused by the players' browsers.
- For the stripped engine, one of: `gh`, signed in, and a repository that builds it, or
  Emscripten. See "The stripped engine".

## The routes file

Routes play the game as a player would. They are the test of the release, so give each scene
one and take a screenshot of what matters:

```json
{
  "routes": [
    {
      "name": "menu to level",
      "viewport": {"width": 1280, "height": 720},
      "duration_ms": 1000,
      "actions": [
        {"type": "screenshot", "name": "menu"},
        {"type": "key", "key": "Enter"},
        {"type": "wait", "ms": 3000},
        {"type": "screenshot", "name": "level"}
      ]
    }
  ],
  "unvisited": {
    "res://credits.tscn": "only text, looked at by hand"
  },
  "creates": {
    "res://spawner.gd: var node = ClassDB.instantiate(kind)": ["Decal", "FogVolume"]
  }
}
```

`webgpu-startup-tooling.md` lists every action. Each route starts the game anew; `query` is
added to the page's address, which a game can read to start in a certain scene.

A route is played on a clock of its own: time passes in equal frames, none runs while
pipelines compile, and random numbers are the same in every run. So rain, particles and a
driving camera look the same each time, and `ms` is time in the game, not on your watch. A
route begins 4 seconds after the engine started, or 8 if it was not ready by then. The export
itself has none of this.

Every frame is drawn, 60 for each second of the route, so a slow computer takes longer than
the route does. `--fps 20` draws a third of them; `--timeout` gives each route more time.

A frame that sleeps with `OS.delay_msec()` is ended after 60 real seconds, so leave that out of
a route. What a game computes on its own threads, or takes from the network, can still differ. Places
that do between two runs of the full engine are left out of the comparison, and a picture that
is mostly such places is refused.

## What decides which classes stay

A scan of the project's files, not the routes. It finds the classes of every scene, resource
and script, also of those no route reaches. The routes can only add classes to it.

It cannot see a class whose name is put together while the game runs. Such lines are found and
have to be listed under `creates`, with the classes they can create. What only a file loaded
from outside the export uses belongs in `res://build_profile_keep.txt`, one class per line.

## When it refuses

| It says | Do this |
|---|---|
| `no route shows this scene` | Extend a route, leave the scene out of the export, or give the reason under `unvisited`. The reason is printed in every report |
| `can create a class that the project does not name` | List what the line can create under `creates` |
| `listed under "creates", but no script has this line` | The line changed: look at it again |
| `The classes the project uses cannot be found` | A script does not load, or a name in the keep file is wrong. Both are named |
| `The game needs X, which the scan did not find` | Add X to `res://build_profile_keep.txt` |
| `The page reported ... errors, first:` | Fix that error in the game. Warnings are allowed, and listed in the report |
| `it does not look like the full build` | Look at `difference/`, white where the pictures differ, and at the two folders of screenshots |
| `Route ... took longer than` | It says what it was doing. On a slow computer raise `--timeout`, or draw fewer frames with `--fps` |
| `take it at a calmer moment` | Two runs of the full engine differ there: compare `reference/first` and `reference/second`. What moves by the network or by threads has to be off or out of view |
| `The recorded shaders were not trimmed` | `tint-trim` and `spirv-opt` have to be of the same release as the editor |

If the game cannot be covered, `--engine full` ships the whole engine through all the other
checks. To make the whole engine start faster, use Fast Start instead (webgpu-game-authors.md).
The two do not combine yet: this command turns Fast Start off, and says so in the report.

## The stripped engine

It is compiled for your list of classes, which takes minutes. The result is kept under a hash
of everything that decides it: the list, the engine commit, threads, the compiler and its flags.
Only a change to one of those builds again. The templates are in
`~/.cache/godot-webgpu/templates`, on Windows `%LOCALAPPDATA%\godot-webgpu\templates`
(`GODOT_WEBGPU_TEMPLATES` moves them). Any of them can be deleted.

If it is not there, it is built by the first of these that can:

1. **This computer** (`--template-from local`), if it has the right Emscripten (`EMSDK_ROOT`)
   and SCons, and a checkout of the engine at the editor's commit, without changes (`--source`;
   the one the script is in if not given).
2. **GitHub Actions** (`--template-from ci`), through `gh`, in the repository named by
   `--repository` or `GODOT_WEBGPU_TEMPLATE_REPOSITORY`. You need to be able to write to it.
   It is sent the list of engine classes and options to leave out, and nothing else of the
   game. In a public repository anyone can read that list.

To build in a repository of your own, private or not, put this into it as
`.github/workflows/profiled-template.yml`, on its default branch:

```yaml
name: Profiled template
run-name: Profiled template ${{ inputs.key }}
on:
  workflow_dispatch:
    inputs:
      profile: { required: true, type: string }
      engine: { required: true, type: string }
      threads: { required: true, type: string }
      key: { required: true, type: string }
permissions:
  contents: read
jobs:
  build:
    uses: davtamay/Godot_WebGPU/.github/workflows/profiled-template.yml@webgpu-stack
    with:
      profile: ${{ inputs.profile }}
      engine: ${{ inputs.engine }}
      threads: ${{ inputs.threads }}
      key: ${{ inputs.key }}
```

A downloaded template has to have the hash asked for and be of the editor's commit. Artifacts
made by pull requests from forks are ignored, whatever their name.

## The report

`report.md` has the size of each file with Brotli beside the full engine's, the time to the
first picture on this computer, how much each screenshot differs, the scenes and lines you
took responsibility for, and the time each step took. `report.json` has the same as data.

What it cannot tell:

- A state no route reached inside a scene that was shown, such as a boss's second phase. Its
  classes are in the engine, but its pipelines are compiled when it is first drawn, and nobody
  compared its picture.
- How long a phone takes. The first picture is measured on this computer, from a local server.
- Whether anything outside the screenshots looks right.

GDExtensions are not part of a build profile. A game with one is refused unless
`--engine full` is given.

## For maintainers

`ship-web-smoke.py` ships `ship_fixture` in CI on every push, and checks that a route that
misses scenes and a script that does not load are refused by name. The parts are commands of
their own: `route-coverage.py`, `compare-pictures.py`, `profiled-template.py`,
`build-web-profiled.sh` and `prepare-startup.py`.
