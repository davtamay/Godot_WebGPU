#!/usr/bin/env bash
# Export the phone check: a page that times how long a material whose shader
# the export lacks takes to appear in a running game, and what it does to the
# frame rate.
#
#   build.sh <editor> <release_template.zip|installed> <output_dir>
#
# Needs GODOT_TINT_PATH, and the shader module next to the editor or in
# GODOT_SHADER_MODULE_PATH (see ../shader_module/build.sh). "installed"
# takes the editor's own export templates. A threaded template needs THREADS=true,
# a debug one BUILD=debug. play.mjs checks the export without a phone. To run it on a phone connected by USB:
#
#   python ../serve.py <output_dir>
#   adb reverse tcp:8060 tcp:8060      # then open http://localhost:8060
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EDITOR="$(realpath "$1")" TEMPLATE=
[[ "$2" == installed ]] || TEMPLATE="$(realpath "$2")"
mkdir -p "$3"
OUT="$(realpath "$3")"
PROJECT="$(mktemp -d)"
trap 'rm -rf "$PROJECT"' EXIT
cp -r "$HERE"/{project.godot,main.gd,main.tscn,page.html,addons} "$PROJECT"
cat > "$PROJECT/export_presets.cfg" <<PRESET
[preset.0]

name="Web"
platform="Web"
runnable=true
export_filter="all_resources"
include_filter=""
exclude_filter="addons/*"

[preset.0.options]

custom_template/debug="$TEMPLATE"
custom_template/release="$TEMPLATE"
variant/extensions_support=false
variant/thread_support=${THREADS:-false}
vram_texture_compression/for_desktop=false
vram_texture_compression/for_mobile=false
shader_baker/enabled=true
shader_baker/missing_shaders=1
html/custom_html_shell="res://page.html"
html/canvas_resize_policy=2
PRESET
"$EDITOR" --path "$PROJECT" --rendering-method mobile --audio-driver Dummy --rendering-driver vulkan "--export-${BUILD:-release}" Web "$OUT/index.html"
[[ -f "$OUT/index.shader_module.wasm" ]] || { echo "The export has no shader module; see the warning above." >&2; exit 1; }
