#!/usr/bin/env bash
#
# Local gate runner for the WebGPU stack.
#
# CI can prove the patches still apply and still compile. It cannot prove the
# engine still renders: the shader bake needs tint, the pixel probe needs a
# real GPU, and the boot check needs Chrome. This script runs that half - the
# half that decides whether a rebase is safe to promote - and prints one
# pass/fail table at the end.
#
# Usage:
#   bash misc/webgpu_scripts/run-local-gates.sh [options]
#
#   --skip-build     reuse the binaries in bin/ (they must already match HEAD)
#   --quick          skip the nothreads template (halves build time; the
#                    threaded template covers the driver, bake and boot paths)
#   --forward-plus   additionally bake and boot the clustered renderer, which
#                    is the only way the Forward+ shader family gets exercised
#   --no-install     do not copy the built templates into the export template
#                    directory
#
# Everything is written under $GODOT_WEBGPU_TESTBED/gate-logs, which is outside
# the system temp directory on purpose: temp gets cleaned mid-session and takes
# the evidence with it.
#
# Configuration (all optional):
#   GODOT_WEBGPU_TESTBED   default C:/tmp/godot-webgpu-testbed
#   EMSDK_ROOT             default C:/Users/davta/emsdk
#   GODOT_TINT_PATH        must be set (or tint must sit beside the editor)

set -uo pipefail

# The gates test the baking, so they do not take shaders from earlier exports.
export GODOT_WEBGPU_NO_BAKE_CACHE=1

SKIP_BUILD=0
QUICK=0
FORWARD_PLUS=0
NO_INSTALL=0
for arg in "$@"; do
	case "$arg" in
		--skip-build) SKIP_BUILD=1 ;;
		--quick) QUICK=1 ;;
		--forward-plus) FORWARD_PLUS=1 ;;
		--no-install) NO_INSTALL=1 ;;
		-h|--help) sed -n '2,30p' "$0"; exit 0 ;;
		*) echo "unknown option: $arg (try --help)" >&2; exit 2 ;;
	esac
done

REPO=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "not inside a git repository" >&2; exit 2; }
cd "$REPO" || exit 2

TESTBED=${GODOT_WEBGPU_TESTBED:-C:/tmp/godot-webgpu-testbed}
EMSDK_ROOT=${EMSDK_ROOT:-C:/Users/davta/emsdk}

