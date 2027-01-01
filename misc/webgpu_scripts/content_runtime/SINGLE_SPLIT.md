# One orthographic directional shadow split

This optional offline pass follows [single sun](SINGLE_SUN.md) for a recorded WebGPU pack. The default leaves the pack untouched. Enable it only when every draw using the affected fragment variants satisfies the same conditions across every load, camera change and scene transition.

* Use a single orthographic directional shadow split. All four split offsets must be identical, finite and strictly positive. The renderer must repeat the first transform and bias values in all four slots, as Mobile light storage does in this configuration. The split ratio then equals one.
* Use the reviewed non-immersive half-precision fragment programs. Keep the full fallback, immersive and alternate shadow paths unchanged. If a shared module can see other shadow modes, leave this option disabled.
* Pass a verified three-line pack and preserve the input as the fallback. The optimizer matches exact shader digests in the trimmed table and checks the referenced stages. It keeps the first transform, bias, shadow comparisons and fade. A compiler change requires a new review. The byte transform alone cannot verify runtime lighting conditions.

```python
from single_split import optimize

candidate = optimize(pack, enabled=True, orthographic_only=True,
                     repeated_splits=True, immersive=False)
```

Before publishing, recompute the pack digest, host and group metadata, group file names and sizes, dependency references, startup plan and delivery manifest. Verify all affected group rows against the new base. Do this in a separate build directory. Replacing just the pack breaks verified delivery.

Run `python -B test_single_split.py` and then `python -B test_single_split.py original.pack candidate.pack` for the nine-module reference recording. Repeat fixed views, camera turns and movement on the target device before selecting this pass for an export. Keep the original sample count, map size, coverage and animation. Compare sustained GPU time and long frame intervals separately.
