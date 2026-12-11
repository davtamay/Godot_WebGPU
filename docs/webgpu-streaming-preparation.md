# Streaming preparation and shader delivery

## Shader layout lifetime

Uniform sets can be shared across shader variants and outlive an individual
variant. The WebGPU driver tracks which sets cache each layout and removes those
entries before releasing the layout's native handle. This prevents a recycled
handle from selecting a bind group created for a different layout. It also
clears the last-layout shortcut and unregisters users when a set or push-constant
ring cache is cleared, without keeping retired layouts alive.

`python misc/webgpu_scripts/test-uniform-set-lifetime.py` compiles the actual
cache helper bodies against deterministic handle and release-count fixtures.
Run real browser workload switches and return cycles as well: the fixture does
not exercise WebGPU command validation or asynchronous rendering.

## Shader delivery

`prepare-startup.py` automatically optimizes final shader caches when the
matching WebGPU template advertises `GODOT_WEBGPU_SHADER_DICTIONARY_V1`.
Install its Python dependencies with `python -m pip install brotli zstandard`.
Recording and preparation still use native shader containers; the final browser
replay validates the optimized export before it can be partitioned or published.

The exporter trains a shared dictionary from the project's WGSL, using up to
64 KiB for V1 templates or comparing budgets up to 1 MiB for V2 templates.
Each benefiting stage uses compression flags `0x101`: a 32-byte SHA-256 reference
followed by a standard Zstd frame. The dictionary lives inside the boot PCK at
`.godot/webgpu/dictionaries/<sha256>.zdict`. All normal and native-subgroup
alternatives, reflection, shader names and variants are retained. The exporter
decodes the serialized output again and compares it byte-for-byte with the
original shader text and metadata. Other resources remain unchanged.

The runtime verifies dictionary length and hash and requires the exact decoded
stage length. It retains at most sixteen prepared dictionaries within a 4 MiB
allocation budget; shader modules do
not depend on that cache after creation. Existing raw and Zstd-only containers
remain supported. Older templates are left unmodified by the exporter; they
cannot decode dictionary-compressed containers. Small exports that would grow
keep the original representation. `test-shader-dictionary.py` covers preservation,
normal/native stages, small-project fallback and malformed containers.

For Brotli exports, the tooling also compares an existing native raw-WGSL
representation against the dictionary representation after whole-PCK compression.
Repeated shader variants often compress better together than as separate Zstd
frames. It selects raw WGSL only when the compressed response is at least 20%
smaller and the entire decoded PCK stays below 64 MiB. Shader bytes, reflection
and other resources remain identical. This trades resident decoded-pack memory
for network bytes; the report records both candidates' sizes. Non-Brotli exports
and projects over the memory bound keep dictionary compression. Hosts must serve
the exported `.br` sibling with `Content-Encoding: br`.

The engine-owned `content_runtime/stream_content.gd` prepares mesh and material
resources before instantiating their scenes. Primitive meshes defer tessellation
and uploads until first use; surface and particle materials can defer shader
setup. Threaded resource loading alone does not finish that work. Preparation
walks scene-state properties, including inherited/nested scenes, without invoking
node constructors or `_ready` callbacks. Mesh detail and material settings are
unchanged. Concurrent leases share a soft preparation budget (default 1 ms per
frame); an individual resource operation remains indivisible and can exceed
that budget. The world scheduler counts this cost against its frame budget
before activating another unit.

Residency events distinguish transfer/mount, threaded resource load, mesh and
material preparation, instantiation and attachment. Both preparation categories
report total and largest-resource CPU cost; activation reports per-root attachment costs. These
are CPU phase measurements, not GPU execution timings or displayed frame rate.
Set `trace_gpu_api: true` in a `capture-benchmark.mjs` route profile to record
CPU costs and submitted byte counts for WebGPU API calls, alongside browser
long tasks. Use the same instrumentation for both sides of a comparison; keep
it disabled for uninstrumented performance runs.