# node is not always on PATH (fresh machines); fall back to the emsdk copy,
# which the web builds require anyway.
NODE=$(command -v node || ls -d "$EMSDK_ROOT"/node/*/bin/node.exe 2>/dev/null | head -1)
[ -n "$NODE" ] || { echo "node not found on PATH or under $EMSDK_ROOT" >&2; exit 1; }
LOGDIR="$TESTBED/gate-logs"
BAKETEST="$TESTBED/baketest"
OUTDIR="$TESTBED/gate_out"
EDITOR_EXE="$REPO/bin/godot.windows.editor.x86_64.console.exe"

mkdir -p "$LOGDIR" || exit 2

HEAD_FULL=$(git rev-parse HEAD)
HEAD_SHORT=$(git rev-parse --short=9 HEAD)

# ---------------------------------------------------------------- reporting --
RESULTS=()
FAILED=0

pass() { RESULTS+=("PASS|$1|${2:-}"); printf '  \033[32mPASS\033[0m  %s %s\n' "$1" "${2:-}"; }
fail() { RESULTS+=("FAIL|$1|${2:-}"); FAILED=1; printf '  \033[31mFAIL\033[0m  %s %s\n' "$1" "${2:-}"; }
skip() { RESULTS+=("SKIP|$1|${2:-}"); printf '  ----  %s %s\n' "$1" "${2:-}"; }
phase() { printf '\n\033[1m== %s\033[0m\n' "$1"; }

# ---------------------------------------------------------------- preflight --
phase "Preflight"

BRANCH=$(git rev-parse --abbrev-ref HEAD)
echo "  repo     $REPO"
echo "  branch   $BRANCH @ $HEAD_SHORT"
echo "  patches  $(git log --oneline upstream/master..HEAD 2>/dev/null | wc -l) on $(git log --oneline -1 "$(git merge-base HEAD upstream/master 2>/dev/null)" 2>/dev/null | cut -c1-60)"
echo "  logs     $LOGDIR"

if ! git diff --quiet || ! git diff --cached --quiet; then
	echo "  note     working tree is dirty; binaries still carry HEAD's version hash, so gates remain valid:"
	git status --short | sed 's/^/           /'
fi

# The editor executable is held open by a running game or editor, and the link
# step then fails with "Access is denied" - a failure that looks like a build
# error and has cost this project several cycles.
# Runtime-only gates do not link or replace the editor binary. Other Godot
# worktrees may be active while this isolated testbed validates built outputs.
if [ "$SKIP_BUILD" = 0 ] && tasklist //FI "IMAGENAME eq godot*" 2>/dev/null | grep -qi "^godot"; then
	echo
	echo "  A Godot process is running and will hold bin/*.exe open, breaking the link step." >&2
	echo "  Close the editor (or: taskkill //F //IM godot.windows.editor.x86_64.exe) and re-run." >&2
	exit 1
fi

if ! bash misc/webgpu_scripts/check-stack.sh; then
	fail "check-stack"
	echo "Stack integrity failed - stopping before spending build time." >&2
	exit 1
fi
pass "check-stack"

# -------------------------------------------------------------------- build --
build_editor() {
	local log="$LOGDIR/build-editor.log"
	echo "  building editor (log: $log)"
	if scons platform=windows target=editor accesskit=no d3d12=no > "$log" 2>&1; then
		pass "build editor" "($(grep -a 'Time elapsed' "$log" | tail -1 | sed 's/.*: //'))"
	else
		fail "build editor" "see $log"
		tail -20 "$log" >&2
		return 1
	fi
}

# The web build needs the emsdk environment. It is set explicitly rather than
# through emsdk_env.bat: MSYS mangles the PATH that script exports. Use full
# Closure for both the loader and Emscripten runtime. Compact inlining keeps
# every feature; LTO is explicit because it increased Brotli size in this build.
build_web() {
	local threads=$1 label=$2
	local log="$LOGDIR/build-web-$label.log"
	local ps1="$LOGDIR/build-web-$label.ps1"
	local node py
	node=$(ls -d "$EMSDK_ROOT"/node/*/bin/node.exe 2>/dev/null | head -1)
	py=$(ls -d "$EMSDK_ROOT"/python/*/python.exe 2>/dev/null | head -1)
	if [ -z "$node" ] || [ -z "$py" ]; then
		fail "build web ($label)" "emsdk not found under $EMSDK_ROOT"
		return 1
	fi

	cat > "$ps1" <<-PS
		\$env:EMSDK = "$EMSDK_ROOT"
		\$env:EMSDK_NODE = "$node"
		\$env:EMSDK_PYTHON = "$py"
		\$env:PATH = "$EMSDK_ROOT;$EMSDK_ROOT/upstream/emscripten;$(dirname "$node");" + \$env:PATH
		Set-Location "$REPO"
		scons platform=web target=template_release threads=$threads webgpu=yes use_closure_compiler=yes production=yes optimize=size_extra lto=none
		exit \$LASTEXITCODE
	PS

	echo "  building web template ($label) (log: $log)"
	if powershell -NoProfile -ExecutionPolicy Bypass -File "$ps1" > "$log" 2>&1; then
		pass "build web ($label)" "($(grep -a 'Time elapsed' "$log" | tail -1 | sed 's/.*: //'))"
	else
		fail "build web ($label)" "see $log"
		tail -20 "$log" >&2
		return 1
	fi
}

phase "Build"
if [ "$SKIP_BUILD" = 1 ]; then
	skip "build" "(--skip-build)"
else
	# Strictly serial: SCons shares one signature database and one set of
	# generated files across invocations, and concurrent builds corrupt both
	# in ways that survive later serial rebuilds.
	build_editor || { echo "stopping: nothing downstream is meaningful without the editor" >&2; exit 1; }
	build_web yes threaded || exit 1
	if [ "$QUICK" = 1 ]; then
		skip "build web (nothreads)" "(--quick)"
	else
		build_web no nothreads || exit 1
	fi
fi

# ------------------------------------------------------- version-hash pairing --
# ShaderRD salts the shader cache key with the commit hash, so an editor and a
# template built at different commits produce a bake the runtime cannot find:
# a black page and thousands of "missing from the baked shader cache" errors
# that look like a rendering bug. Check it before trusting any gate below.
phase "Version-hash pairing"
check_hash() {
	local file=$1 label=$2
	[ -f "$file" ] || { fail "hash $label" "missing $file"; return 1; }
	if python -c "import sys; sys.exit(0 if sys.argv[1].encode() in open(sys.argv[2],'rb').read() else 1)" "$HEAD_FULL" "$file"; then
		pass "hash $label" "= $HEAD_SHORT"
	else
		fail "hash $label" "does not embed $HEAD_SHORT - rebuild it"
	fi
}
check_hash "$REPO/bin/godot.windows.editor.x86_64.exe" "editor"
check_hash "$REPO/bin/godot.web.template_release.wasm32.wasm" "threaded"
[ "$QUICK" = 1 ] || check_hash "$REPO/bin/godot.web.template_release.wasm32.nothreads.wasm" "nothreads"

# -------------------------------------------------------------------- probes --
# The harness picks the first *.wrapped.js it finds in the directory it is
# given, so each variant is staged alone.
stage_probe_bin() {
	local prefix=$1 dir=$2
	rm -rf "$dir" && mkdir -p "$dir" || return 1
	cp "$REPO/bin/$prefix.wrapped.js" "$REPO/bin/$prefix.wasm" "$dir/" || return 1
}

run_probe() {
	local dir=$1 label=$2
	local log="$LOGDIR/probe-$label.log"
	# Run from the testbed: the harness resolves playwright through the
	# package.json of the current working directory.
	if ( cd "$TESTBED" && PROBE_REQUIRE_PIXELS=1 PROBE_CHANNEL=chrome \
		"$NODE" "$REPO/misc/webgpu_scripts/loader-smoke.mjs" "$dir" probe ) > "$log" 2>&1; then
		pass "strict probe ($label)" "$(grep -ao 'corner=\[[^]]*\]' "$log" | head -1)"
	else
		fail "strict probe ($label)" "see $log"
		tail -6 "$log" >&2
	fi
}

phase "Driver probes"
if stage_probe_bin godot.web.template_release.wasm32 "$LOGDIR/probebin-threaded"; then
	run_probe "$LOGDIR/probebin-threaded" threaded
else
	fail "strict probe (threaded)" "could not stage artifacts"
fi
if [ "$QUICK" = 1 ]; then
	skip "strict probe (nothreads)" "(--quick)"
elif stage_probe_bin godot.web.template_release.wasm32.nothreads "$LOGDIR/probebin-nothreads"; then
	run_probe "$LOGDIR/probebin-nothreads" nothreads
else
	fail "strict probe (nothreads)" "could not stage artifacts"
fi

# Independently check loader sources, including when --skip-build is used.
# This check alone does not prove the Emscripten runtime was Closure-built.
phase "Closure"
CLOSURE_CLI="${EMSDK:-$HOME/emsdk}/upstream/emscripten/node_modules/google-closure-compiler/cli.js"
if [ -f "$CLOSURE_CLI" ]; then
	CLOSURE_LOG="$LOGDIR/closure.log"
	if "$NODE" "$CLOSURE_CLI" --compilation_level ADVANCED_OPTIMIZATIONS --extra_annotation_name header --extra_annotation_name callback --jscomp_error='*' 			--externs "$REPO/platform/web/js/engine/engine.externs.js" 			--js "$REPO/platform/web/js/engine/features.js" 			--js "$REPO/platform/web/js/engine/preloader.js" 			--js "$REPO/platform/web/js/engine/pipeline_pack.js" --js "$REPO/platform/web/js/engine/startup.js" --js "$REPO/platform/web/js/engine/background_download.js" 			--js "$REPO/platform/web/js/engine/config.js" 			--js "$REPO/platform/web/js/engine/engine.js" 			--js_output_file "$LOGDIR/closure-engine.js" > "$CLOSURE_LOG" 2>&1; then
		pass "closure" "(loader sources)"
	else
		fail "closure" "see $CLOSURE_LOG"
		tail -8 "$CLOSURE_LOG" >&2
	fi
else
	skip "closure" "compiler not found beside emsdk - CI is then the only check"
fi

phase "Pipeline pack recording"
if "$NODE" misc/webgpu_scripts/test-pipeline-pack.mjs > "$LOGDIR/pipeline-pack.log" 2>&1; then
	pass "pipeline pack recording"
else
	fail "pipeline pack recording" "see $LOGDIR/pipeline-pack.log"
fi

phase "Startup preparation"
for test in test-pipeline-preparation test-webgpu-startup test-split-engine test-preloader-stream; do
	if "$NODE" "misc/webgpu_scripts/$test.mjs" > "$LOGDIR/$test.log" 2>&1; then
		pass "$test"
	else
		fail "$test" "see $LOGDIR/$test.log"
	fi
done
if python misc/webgpu_scripts/test-prepare-startup.py > "$LOGDIR/prepare-startup.log" 2>&1; then
	pass "automatic startup tooling"
else
	fail "automatic startup tooling" "see $LOGDIR/prepare-startup.log"
fi
if python misc/webgpu_scripts/test-stage-benchmark.py > "$LOGDIR/stage-benchmark.log" 2>&1 && "$NODE" --check misc/webgpu_scripts/capture-benchmark.mjs >> "$LOGDIR/stage-benchmark.log" 2>&1; then
	pass "benchmark staging provenance"
else
	fail "benchmark staging provenance" "see $LOGDIR/stage-benchmark.log"
fi
if python misc/webgpu_scripts/test-partition-content.py > "$LOGDIR/content-streaming.log" 2>&1 && python misc/webgpu_scripts/test-stream-builder.py >> "$LOGDIR/content-streaming.log" 2>&1 && python misc/webgpu_scripts/test-stream-world.py "$EDITOR_EXE" >> "$LOGDIR/content-streaming.log" 2>&1 && "$NODE" misc/webgpu_scripts/test-content-store.cjs >> "$LOGDIR/content-streaming.log" 2>&1; then
	pass "content transport and partition"
else
	fail "content transport and partition" "see $LOGDIR/content-streaming.log"
fi
if "$NODE" misc/webgpu_scripts/test-content-bootstrap.mjs "$TESTBED" > "$LOGDIR/content-bootstrap.log" 2>&1; then
	pass "content startup cache"
else
	fail "content startup cache" "see $LOGDIR/content-bootstrap.log"
fi

phase "Idle audio lifecycle"
if "$NODE" misc/webgpu_scripts/test-audio-idle.mjs > "$LOGDIR/audio-idle.log" 2>&1; then
	pass "idle audio lifecycle"
else
	fail "idle audio lifecycle" "see $LOGDIR/audio-idle.log"
fi

phase "Direct audio output"
if "$NODE" misc/webgpu_scripts/test-audio-worklet-direct.mjs > "$LOGDIR/audio-direct.log" 2>&1; then
	pass "direct audio output"
else
	fail "direct audio output" "see $LOGDIR/audio-direct.log"
fi

phase "Audio transport"
if "$NODE" misc/webgpu_scripts/test-audio-worklet-transport.mjs > "$LOGDIR/audio-transport.log" 2>&1; then
	pass "audio transport"
else
	fail "audio transport" "see $LOGDIR/audio-transport.log"
fi

phase "Loader smoke"
if ( cd "$TESTBED" && "$NODE" "$REPO/misc/webgpu_scripts/test-wasm-recovery.mjs" "$LOGDIR/wasm-recovery.json" ) > "$LOGDIR/wasm-recovery.log" 2>&1; then
	pass "WASM body recovery"
else
	fail "WASM body recovery" "see $LOGDIR/wasm-recovery.log"
fi
if ( cd "$TESTBED" && "$NODE" "$REPO/misc/webgpu_scripts/test-streamed-pack.mjs" ) > "$LOGDIR/streamed-pack.log" 2>&1; then
	pass "early start"
else
	fail "early start" "see $LOGDIR/streamed-pack.log"
fi
if ( cd "$TESTBED" && "$NODE" "$REPO/misc/webgpu_scripts/pipeline-pack-smoke.mjs" ) > "$LOGDIR/pipeline-pack-smoke.log" 2>&1; then
	pass "pipeline pack replay"
else
	fail "pipeline pack replay" "see $LOGDIR/pipeline-pack-smoke.log"
fi
LOADER_LOG="$LOGDIR/loader-smoke.log"
if ( cd "$TESTBED" && "$NODE" "$REPO/misc/webgpu_scripts/loader-smoke.mjs" "$LOGDIR/probebin-threaded" ) > "$LOADER_LOG" 2>&1; then
	pass "loader smoke" "(off/on/xr)"
else
	fail "loader smoke" "see $LOADER_LOG"
	tail -8 "$LOADER_LOG" >&2
fi

# Every other drive injects at the XR tracker level, above the JS glue, so this
# is the one check of the glue short of a headset. GL path only: see the harness.
phase "WebXR glue"
IWER_PATH="$TESTBED/vendor/iwer-2.7.0/iwer.min.js"
if [ -f "$IWER_PATH" ]; then
	GLUE_DIR="$LOGDIR/glue"
	GLUE_FIXTURE="$REPO/misc/webgpu_scripts/webxr_fixture"
	GLUE_LOG="$LOGDIR/glue-smoke.log"
	rm -rf "$GLUE_DIR" && mkdir -p "$GLUE_DIR/template"
	unzip -q -o "$REPO/bin/godot.web.template_release.wasm32.zip" -d "$GLUE_DIR/template"
	if ! "$EDITOR_EXE" --headless --path "$GLUE_FIXTURE" --import > "$GLUE_DIR/pack.log" 2>&1; then
		fail "webxr fixture import" "see $GLUE_DIR/pack.log"
		tail -8 "$GLUE_DIR/pack.log" >&2
	elif ! "$EDITOR_EXE" --headless --path "$GLUE_FIXTURE" --export-pack Web "$GLUE_DIR/glue.pck" >> "$GLUE_DIR/pack.log" 2>&1; then
		fail "webxr fixture pack" "see $GLUE_DIR/pack.log"
		tail -8 "$GLUE_DIR/pack.log" >&2
	elif ( cd "$TESTBED" && IWER_JS="$(cygpath -m "$IWER_PATH")" "$NODE" "$REPO/misc/webgpu_scripts/glue-smoke.mjs" "$GLUE_DIR/template" "$GLUE_DIR/glue.pck" ) > "$GLUE_LOG" 2>&1; then
		pass "webxr glue" "($(tail -1 "$GLUE_LOG"))"
	else
		fail "webxr glue" "see $GLUE_LOG"
		tail -8 "$GLUE_LOG" >&2
	fi
else
	skip "webxr glue" "no vendored IWER at $IWER_PATH - CI is then the only check"
fi

# --------------------------------------------------------- bake, export, boot --
# The shader baker only runs under a real RenderingDevice renderer, so the
# export must NOT be headless. The export customization cache is keyed on a
# configuration hash that does not include engine changes, so it happily
# reuses shaders baked by an older build unless it is cleared first. And the
# target folder must exist before the exporter launches, not during.
export_and_boot() {
	local method=$1 label=$2
	local elog="$LOGDIR/export-$label.log"
	local png="$LOGDIR/boot-$label.png"

	rm -rf "$BAKETEST/.godot/exported" "$BAKETEST/.godot/shader_cache"
	rm -rf "$OUTDIR" && mkdir -p "$OUTDIR" || { fail "export ($label)" "cannot create $OUTDIR"; return 1; }

	if ! "$EDITOR_EXE" --path "$BAKETEST" --export-release "Web" "$OUTDIR/index.html" \
		--rendering-method "$method" --rendering-driver vulkan --verbose > "$elog" 2>&1; then
		fail "export ($label)" "see $elog"
		return 1
	fi
	if [ ! -f "$OUTDIR/index.pck" ]; then
		fail "export ($label)" "no pck produced; see $elog"
		return 1
	fi
	local excl
	excl=$(grep -aco "excluding shader" "$elog")
	pass "export ($label)" "($excl shader variants excluded)"
	grep -ao "excluding shader '[A-Za-z]*'" "$elog" | sort | uniq -c | sort -rn | sed 's/^/           /'

	# Give the page long enough to finish warming pipelines up. Screenshotting
	# too early catches the clustered renderer mid-warm-up and reports a frame
	# rate an order of magnitude below its settled one - a reading that looks
	# exactly like a performance regression and is not one.
	local blog="$png.stream.log"
	( cd "$TESTBED" && "$NODE" boot-noflag.mjs "$OUTDIR" "$png" "${BOOT_WAIT_MS:-40000}" ) > "$LOGDIR/boot-$label.log" 2>&1
	if [ ! -f "$blog" ]; then
		fail "boot ($label)" "harness produced no console log"
		return 1
	fi

	# The harness always exits 0, so the verdict comes from the console log.
	local pageerrs invalid warns unknown
	pageerrs=$(grep -ac '^\[pageerror\]' "$blog")
	invalid=$(grep -ac 'Invalid CommandBuffer' "$blog")
	warns=$(grep -ac '^\[warning\]' "$blog")

	# Current complete bakes must boot without engine or browser console errors.
	# Null shaders are failures too: do not hide regressions behind historical
	# exclusions from earlier, incomplete shader coverage.
	unknown=$(grep -ac '^\[error\]' "$blog")

	if ! grep -aq "custom_build.$HEAD_SHORT" "$blog"; then
		fail "boot ($label)" "booted binary reports a different commit than HEAD"
		grep -am1 'Godot Engine v' "$blog" >&2
		return 1
	fi
	if [ "$unknown" != 0 ] || [ "$pageerrs" != 0 ] || [ "$invalid" != 0 ]; then
		# Invalid CommandBuffer is the one that matters most: it means whole
		# frames are discarded, which renders as a black page with no errors.
		fail "boot ($label)" "unexpected-errors=$unknown pageerrors=$pageerrs invalid-command-buffers=$invalid (log: $blog)"
		grep -a '^\[error\]' "$blog" | head -5 | sed 's/^/           /' >&2
		return 1
	fi
	pass "boot ($label)" "clean (zero console errors, $warns warnings, shot: $png)"

	# A runtime settings change: the test project's ?msaaflip=N switches MSAA
	# N seconds after load and back N seconds later, so every scene material
	# needs pipelines for a new render target format. Desktop never loses the
	# device here; an Adreno phone does when a large pipeline compiles
	# synchronously while background compiles run, so the driver's warning
	# for exactly that is the verdict.
	local fpng="$LOGDIR/boot-$label-msaaflip.png"
	local flog="$fpng.stream.log"
	( cd "$TESTBED" && BOOT_QUERY="?msaaflip=${MSAAFLIP_S:-15}" "$NODE" boot-noflag.mjs "$OUTDIR" "$fpng" "${MSAAFLIP_WAIT_MS:-45000}" ) > "$LOGDIR/boot-$label-msaaflip.log" 2>&1
	if [ ! -f "$flog" ]; then
		fail "msaa switch ($label)" "harness produced no console log"
		return 1
	fi
	local flips syncs ferrs finvalid
	flips=$(grep -ac 'msaaflip: msaa_3d' "$flog")
	syncs=$(grep -ac 'compiled synchronously while' "$flog")
	ferrs=$(grep -a '^\[error\]' "$flog" | grep -vc 'compiled synchronously while')
	finvalid=$(grep -ac 'Invalid CommandBuffer' "$flog")
	if [ "$flips" != 2 ]; then
		fail "msaa switch ($label)" "the test project switched MSAA $flips time(s), expected 2 (log: $flog)"
		return 1
	fi
	if [ "$syncs" != 0 ] || [ "$ferrs" != 0 ] || [ "$finvalid" != 0 ]; then
		fail "msaa switch ($label)" "sync-compiles-during-background=$syncs errors=$ferrs invalid-command-buffers=$finvalid (log: $flog)"
		grep -a 'compiled synchronously while\|^\[error\]' "$flog" | head -5 | sed 's/^/           /' >&2
		return 1
	fi
	pass "msaa switch ($label)" "2 runtime switches, no synchronous compile during background compiles"

	# A player's first visit: an empty browser pipeline cache, with the
	# recorded pipeline list and without one. A scene pipeline compiled
	# synchronously next to background compiles is what freezes or loses
	# the device on some phones, so none may appear either way.
	local clog="$LOGDIR/cold-visit-$label.log"
	if ( cd "$TESTBED" && "$NODE" "$REPO/misc/webgpu_scripts/cold-visit.mjs" "$OUTDIR" "${COLD_VISIT_S:-25}" ) > "$clog" 2>&1; then
		pass "cold visit ($label)" "$(grep -a '^cold visit' "$clog" | sed 's/ synchronous pipeline creates during background compiles/ sync/; s/ {.*//' | paste -sd ';' -)"
	else
		fail "cold visit ($label)" "(log: $clog)"
		grep -a '^cold visit\|^  ' "$clog" | head -6 | sed 's/^/           /' >&2
		return 1
	fi
}

