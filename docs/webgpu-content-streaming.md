# Versioned scene content checkpoint

This engine-owned tooling partitions a validated WebGPU export into a boot PCK
and immutable scene PCKs. It uses the existing `Engine.copyToFS`,
`ProjectSettings.load_resource_pack`, and threaded `ResourceLoader` APIs. No
renderer or quality setting changes are involved; this is an export/runtime
tooling layer, not a new built-in C++ streaming API.

For smaller units, shared dependency packs, predictive preparation and staged
activation/retirement, see `webgpu-predictive-streaming.md`. The simple `acquire`
API below remains supported; the world scheduler uses `prepare` and `activate`
separately. Single-owner scene instances can share reference-counted asset packs.

Partitioned exports pin the WASM byte length and SHA-256 in their worker manifest.
The worker reuses a verified, origin-scoped runtime cache across immutable release
URLs, instead of downloading the unchanged engine for every new content build.
It can migrate a matching WASM from recent older export caches (at most two
candidate bodies), verifies all shared hits, and repairs corrupt entries online.
New transfers still stream into WebAssembly immediately; only complete verified
bytes enter the shared cache. Storage denial leaves online loading available.

`partition-content.py --startup-prefetch-budget 2097152` optionally warms up to
2 MiB of Brotli-encoded optional bundles alongside engine startup. The default is
zero. Selection follows the declared prefetch order, fitting whole bundles within
the budget. The remaining plan starts after core initialization. Warmup shares the
ordinary verified queue/cache and never gates boot or allocates live scene packs.
Measure both initial-ready time and subsequent content waiting: early prefetch
uses bandwidth and may lengthen boot even when it makes the first transition
seamless. The partition receipt records selected bundles and actual wire bytes.

## Project contract

Copy `misc/webgpu_scripts/content_runtime/stream_content.gd` into the project
and register it as an autoload (the examples use `StreamContent`). The file's
source of truth stays in this engine repository. Keep a hash/provenance receipt
when vendoring it. Pack each optional area as an independent scene:

```gdscript
var area = await StreamContent.acquire("lab", "res://zones/lab.tscn", self)
if area == null:
    # Keep the current area usable; offer/retry the area request later.
    return
# Before releasing: stop using every node/resource obtained from this lease.
area = null
await StreamContent.release("lab")
```

There is exactly one owner and instance per bundle ID. Multiple requesters with
the same owner share that instance; this is not a general reference-counted
asset API. Release before deleting/reloading the owner. Resource references
must not escape the lease. Shared persistent objects belong in the boot scene.
Optional scenes must not preload or depend on each other. Shared scripts,
materials, textures, and shaders stay in boot unless explicitly assigned to a
single scene's `private_resources`. The tool resolves exported `.remap` and
texture `.import` targets, including platform-specific texture variants;
it does not infer arbitrary resource dependency closures.

The native editor and unpartitioned recording export load the identical scene
paths locally. The partitioned web shell supplies the generic content store.
The game only declares areas, prefetch points, transitions, and any waiting UI.

## Export and evidence

Run `prepare-startup.py` with coverage through every area first. Then:

```console
python misc/webgpu_scripts/partition-content.py WORKFLOW content.json NEW_EXPORT
node misc/webgpu_scripts/capture-benchmark.mjs NEW_EXPORT benchmark.json NEW_REPORT PLAYWRIGHT_ROOT
python misc/webgpu_scripts/stage-benchmark.py WORKFLOW NEW_REPORT/report.json NEW_PHONE_FOLDER --content-export NEW_EXPORT --query touch --forward-prefix ENGINE_ --forward-prefix STORMBREAK_
```

Example `content.json`:

```json
{"application":"sample","prefetch":["lab"],"bundles":{"lab":{"scene":"res://zones/lab.tscn"}}}
```

Only non-sparse, unencrypted PCK v4 exports are supported. The partitioner
checks the validated export inventory, every input file's checksum, disjoint
bundle assignments, and byte-for-byte conservation of **every resource** across
boot and bundles. It rewrites the shell's boot size and cache revision, adds the
store and pinned catalog, and regenerates compressed boot bytes. Engine WASM,
JS, shader-cache contents and prepared pipeline data retain their original
bytes. The resulting shell/PCK layout is intentionally different from the
native export, and staging reports that distinction.

