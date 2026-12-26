Godot with WebGPU export, for Windows
=====================================

START
  Unpack the whole zip, then start godot-webgpu.exe. Nothing needs installing.
  The first time, Windows may say it protected your PC, because the file is not
  signed: choose "More info", then "Run anyway".

  This editor keeps its settings and list of projects in the folder editor_data
  beside it. Another Godot on this computer is not changed. To open a project
  you already have, choose Import and pick its project.godot.

UPDATE
  Close the editor. Download the newest zip from
    https://github.com/davtamay/Godot_WebGPU/releases/download/webgpu-windows/godot-webgpu-windows.zip
  and unpack it over this folder, replacing files. Settings and the project
  list stay. Export a game again after an update: the shaders and the engine of
  an export have to come from the same version.

EXPORT
  Project > Export > Add > Web. Turn on Shader Baker > Enabled. The project
  settings a WebGPU game needs are in docs/webgpu-game-authors.md:
    https://github.com/davtamay/Godot_WebGPU/blob/webgpu-stack/docs/webgpu-game-authors.md
  Exports with "Extensions Support" need templates that are not in here.

BUILD.txt names the exact version.