phase "Bake, export and boot"
export_and_boot mobile mobile

# One warm frame of the mobile export, graded by WebGPU Inspector's own rules:
# nothing created mid-frame, no fragmented buffer writes, few submits. A copy of
# the inspector lives outside the repo, like IWER.
WGI_DIR="${WEBGPU_INSPECTOR_DIR:-$TESTBED/vendor/webgpu_inspector-afc6bbe}"
if [ -f "$WGI_DIR/webgpu_inspector.js" ]; then
	HYGIENE_LOG="$LOGDIR/frame-hygiene.log"
	if ( cd "$TESTBED" && WGI_DIR="$(cygpath -m "$WGI_DIR")" "$NODE" "$REPO/misc/webgpu_scripts/frame-hygiene.mjs" "$OUTDIR" ) > "$HYGIENE_LOG" 2>&1; then
		pass "frame hygiene" "($(tail -1 "$HYGIENE_LOG"))"
	else
		fail "frame hygiene" "see $HYGIENE_LOG"
		tail -4 "$HYGIENE_LOG" >&2
	fi
else
	skip "frame hygiene" "no WebGPU Inspector copy at $WGI_DIR"
fi

# The device check: fixed rendering cases whose sampled pixels must match
# reference colours rendered natively (desktop Vulkan), plus numeric checks
# with exact answers. It runs on the single-threaded template, the one a
# phone or headset gets without cross-origin isolation, from a staged copy so
# the fixture in the repo never gains a .godot folder or a template path.
DEVCHECK_TEMPLATE="$REPO/bin/godot.web.template_release.wasm32.nothreads.zip"
if [ "$QUICK" = 1 ]; then
	skip "device check" "(--quick builds no single-threaded template)"
