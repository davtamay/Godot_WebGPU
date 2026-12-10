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

The exporter trains one dictionary of at most 64 KiB from the project's WGSL.
Each benefiting stage uses compression flags `0x101`: a 32-byte SHA-256 reference
followed by a standard Zstd frame. The dictionary lives inside the boot PCK at
`.godot/webgpu/dictionaries/<sha256>.zdict`. All normal and native-subgroup
alternatives, reflection, shader names and variants are retained. The exporter
decodes the serialized output again and compares it byte-for-byte with the
original shader text and metadata. Other resources remain unchanged.

The runtime verifies dictionary length and hash and requires the exact decoded
stage length. It retains at most sixteen dictionaries (1 MiB); shader modules do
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
