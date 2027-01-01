# Repeated WebGPU bind groups

The web driver packs render commands into a temporary array of words. During one call to `godot_js_webgpu_pass_ops`, the decoder remembers the position of the last bind for each of slots 0 through 3. It skips a second call to `setBindGroup` when the nonzero group handle, offset count, and every active dynamic offset match. Other slots and null groups go through the usual path.

A pipeline switch can change how a draw uses the slots. It leaves the explicitly assigned bind groups in place. A change of offset selects different buffer data, even with the same group handle. Comparisons read the original command words because the scratch array for dynamic offsets is shared across slots.

## Lifetime

The command memory and object handles must stay valid for the synchronous decode. The decoder retains no indices after it returns. In `rendering_device_driver_webgpu.cpp`, `_pass_flush_ops` submits the current batch before bundle execution and before closing the pass. The next batch starts with unknown state, even on the same encoder. Any future packed operation that clears or modifies bind slots must invalidate the corresponding indices, or flush before that operation.

The optimization applies to the shared web renderer on screen and in XR. It does not change the native command format, shader generation, scene content, streaming rules or frame cadence. The existing `?nojsops` diagnostic switch bypasses the entire packed path.

## Verification

From the engine root run `node --test misc/webgpu_scripts/test-pass-bindings.mjs`. The test loads the production decoder and checks resource state at each draw, offset changes, index boundaries and repeated buffer use. When profiling a game, compare the number of browser binding calls, matched draw and instance counts, and rendered frames. Measure command encoding separately from GPU execution and frame presentation.