elif [ ! -f "$DEVCHECK_TEMPLATE" ]; then
	fail "device check" "missing $DEVCHECK_TEMPLATE"
else
	DEVCHECK_PROJECT="$LOGDIR/devcheck_project"
	DEVCHECK_OUT="$TESTBED/devcheck_gate_out"
	DEVCHECK_LOG="$LOGDIR/device-check.log"
	rm -rf "$DEVCHECK_PROJECT" "$DEVCHECK_OUT"
	mkdir -p "$DEVCHECK_OUT"
	cp -r "$REPO/misc/webgpu_scripts/devcheck_fixture" "$DEVCHECK_PROJECT"
	rm -rf "$DEVCHECK_PROJECT/.godot"
	sed -i "s#^custom_template/release=.*#custom_template/release=\"$(cygpath -m "$DEVCHECK_TEMPLATE")\"#" "$DEVCHECK_PROJECT/export_presets.cfg"
	"$EDITOR_EXE" --headless --path "$DEVCHECK_PROJECT" --import > "$LOGDIR/devcheck-import.log" 2>&1
	if ! "$EDITOR_EXE" --path "$DEVCHECK_PROJECT" --export-release "Web" "$DEVCHECK_OUT/index.html" 		--rendering-method mobile --rendering-driver vulkan > "$LOGDIR/devcheck-export.log" 2>&1 || [ ! -f "$DEVCHECK_OUT/index.pck" ]; then
		fail "device check" "export failed; see $LOGDIR/devcheck-export.log"
	else
		cp "$DEVCHECK_PROJECT/devcheck.js" "$DEVCHECK_PROJECT/golden.json" "$DEVCHECK_OUT/"
		if ( cd "$TESTBED" && "$NODE" "$REPO/misc/webgpu_scripts/device-check.mjs" "$DEVCHECK_OUT" "$LOGDIR/device-check.png" ) > "$DEVCHECK_LOG" 2>&1; then
			pass "device check" "($(tail -1 "$DEVCHECK_LOG" | sed 's/^device-check: OK (//; s/)$//'))"
		else
			fail "device check" "see $DEVCHECK_LOG"
			grep -aE '^(FAIL|console:|device-check:)' "$DEVCHECK_LOG" | head -8 | sed 's/^/           /' >&2
		fi
	fi