The gameplay runner inventories nested object files before/after a test. The
stager refuses missing, failed or stale gameplay evidence, including changed
bundle bytes. For content exports, a narrow parent worker also caches the
diagnostic entry page. Partitioned exports use the engine tooling's scoped
content worker for app-shell and boot assets. It takes control before the first
core requests and caches their original responses, avoiding a second WASM/PCK/
pipeline download just to prepare offline use. Only small shell files loaded
before worker control are backfilled. Worker setup is bounded to three seconds;
unsupported/blocked workers still allow online startup, without claiming full
offline availability. Each cache is scoped to its release folder.

## Download, cache and release behavior

Each session pins one embedded catalog, exact engine hash, boot PCK hash and
pipeline-pack hash. Bundles have SHA-256 URLs and expected decoded byte sizes.
They are bounded while reading, then hashed before either caching or mounting.
One failed request is retried. Each attempt has a 30-second idle timeout,
reset by arriving body bytes, and a five-minute overall transport deadline.
A slow but progressing large bundle therefore survives beyond 30 seconds. Concurrent
requests share a download. Partial, oversized and corrupt bytes never enter
the cache. A corrupt cached object is deleted and fetched again.

Verified objects live in browser Cache Storage, keyed by application and hash
independently of the served release folder. `GodotContentStore.prefetch(id)`
caches without creating live MEMFS files or nodes. `downloadAll()` verifies
all objects; `coverage()` reports `contentComplete`, present and missing IDs.
Content completeness alone is **not** an assertion that the app shell is cached.
An actual offline restart must also pass before claiming offline play.

The optional `prefetch` list declares initial download priorities. They begin after
core startup, during graphics preparation/menu time, so they do not compete
with the initial engine/PCK downloads. An in-game acquisition joins an active
prefetch. The bounded two-transfer queue permits runtime reprioritization. The
list does not mount packs or instantiate scenes. Transfer progress
is exposed through `GodotContentStore.progress(id)` and the vendored autoload's
`progress(id)`/`progress_text(id)`, with bounded once-per-second download logs.
These distinguish downloading, verification, scene preparation, and failure.
Prefetch reduces waits; it cannot guarantee an uncached area arrives before a
player on every connection. Report real gate-wait duration alongside performance.

Quota/write failures permit verified content to play online but do not claim
offline retention. Browser eviction can remove previously cached content;
coverage rechecks actual bytes. An unavailable, uncached area must wait while
the current area continues running. There is no substitute for missing bytes
under an indefinitely disconnected network.

Acquisition copies verified pack bytes to a temporary MEMFS file, mounts the
pack and loads the scene in the background. Release frees the owned scene,
waits for deletion/submission frames, and removes that temporary file. Small
mounted path-table metadata remains because the public engine API has no pack
unmount operation. Reacquisition restores the same hashed file before reading.
The WASM linear heap's high-water capacity does not shrink. Browser/GPU drivers
may also retain allocation pools; resource counts and engine buffer/texture
accounting are not whole-process memory measurements.

`ENGINE_CONTENT` reports downloads, verification, cache failures and hits.
`ENGINE_RESIDENCY` reports lease times, live temporary pack bytes, nodes,
resources, GPU buffer and texture accounting. Static allocator accounting is
`null` in release templates where that engine counter is unavailable; do not
interpret unavailable counters as zero memory usage.

## Scope and next limits

This checkpoint uses immutable release URLs. Opening a new release cannot
overwrite old hashed content; an interrupted new download leaves old objects
intact. It does **not** yet provide automatic discovery/promotion/rollback of a
mutable "latest" catalog, cache eviction policy, dependency-aware shared
leases, incremental scene instantiation, or multiplayer synchronization.

All recorded pipelines are still prepared at startup. All shared baked shader
caches remain in boot. Consequently a geometry-light benchmark may save very
little network traffic initially. Report those byte counts honestly; this
checkpoint establishes content transport and residency correctness, not a
large-world throughput or first-load speed record. Future pipeline scheduling
and larger real asset workloads need separate measurements.

Checks: `test-partition-content.py`, `test-content-store.cjs`,
`test-content-bootstrap.mjs PLAYWRIGHT_ROOT [chromium]`, and
`test-stage-benchmark.py`; project/native lease cycles; actual Chrome route,
delayed/missing content, recovery and offline entry tests. Phone results remain
distinct from desktop Chrome with touch emulation.
