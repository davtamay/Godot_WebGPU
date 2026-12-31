# One directional light in specialized WebGPU fragments

Use this optional offline pass only on a reviewed, non-immersive Godot render-pipeline recording. Leave it off until the target hardware passes visual, timing and transition tests. Never apply this pass to a source shader or a runtime descriptor.

```python
from single_sun import optimize
new_bytes = optimize(pack_bytes, enabled=True, immersive=False)
```

The inputs are bytes for the three-line render-pipeline pack. The first line holds metadata. The second holds complete modules and lookup descriptors. Both remain byte-identical. The third contains pre-specialized modules. The pass changes only individually approved fragments in that table. Changing a stage or its formatting invalidates its SHA-256 match. A changed compiler requires new review and tests. The original pack stays intact for disabled, unspecified, immersive or unrecognized inputs. A stage referenced from incompatible slots stays intact as well.

## Specialization

The reviewed fragments use a single directional light with fixed loop bound 1. The two loops independently test the same instance light mask and bake exclusion. Only the first shadow slot can be written or read. Its value can feed shading directly after a single eligibility check. A masked light still leaves the initial specular, diffuse and optional alpha accumulators intact. The disabled second cascade comparison is removed only when the compiler's encoded blend bit 23 is clear. The working eight shadow taps, their addition order, bias, shadow fade and projection, material and environment reads, normal calculation, derivatives, lighting math, coverage and discard remain in the original order. Other light loops remain intact. This pass never assumes that alpha-tested material texels are transparent, or that the device samples them identically via explicit gradients.

## Export and verification

Recompute the changed pack's SHA-256, manifest size, render-group base digests, group file names, profile keys, ordered-demand bindings, host pins and outer release metadata before serving. Regenerate compressed representations after the final change. Keep the original, complete pack and its matching launch assets for rollback. The existing recording and full-shader paths remain available.

Run the test with a reviewed input export and a CPU Tint executable. Omit the executable to run structural checks alone.

```
python -B test_single_sun.py REVIEWED_EXPORT TINT_EXECUTABLE
```

The test independently traces the loop exit assignments, compares the two guards, verifies material reads and live PCF expressions, and checks incompatible modes and altered references. The optional compiler check translates both sides to SPIR-V. None of these checks establish identical pixels on a device. Check fixed poses, edges, movement, the first exterior frame on return, shader errors, group adoption and GPU pass times on each deployment target. Keep the original if results regress. Driver optimizers may already perform equivalent work.