fi

# The WebGL fallback: scene shaders compiled in parallel must give the same
# frames as one at a time, from the first frame on.
GLF_PROJECT="$LOGDIR/webgl_fallback_project"
GLF_OUT="$TESTBED/webgl_fallback_gate_out"
GLF_LOG="$LOGDIR/webgl-fallback.log"
rm -rf "$GLF_PROJECT" "$GLF_OUT"
mkdir -p "$GLF_OUT"
cp -r "$REPO/misc/webgpu_scripts/webgl_fallback_fixture" "$GLF_PROJECT"
rm -rf "$GLF_PROJECT/.godot"
sed -i "s#^custom_template/release=.*#custom_template/release=\"$(cygpath -m "$REPO/bin/godot.web.template_release.wasm32.zip")\"#; s#^variant/thread_support=.*#variant/thread_support=true#" "$GLF_PROJECT/export_presets.cfg"
"$EDITOR_EXE" --headless --path "$GLF_PROJECT" --import > "$LOGDIR/webgl-fallback-import.log" 2>&1
if ! "$EDITOR_EXE" --headless --path "$GLF_PROJECT" --export-release "Web" "$GLF_OUT/index.html" > "$LOGDIR/webgl-fallback-export.log" 2>&1 || [ ! -f "$GLF_OUT/index.pck" ]; then
	fail "WebGL fallback" "export failed; see $LOGDIR/webgl-fallback-export.log"