For GPU attribution, add a timed step such as
`{"at_ms":30000,"render_pass_capture":{"label":"loaded-area","encoders":8}}`
to the same route profile. The opt-in `profile-render-passes.mjs` probe measures
inside actual render passes, records attachment identity/load/store operations,
pipeline variants and draw counts, and saves `render_pass_profile` in the report.
It leaves geometry, shaders, attachments and rendering settings unchanged.
Unlike native debug-marker intervals, these timings exclude work outside the
render pass; they still include profiling overhead and timestamp quantization.
They are not displayed frame times. Leave native `--gpu-profile` disabled when
using this probe to avoid additional debug-marker measurement overhead.

The device must already enable `timestamp-query` (the engine requests it when
available). Samples cover the next 1–32 command encoders containing eligible
render passes, not a guaranteed number of displayed frames. At most four
readbacks are pending, 256 passes are measured per encoder, and 128 completed
samples are retained. Saturation, existing application timestamps and other
skipped passes are counted; bundle and indirect draws do not expose their full
geometry counts. Separate captures enough to let the previous one finish.
On an attached browser, inject `installRenderPassProfile` before loading the
engine, call `window.__godotRenderPassProfile.capture(label, encoders)`, and read
the report after `remaining` and `inFlight` reach zero. Close only the test tab.

Run the real-GPU fixture with
`node misc/webgpu_scripts/test-render-pass-profile.mjs PLAYWRIGHT_ROOT`.
It checks exact framebuffer equality, neighboring depth-atlas regions,
multiple command buffers, bounded outstanding readbacks and preservation of
application-owned timestamps. It requires a timestamp-capable Chrome adapter.

The experimental native shadow-pass combining path uses `?shadowpassmerge=1`;
omitting the parameter or setting it to `0` keeps the baseline. It holds only
single-sample, persistent, regional depth-only passes with matching attachment
views and resource lifetime epochs. Reuse stops at a render-graph dependency
group boundary, incompatible pass, compute work, copy, timestamp or command
buffer boundary. Every logical tile clear, draw and bundle still executes, with
viewport/scissor and binding state reset for the next logical pass. Graph
reordering disabled therefore also prevents combining across logical passes.

Build the deterministic native regression fixture with matching editor and
template revisions (shader cache keys include the engine revision):

```sh
python misc/webgpu_scripts/build-shadow-pass-fixture.py --editor EDITOR --template TEMPLATE_ZIP --output NEW_BUILD
node misc/webgpu_scripts/test-shadow-pass-merge.mjs NEW_BUILD/export PLAYWRIGHT_ROOT NEW_RESULTS
```

Use `--threads no` with a non-threaded template. The build performs a GPU-backed
export to bake its shaders. The comparison runs off/on/on/off through five
camera, caster, atlas-size, MSAA and light states, while redrawing spotlights
each frame. It requires byte-identical HDR and depth-atlas readbacks, unchanged
draw/bundle counts, fewer native shadow passes and clean browser diagnostics.
For an already authorized physical device, serve the export over HTTPS and pass
its URL instead of the export directory, followed by the forwarded Chrome CDP
endpoint as the last argument. Foreground Chrome and keep the device unlocked.
The runner closes only its own tab and does not emulate the device viewport.
For Android, `GODOT_SHADOW_FIXTURE_DEVICE` may name a JSON file containing
`ssh_config`, `host` and `serial`; the runner uses the authorized SSH/ADB
connection to foreground Chrome before each run. It records startup state on
failure. `GODOT_SHADOW_FIXTURE_RESUME` can name a partial report from the same
immutable export, provided there were no GPU errors. Completed runs are retained
and the remaining runs still undergo the full cross-run equality checks.

These readbacks and per-pass timestamps are correctness diagnostics. For a
performance comparison, use an uninstrumented gameplay route with the same
binary, content, quality and actual render-target dimensions. Warm caches,
counterbalance the order, and record thermal state, GPU clocks and presentation
timings; a reduction in pass count alone does not establish a frame-rate gain.
The initial S25 Chrome comparison preserved exact fixture output and reduced
12–13 native shadow passes to four, but did not establish a material speedup in
Stormbreak Stress 4×. Only one run pair had matching stable GPU clocks; its small,
mixed timing differences are insufficient for enabling the path by default.

