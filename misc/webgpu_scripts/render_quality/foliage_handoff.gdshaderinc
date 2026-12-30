// Single-spray cards with one complete, centered cutout per UV square.
// Call unconditionally in fragment() before any discard. RGB remains authored.
// extent gives the full ellipse diameter in UV space. Its area is PI*x*y / 4.
// span is the start and end footprint, in source texels per screen pixel.
float foliage_handoff_alpha(vec2 uv, vec2 source_size, float alpha, float cutoff, vec2 extent, vec2 span) {
    highp vec2 dx = dFdx(uv) * (source_size / span.y);
    highp vec2 dy = dFdy(uv) * (source_size / span.y);
    highp float rho_sq = max(dot(dx, dx), dot(dy, dy));
    float begin = span.x / span.y;
    float weight = smoothstep(begin * begin, 1.0, rho_sq);
    vec2 p = (uv * 2.0 - 1.0) / extent;
    float envelope = clamp(cutoff * (2.0 - dot(p, p)), 0.0, 1.0);
    return mix(alpha, envelope, weight);
}
