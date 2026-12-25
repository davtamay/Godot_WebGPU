#!/usr/bin/env bash
# Build the module that compiles shaders at run time. The same sources and
# tools give the same bytes in any folder; its hash is the module's version.
#
#   bash misc/webgpu_scripts/shader_module/build.sh <work_dir> [-Oz|-O2|-O3]
#
# Needs emcc (the version web-baseline.yml pins), cmake, ninja, python3, curl
# and brotli. To put the result into export templates: package.py.
# Sources land in <work_dir>/src, the module in <work_dir>/build<opt>.
set -euo pipefail

WORK=$(mkdir -p "${1:?usage: build.sh <work_dir> [-Oz|-O2|-O3]}" && cd "$1" && pwd)
OPT=${2:--Oz}
HERE=$(cd "$(dirname "$0")" && pwd)

# Tint from the tag the exporter's translator is built from (tint-builder.yml);
# the two SPIRV-* commits are the ones that tag's DEPS names. Move them together.
DAWN=v20261113.214538
SPIRV_TOOLS=4772069f41ab84482c732dc73d35ec455494d0a3
SPIRV_HEADERS=6efe5ae6b7c6ad29da3f2cc3f164b9c3d72b78b1
ABSL=20250814.1

fetch() { # <directory> <repository> <ref>
	local stamp="$WORK/src/$1/.fetched-$(basename "$3")"
	[ -f "$stamp" ] && return
	rm -rf "${WORK:?}/src/$1"
	mkdir -p "$WORK/src/$1"
	curl -sSfL "https://codeload.github.com/$2/tar.gz/$3" | tar xz --strip-components=1 -C "$WORK/src/$1"
	touch "$stamp"
}
fetch dawn google/dawn "refs/tags/$DAWN"
fetch spirv-tools KhronosGroup/SPIRV-Tools "$SPIRV_TOOLS"
fetch spirv-headers KhronosGroup/SPIRV-Headers "$SPIRV_HEADERS"
fetch abseil abseil/abseil-cpp "refs/tags/$ABSL"

BUILD="$WORK/build$OPT"
emcmake cmake -S "$HERE" -B "$BUILD" -G Ninja "-DOPT=$OPT" "-DDAWN_DIR=$WORK/src/dawn" \
	"-DSPIRV_TOOLS_DIR=$WORK/src/spirv-tools" "-DSPIRV_HEADERS_DIR=$WORK/src/spirv-headers" "-DABSL_DIR=$WORK/src/abseil"
ninja -C "$BUILD" godot_shader_module
python3 "$HERE/package.py" stamp "$BUILD"
for file in "$BUILD"/godot_shader_module.{wasm,js}; do
	printf '%-28s %9d bytes  brotli-11 %8d\n' "$(basename "$file")" "$(wc -c < "$file")" "$(brotli -q 11 -w 24 -c "$file" | wc -c)"
done