For separate shader/native builds, set `GODOT_RENDER_FIXTURE_BASELINE` to an
immutable baseline fixture URL and pass the candidate URL to
`test-shadow-pass-merge.mjs`. Both builds then use `shadowpassmerge=0`. The gate
requires identical HDR/depth, draw/bundle counts and shadow-pass counts through
all five states, without requiring a pass-count reduction.

Use `build-scene-cost-fixture.py` for a repeatable rendering-cost workload from
an existing project's resources. It stages a copy, retains source hashes and
rendering settings, disables gameplay processing, fixes shader time and particle
seeds, and optionally assembles areas from the streaming manifest. It dirties
enabled spotlight maps without changing their values, so positional shadow work
does not disappear through caching. This is a static rendering workload, not a
gameplay, streaming or presentation benchmark.

```sh
python misc/webgpu_scripts/build-scene-cost-fixture.py --project PROJECT --config FIXTURE_JSON --editor EDITOR --template TEMPLATE_ZIP --output NEW_BUILD
node misc/webgpu_scripts/compare-scene-cost.mjs COMPARISON_JSON
python misc/webgpu_scripts/analyze-scene-cost.py RESULTS/report.json --python-tools PERFETTO_PACKAGE_DIRECTORY
```

The fixture JSON declares `label`, `scene`, `poses` (each has `eye` and `target`
three-element arrays), and optional `fov`, `near`, `far`, `stream_manifest`,
`areas` and `properties` (`path`, `property`, `value`). Build both versions with
the same fixture configuration. Serve each export at an immutable HTTPS URL.

The comparison JSON declares `baseline`, `candidate`, `dependencies`
(Playwright package root), new `output`, `poses` and `seconds` per pose. It runs
baseline/candidate/candidate/baseline. An optional `device` contains `ssh_config`,
`host`, `serial` and forwarded Chrome `endpoint`. Physical runs preserve the
real viewport, foreground Chrome, save and restore rotation and screen-awake
settings, and close only owned test tabs. They require an already authorized,
unlocked Android device. A `STOP` file in the output directory requests cleanup
at the next polling boundary. Cold starts allow 900 seconds by default, with
download-progress reporting; `startup_timeout_seconds` can override this.

For controlled device timing, set `fixed_performance: true`, `perfetto_config`
to a trace configuration capturing GPU frequency and `blink.user_timing`, and
optionally `cooldown_ms` and `max_start_c`. The runner disables fixed performance
mode after each run and during cleanup. Actual clock equality must still be
verified: the analyzer matches one-second windows with a 250 ms clock guard,
rejects thermal-throttled pairs and trace loss, and checks identical draw and
primitive counts. It reports viewport GPU cost, not a gameplay FPS improvement.

Optional `profile: true` captures per-pass diagnostics after each timed window.
Keep it off for the primary timing comparison. `fidelity: true` requires
`seconds: 0` and hashes HDR/depth targets across repeats. Static camera poses
alone do not guarantee bit-identical output from temporal lighting/history
buffers; first require the baseline controls to match. For those effects, use
same-frame scratch replay with unchanged depth/resources and a positive control
that deliberately changes a shadow sample. Never reinterpret differing baseline
controls as proof of a candidate regression or waive fidelity checks for speed.

For frame-gap attribution, add `frame_pacing: true` to a `capture-benchmark.mjs`
profile. `profile-frame-pacing.mjs` records animation callback start/end times,
canvas acquisition and queue submission CPU costs, plus browser long tasks.
An object such as `frame_pacing: {"track_queue": true, "capacity": 20000}` also
records asynchronous queue completion times. These include browser notification
latency and are not GPU execution or presentation timings. The probe preserves
callback scheduling and rendering calls; queue observation adds overhead, so
use it for diagnosis and disable it for primary performance comparisons.
Collection is bounded (at most 20,000 rows); dropped rows are reported. On an
attached device, inject `installFramePacingProfile` before navigation, start it
after loading and stop it after the measured route. Pair it with Android
FrameTimeline and GPU clock traces when investigating displayed frame pacing.
Run `node misc/webgpu_scripts/test-frame-pacing-profile.mjs` for the diagnostic
hook contract checks (cancellation, exceptions, recording boundaries and bounded
storage). The probe does not implement a frame-rate or queue-depth limit.