elif ( cd "$TESTBED" && "$NODE" "$REPO/misc/webgpu_scripts/webgl-fallback-smoke.mjs" "$GLF_OUT" ) > "$GLF_LOG" 2>&1; then
	pass "WebGL fallback" "($(tail -1 "$GLF_LOG" | sed 's/^webgl-fallback-smoke: OK (//; s/)$//'))"
else
	fail "WebGL fallback" "see $GLF_LOG"
fi

if [ "$FORWARD_PLUS" = 1 ]; then
	# Forward+ shaders are only instantiated when the editor itself runs the
	# clustered renderer, so the project has to be flipped for the bake. The
	# trap guarantees the flip is undone even if a gate fails or the run is
	# interrupted.
	CFG="$BAKETEST/project.godot"
	cp "$CFG" "$CFG.gate-backup" || exit 1
	restore_cfg() { [ -f "$CFG.gate-backup" ] && mv -f "$CFG.gate-backup" "$CFG"; }
	trap restore_cfg EXIT INT TERM
	python - "$CFG" <<-'PY'
		import io, sys
		p = sys.argv[1]
		s = io.open(p, encoding="utf-8").read()
		s = s.replace('renderer/rendering_method="mobile"', 'renderer/rendering_method="forward_plus"')
		s = s.replace('renderer/rendering_method.web="mobile"', 'renderer/rendering_method.web="forward_plus"')
		io.open(p, "w", encoding="utf-8", newline="").write(s)
	PY
	export_and_boot forward_plus forward-plus
	restore_cfg
	trap - EXIT INT TERM
	if grep -q 'rendering_method="mobile"' "$CFG"; then
		pass "restore baketest config"
	else
		fail "restore baketest config" "$CFG is still flipped - fix before exporting anything else"
	fi
