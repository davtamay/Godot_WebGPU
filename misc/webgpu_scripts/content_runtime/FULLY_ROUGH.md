# Fully rough variants

Use `fully_rough.optimize(raw, enabled=True, nonnegative_limiter=True, immersive=False)` during offline construction of a three-line, trimmed WebGPU pipeline pack. This pass is disabled by default. Its inputs are verified export bytes and a material contract that holds for the lifetime of the draw. Never enable it for dynamic roughness or negative limiter settings.

The reviewed fragment programs use an initial roughness of one. Adding a nonnegative variance term and capping at one gives exactly one. The reflected direction mixed completely toward the normal is the normal, the filtered environment coordinate is seven, and the second layer has zero weight. The compiler can use the first sample alone. The original UV clamp and gradients of the selected coordinate, lighting, alpha rejection, fog and shadow tests stay in place.

The six program identities cover a specific family of generated shaders. A changed material, compiler, shader layout or generated expression requires new review and tests. Unknown programs, other stages, other entry points, immersive exports and unverified settings stay unchanged. Only the selected trimmed module strings change. The full shader source and original pipeline descriptors are retained.

Run `python -B test_fully_rough.py` in this directory. Pass two additional paths to verify a before and after pair for all six stages. Recompute the pipeline digest, size, group hashes, preload bindings and release integrity manifest before loading. Test static views, moving foliage, reflected edges and shadows at native size. Time the main pass under sustained load on target hardware. Fewer reads do not imply a particular frame time.