The startup loader also reuses identical unnamed shader modules after a pipeline
using them has completed successfully. `__godotWebGPUPackStats.modules_reused`
counts avoided module creations. Pending or failed modules, labeled modules,
compilation hints and unknown descriptor fields retain the native creation path;
device loss clears reuse state. No shader code or compilation options change.
The loader uses successful asynchronous pipeline creation as the validation gate,
without adding a diagnostics request or blocking startup. Run
`test-pipeline-preparation.mjs` for cache/failure/device-loss checks and
`pipeline-pack-smoke.mjs` for actual GPU render/compute equality and reuse.

`capture-benchmark.mjs` accepts an optional fifth argument, an Android connection
JSON with `ssh_config`, `host`, `serial`, and optional `ssh` executable,
`remote_port` (default 9222) and `chrome_activity`. Use an HTTPS native export URL:

```sh
node misc/webgpu_scripts/capture-benchmark.mjs HTTPS_GAME_URL ROUTE_JSON NEW_RESULTS PLAYWRIGHT_ROOT ANDROID_JSON
```

The device must already be unlocked with SSH/ADB authorized. The runner creates
its own loopback SSH tunnel and test tab, retains the actual physical viewport,
foregrounds Chrome, and records device/browser identity and endpoint thermal
state. Original rotation and screen timeout values are saved to the report
before changing them, then restored and read back during cleanup. Existing ADB
forwards and user tabs are retained. A `STOP` file in the result directory or an
interrupt requests cleanup; recovery values remain in the report if the device
disconnects. `test-android-browser-session.mjs` injects restoration failures to
check that cleanup continues and cannot report false success.

Device profiles may set `expect_canvas_fill: true` and `startup_timeout_ms`
(up to 900000). Completion assertions and inputs remain in the route profile;
there are no game-specific constants in the runner. Reports include startup,
module/pipeline reuse, transfer sizes, console coverage, screenshots and engine
benchmark results. Device caches remain intact. These are functional and startup
observations, not controlled GPU performance comparisons: use matched cache,
thermal/clock, viewport and presentation measurements for speed claims.

For a controlled cold network test against a local export, add
`"network":{"bytes_per_second":262144,"latency_ms":300}` to the route profile.
All response bodies share that bandwidth, including the compressed startup and
streaming files. The report records actual bytes and transfer intervals; latency
is added per response. Each desktop run uses a fresh browser context with service
workers blocked. This models a bounded connection, not packet loss or all mobile
radio behavior, and does not change the export or the game's visual fidelity.

For repeated device startup observations, run `compare-startup.mjs CONFIG_JSON`.
Its config declares `baseline` and `candidate` native HTTPS URLs, `dependencies`
(Playwright root), a new `output`, and the same Android `device` object. It runs
one warmup per build followed by baseline/candidate/candidate/baseline, requiring
matching viewport and prepared pipeline coverage, zero thermal throttling,
clean diagnostics and no synchronous/background compilation overlap. It also
counts actual native shader-module creations and their synchronous API cost.
Both exports must use the same content, WASM and pipeline pack to attribute a
loader change; retain file hashes as provenance. Browser caches are preserved,
so this cannot establish a cold first-visit speedup. The shared Android session
helper restores settings and closes only its owned tab and tunnel afterward.

Templates advertising `GODOT_WEBGPU_SHADER_DICTIONARY_V2` accept content-addressed
shader dictionaries up to 1 MiB. Older templates retain the 64 KiB limit. The
exporter compares both dictionary budgets using complete compressed PCK bytes
and keeps the smaller transport representation before evaluating the existing
bounded raw-WGSL option. Training size alone does not predict compression.
Every decoded shader byte and reflection table is compared with the original;
no materials, variants or resources are removed. Browser validation still runs
after choosing and writing the final representation.

The native decoder prepares each verified Zstd dictionary once and reuses its
decoding tables across stages. Cached dictionary allocations are bounded to
4 MiB and 16 entries, then released on eviction or device-driver destruction.
This avoids rebuilding a large dictionary's tables for every stage. The bound
covers retained dictionaries, not the whole engine heap or GPU memory. Report
both decoded pack size and compressed download size when evaluating the tradeoff.
