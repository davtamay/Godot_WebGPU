# Packed vertex streams for compressed LOD bands

This optional layout improves spatial locality for sparse triangle lists sharing a high-detail vertex stream. It preserves each original triangle in its original order and orientation. It adds a compact block of bit-identical vertex records for each selected band inside the existing vertex streams. No geometry, materials, draw calls or distance thresholds are added or removed. It trades extra resident bytes for fewer scattered reads.

## Eligibility

Use one static triangle surface with Godot compressed 3D positions, normals, tangents and UVs. The tested surface format is 34896613399. Position data occupies 8 bytes per vertex, followed by 4 bytes per vertex for the normal block. UVs occupy 4 bytes per vertex in attribute_data. Use only unsigned 16-bit index lists. Skip blend shapes, skinning, shadow mesh references, custom vertex attributes, material scripts and next passes.

Shaders reading VERTEX_ID can see the remapping. Call guard.gd eligible(material, reviewed) with a dictionary mapping each reviewed Shader resource path to its exact code SHA-256 string. Audit each shader and its dependencies for vertex-ID use. An empty dictionary permits only stock StandardMaterial3D. The caller must also check material overrides and instance-local materials.

## Two implementations

1. Use compact_lods.gd pack(surface, padding) when building surfaces at runtime. Supply one integer per existing LOD. A negative one keeps the original indices. Zero to 31 gives the number of alignment records before the compact block. Each block ends on a multiple of 32 rows to preserve the original normal offset modulo 128.
2. For export-time work, use compile.py record(vertex_count, vertex_data, attribute_data, level_bytes, padding). Pass the original binary streams, a list of original LOD index bytes and padding values for a nonempty suffix of the LODs. Store the resulting trusted record with the mesh. At load time use packed_lods.gd pack(surface, record). This verifies the original vertex, attribute and index byte streams before attaching the compressed supplement. Rebuild after changes to any stream.

Both helpers expect the Godot surface dictionary with native lods pairs already installed. They return a replacement dictionary on success and an empty dictionary on an unsupported surface or failed source match. Keep the original in that case. Construct a new ArrayMesh from the resulting list using _set_surfaces, retaining each original material. Do not mutate shared source resources. Bind the supplement to a verified release. The runtime assumes the compiler-produced record itself is trusted.

## Verification

Run `python -B test_pack.py` to verify first-use mapping and rejection of malformed source sizes, out-of-range indices and 16-bit overflow. To include native tests run `python -B test_pack.py --godot PATH_TO_EDITOR --workspace NEW_DIRECTORY`. The named directory must be new. It retains the isolated headless test inputs for inspection. The native tests compare both variants, reject invalid stream bytes, and check that a shader changed under its original path does not qualify.

The M684 experiment compared 11,499 indexed records from six forest levels after the actual material conversion. All remapped positions, normals and UVs matched byte for byte. Its two outer bands added 33,792 bytes to the vertex streams. A line-fetch model predicted lower cache traffic. A warmed isolated mesh fitting in cache showed no benefit. Test the actual GPU before enabling the layout. Repeated vertex references, vertex shader invocations, triangle setup, sample counts and fragment work are unchanged.
