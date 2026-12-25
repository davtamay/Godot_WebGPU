# slim-web

Builds a web engine with only the parts one game uses, through the engine's own
build profile (`misc/webgpu_scripts/build-web-profiled.sh`, patches 156/309/389/398).

- `coolguy.build`: profile the editor detected from the CoolGuy project.
- `mip-bias.patch`: the one engine change that is not on `webgpu-stack`.
- `webgpu-without-webgl.patch`: lets a WebGPU build leave WebGL out; `opengl3=no` did not compile.
- `.github/workflows/slim-web.yml`: checks out `webgpu-stack` at a fixed commit and
  builds three sizes of the same engine.

This branch shares no history with `webgpu-stack` and is not meant to be merged.
