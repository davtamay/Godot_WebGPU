// One stable, ordered compaction per plain Godot Transform3D batch.
// Alpha/cutout ordering, mesh subdivisions and draw offsets are preserved.
struct Box { center: vec4<f32>, half_extent: vec4<f32> }
struct Batch {
    box: Box,
    first: u32,
    count: u32,
    draw: u32,
    surfaces: u32,
}
struct Camera {
    // Outward normalized world-space planes: dot(n,center) - d > r is exterior.
    planes: array<vec4<f32>, 12>,
    // x = 0 (safe full submission), 1 or 2. y = world-space padding.
    config: vec4<f32>,
}
struct Row { a: vec4<u32>, b: vec4<u32>, c: vec4<u32> }
struct Args { count: u32, instances: u32, first: u32, base: i32, offset: u32 }
@group(0) @binding(0) var<uniform> view: Camera;
@group(0) @binding(1) var<storage, read> batches: array<Batch>;
@group(0) @binding(2) var<storage, read> boxes: array<Box>;
@group(0) @binding(3) var<storage, read> input_rows: array<Row>;
@group(0) @binding(4) var<storage, read_write> output_rows: array<Row>;
@group(0) @binding(5) var<storage, read_write> draws: array<Args>;

// Return 0 outside, 1 intersecting, or 2 entirely inside at least one view.
fn classify(box: Box) -> u32 {
    let n = u32(view.config.x);
    if n == 0u { return 2u; }
    var result = 0u;
    for (var e = 0u; e < n; e++) {
        var visible = 2u;
        for (var p = 0u; p < 6u; p++) {
            let plane = view.planes[6u * e + p];
            let v = dot(box.center.xyz, plane.xyz) - plane.w;
            let r = dot(abs(plane.xyz), box.half_extent.xyz) + view.config.y;
            if v > r { visible = 0u; break; }
            if v > -r { visible = 1u; }
        }
        result = max(result, visible);
    }
    return result;
}

var<workgroup> coarse: u32;
var<workgroup> lane_counts: array<u32, 64>;
@compute @workgroup_size(64)
fn compact(@builtin(workgroup_id) id: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
    let g = batches[id.x];
    if lane == 0u { coarse = classify(g.box); }
    workgroupBarrier();
    let width = (g.count + 63u) / 64u;
    let start = lane * width;
    var mask = 0u;
    var own = 0u;
    for (var j = 0u; j < width && start + j < g.count; j++) {
        var keep = coarse;
        if keep == 1u { keep = classify(boxes[g.first + start + j]); }
        if keep != 0u {
            mask |= 1u << j;
            own++;
        }
    }
    lane_counts[lane] = own;
    workgroupBarrier();
    if lane == 0u {
        var total = 0u;
        for (var j = 0u; j < 64u; j++) {
            let count = lane_counts[j];
            lane_counts[j] = total;
            total += count;
        }
        for (var k = 0u; k < g.surfaces; k++) { draws[g.draw + k].instances = total; }
    }
    workgroupBarrier();
    var dest = g.first + lane_counts[lane];
    for (var j = 0u; j < width; j++) {
        if (mask & (1u << j)) != 0u {
            output_rows[dest] = input_rows[g.first + start + j];
            dest++;
        }
    }
}