fi

# ----------------------------------------------------------------- install --
phase "Install export templates"
if [ "$NO_INSTALL" = 1 ]; then
	skip "install templates" "(--no-install)"
elif [ "$FAILED" = 1 ]; then
	skip "install templates" "(gates failed - not installing a build that did not pass)"
else
	VERSION=$(python -c "
import runpy
v = runpy.run_path('version.py')
print('%s.%s.%s' % (v['major'], v['minor'], v['status']))
" 2>/dev/null)
	TPL_DIR="${APPDATA:-$HOME/AppData/Roaming}/Godot/export_templates/$VERSION"
	# Upstream's first beta or rc build has no folder yet.
	if mkdir -p "$TPL_DIR"; then
		cp "$REPO/bin/godot.web.template_release.wasm32.zip" "$TPL_DIR/web_release.zip" &&
		{ [ "$QUICK" = 1 ] || cp "$REPO/bin/godot.web.template_release.wasm32.nothreads.zip" "$TPL_DIR/web_nothreads_release.zip"; } &&
			pass "install templates" "-> $TPL_DIR" || fail "install templates" "copy failed"
	else
		fail "install templates" "cannot create: $TPL_DIR"
	fi
fi

# ----------------------------------------------------------------- summary --
phase "Summary"
printf '%s\n' "${RESULTS[@]}" | awk -F'|' '{ printf "  %-5s %-28s %s\n", $1, $2, $3 }'
echo
if [ "$FAILED" = 1 ]; then
	echo "  RESULT: FAILED - do not promote this base. Logs in $LOGDIR"
	exit 1
fi
echo "  RESULT: all gates green at $HEAD_SHORT - safe to promote and push."
exit 0
