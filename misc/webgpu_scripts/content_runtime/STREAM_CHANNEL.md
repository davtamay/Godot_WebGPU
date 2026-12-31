# Shallow streams

Use `stream_channel.py` at export time with Python and NumPy. The exporter adds no device detection, runtime simulation or platform fork. Mesh attributes carry the flow field to a normal spatial shader.

1. Give `Channel` at least two sections in a common local frame. Each row contains increasing Z, centre X, half-width and water level Y, in metres. Rotate the parent frame to suit the valley. Split a channel that doubles back on itself. Sample at intermediate Z values and inspect the interpolated water level against the ground. The cubic interpolation can overshoot steep steps.
2. For each sampled section, place a row of vertices across the channel, both banks and a small margin under the dry terrain. Keep all terrain, foliage, navigation and water positions in the same coordinate space. Provide independent higher resolution shoreline geometry as needed.
3. Call `contact_fields(points, tangent_x, rocks)` with N local positions, N values of dx/dz and pairs of centre and radii for waterline rocks. Each rock has three positive radii. The two arrays represent local darkening and a downstream wake. Flow is toward decreasing Z. The approximation uses horizontal footprints and ignores stones smaller than 8 cm in X. Exclude submerged objects and overhangs before calling it.
4. Feed `write_surface` vertices, triangle triplets, normals, RGBA, UV and UV2. In the example, R and G are depth and turbulence, B and A are the two contact arrays. UV expresses distance across and along the channel. UV2.x carries dx/dz. Keep material policy outside the exporter.

The WAT1 binary header is three little-endian unsigned 32-bit integers holding magic 0x57415431, vertex count and index count. The arrays follow in position, normal, color, UV, UV2 and index order. Each vertex consumes 56 bytes across the float32 arrays. Each index consumes four bytes. Omitted UVs become zero. Validate the length and manifest before constructing an ArrayMesh.

Terrain edits invalidate any visibility proof covering the affected area. Recompute it or retain full detail wherever visibility could change. Capture environmental reflections after the landscape is final. Static captures exclude moving subjects. Record a complete approach, interior visit and return for WebGPU render groups, including the new water materials. Compare first return timing and restored detail separately.

Run `python -B test_stream_channel.py` in this folder for interpolation, contact, invalid input and binary layout tests.
