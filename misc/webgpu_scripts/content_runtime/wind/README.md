# Instanced foliage wind

[wind.gdshaderinc](wind.gdshaderinc) is an optional vertex function for spatial materials. Use a common stem pivot across aligned wood, branches and cutout foliage. Use local Y-up meshes with orthogonal positive-scale transforms and valid normals and tangents. Insert the call before any other displacement or early return.

```glsl
#include "res://wind/wind.gdshaderinc"

void vertex() {
    wind_bend(VERTEX, NORMAL, TANGENT, BINORMAL, MODEL_MATRIX, TIME);
}
```

A pair of world-space waves samples the instance origin. The lower 25 mm stay pinned. The derivative adjusts normals with the inverse transpose and tangents with the deformation. Include identical deformation in color, depth and shadow passes. Bake all affected WebGPU variants. Keep moving casters out of the static shadow cache.

The shear is bounded by 0.261001 m in world space for the supported transforms. Expand bounds in the correct coordinate system for culling, selection and shadow coverage. Recheck any other displacement and nonuniform scaling. Use dynamic bounds or the original path where those assumptions fail. Do not reuse the bound as a local-space distance under arbitrary scaling.

The M730 test used 19,944 transforms. The desktop walk exercised the complete cast with wind. Mobile power, temporal coverage and real headset validation are open. Compare fixed and moving views under wind on/off using otherwise identical assets and shader quality.
