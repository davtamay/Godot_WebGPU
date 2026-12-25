#[compute]

#version 450

#VERSION_DEFINES

layout(local_size_x = 8, local_size_y = 8, local_size_z = 1) in;

layout(push_constant, std430) uniform Params {
	uint cluster_render_data_size; // how much data for a single cluster takes
	uint max_render_element_count_div_32; //divided by 32
	uvec2 cluster_screen_size;
	uint render_element_count_div_32; //divided by 32

	uint max_cluster_element_count_div_32; //divided by 32
	uint render_element_count;
	bool orthogonal;

#ifdef DIRECT
	vec2 rect_offset; // Position in view space at depth 1 (at any depth if orthogonal) of the screen's corner.
	vec2 rect_size; // Of one cluster, there.
	vec2 rect_margin; // One pixel, there.
	float inv_z_far;
	float pad;
#endif
}
params;

#ifndef DIRECT
layout(set = 0, binding = 1, std430) buffer restrict readonly ClusterRender {
	uint data[];
}
cluster_render;
#endif

layout(set = 0, binding = 2, std430) buffer restrict ClusterStore {
	uint data[];
}
cluster_store;

struct RenderElement {
	uint type; //0-4
	bool touches_near;
	bool touches_far;
	uint original_index;
	mat3x4 transform_inv;
	vec3 scale;
	bool has_wide_spot_angle;
};

layout(set = 0, binding = 3, std430) buffer restrict readonly RenderElements {
	RenderElement data[];
}
render_elements;

#ifdef DIRECT

#define ELEMENT_TYPE_OMNI_LIGHT 0
#define ELEMENT_TYPE_SPOT_LIGHT 1

// All view rays of a cluster are inside a cone around the ray through its
// middle. At a distance s along that ray, no point of the cluster is further
// away from the ray than spread + spread_slope * s. An element that is that
// much bigger is touched by the middle ray wherever the cluster touches it, so
// one ray tells where it starts and ends. This may find a bit too much, never
// too little.
struct ClusterRay {
	vec3 origin;
	vec3 direction;
	float spread;
	float spread_slope;
	vec2 distance_per_depth; // Smallest and largest among the cluster's rays.
};

ClusterRay get_cluster_ray(uvec2 p_pos) {
	vec2 a = params.rect_offset + params.rect_size * vec2(p_pos);
	vec2 b = a + params.rect_size;
	vec2 middle = (a + b) * 0.5;
	vec2 extent = abs(params.rect_size) * 0.5 + abs(params.rect_margin);

	ClusterRay ray;
	if (params.orthogonal) {
		ray.origin = vec3(middle, 0.0);
		ray.direction = vec3(0.0, 0.0, -1.0);
		ray.spread = length(extent);
		ray.spread_slope = 0.0;
		ray.distance_per_depth = vec2(1.0);
		return ray;
	}

	ray.origin = vec3(0.0);
	ray.direction = normalize(vec3(middle, -1.0));
	ray.spread = 0.0;
	ray.spread_slope = 0.0;
	ray.distance_per_depth = vec2(1e20, 0.0);
	for (uint i = 0; i < 4; i++) {
		vec3 corner = vec3(middle + extent * vec2((i & 1) != 0 ? 1.0 : -1.0, (i & 2) != 0 ? 1.0 : -1.0), -1.0);
		float along = dot(corner, ray.direction);
		ray.spread_slope = max(ray.spread_slope, length(corner - ray.direction * along) / along);
		ray.distance_per_depth = vec2(min(ray.distance_per_depth.x, along), max(ray.distance_per_depth.y, along));
	}
	return ray;
}

// Keeps the part of the range where s * a <= b.
void clip_range(float a, float b, inout vec2 range) {
	if (a > 1e-7) {
		range.y = min(range.y, b / a);
	} else if (a < -1e-7) {
		range.x = max(range.x, b / a);
	} else if (b < -1e-4) {
		range.y = -1.0;
	}
}

void clip_sphere(ClusterRay ray, vec3 center, float radius, inout vec2 range) {
	vec3 to_center = center - ray.origin;
	float nearest = dot(to_center, ray.direction);
	vec3 aside = to_center - ray.direction * nearest;
	float k = ray.spread_slope;
	float r = radius + ray.spread + nearest * k;
	float a = 1.0 - k * k;
	float d = r * r - a * dot(aside, aside);
	if (r < 0.0 || d < 0.0) {
		range.y = -1.0;
		return;
	}
	d = sqrt(d);
	range = vec2(max(range.x, nearest + (r * k - d) / a), min(range.y, nearest + (r * k + d) / a));
}

// The cone starts at the origin and opens towards -Z.
void clip_cone(ClusterRay ray, vec3 origin, vec3 direction, float height, float radius, inout vec2 range) {
	float l = inversesqrt(height * height + radius * radius);
	float sin_angle = radius * l;
	float cos_angle = height * l;

	// Measured from the point of the ray that is nearest to the tip.
	float nearest = -dot(origin, direction);
	vec3 o = origin + direction * nearest;

	float g0 = -o.z * sin_angle + ray.spread + ray.spread_slope * nearest;
	float g1 = -direction.z * sin_angle + ray.spread_slope;
	vec2 r = range - nearest;
	clip_range(-g1, g0, r);

	float c2 = cos_angle * cos_angle;
	float a = c2 * (1.0 - direction.z * direction.z) - g1 * g1;
	float b = -c2 * o.z * direction.z - g0 * g1;
	float c = c2 * (dot(o, o) - o.z * o.z) - g0 * g0;
	float d = b * b - a * c;
	if (a > 1e-5) {
		if (d < 0.0) {
			range.y = -1.0;
			return;
		}
		d = sqrt(d);
		r = vec2(max(r.x, (-b - d) / a), min(r.y, (-b + d) / a));
	} else if (a < -1e-5 && d > 0.0) {
		// Outside between the two.
		d = sqrt(d);
		float r0 = (-b + d) / a;
		float r1 = (-b - d) / a;
		if (r.x > r0) {
			r.x = max(r.x, r1);
		}
		if (r.y < r1) {
			r.y = min(r.y, r0);
		}
	}
	range = r + nearest;
}

bool get_element_slices(ClusterRay ray, uint index, out uint from_z, out uint to_z) {
	mat3x4 xform = render_elements.data[index].transform_inv; // From the element to the view, as rows.
	uint type = render_elements.data[index].type;
	vec3 center = vec3(xform[0].w, xform[1].w, xform[2].w);
	vec3 scale = render_elements.data[index].scale * 1.021; // Lights can be scaled up to this without being told.
	vec2 range = vec2(0.0, 1e20);

	from_z = 0;
	to_z = 32;

	if (ray.spread_slope > 0.9) {
		return true; // Just a few clusters for a very wide view.
	}

	if (type == ELEMENT_TYPE_OMNI_LIGHT || (type == ELEMENT_TYPE_SPOT_LIGHT && render_elements.data[index].has_wide_spot_angle)) {
		clip_sphere(ray, center, scale.x, range);
	} else {
		vec3 offset = ray.origin - center;
		vec3 origin = xform[0].xyz * offset.x + xform[1].xyz * offset.y + xform[2].xyz * offset.z;
		vec3 direction = xform[0].xyz * ray.direction.x + xform[1].xyz * ray.direction.y + xform[2].xyz * ray.direction.z;
		if (type == ELEMENT_TYPE_SPOT_LIGHT) {
			clip_sphere(ray, center, scale.z, range);
			if (range.x <= range.y) {
				clip_cone(ray, origin, direction, scale.z, scale.x, range);
			}
		} else {
			for (uint i = 0; i < 3; i++) {
				clip_range(direction[i] - ray.spread_slope, scale[i] + ray.spread - origin[i], range);
				clip_range(-direction[i] - ray.spread_slope, scale[i] + ray.spread + origin[i], range);
			}
		}
	}

	range = vec2(range.x * 0.9995, range.y * 1.0005);
	if (range.y < 0.0 || range.x > range.y) {
		return false;
	}

	vec2 slices = floor(range / ray.distance_per_depth.yx * params.inv_z_far * 32.0);
	from_z = uint(clamp(slices.x, 0.0, 31.0));
	to_z = uint(clamp(slices.y, 0.0, 31.0)) + 1;
	return true;
}

#endif // DIRECT

void store_element(uint p_base_offset, uint p_index, uint p_type, uint p_from_z, uint p_to_z) {
	// find cluster offset in the buffer used for indexing in the renderer
	uint dst_offset = (p_base_offset + p_type * (params.cluster_screen_size.x * params.cluster_screen_size.y)) * (params.max_cluster_element_count_div_32 + 32);

	uint orig_index = render_elements.data[p_index].original_index;
	//store this index in the Z slices by setting the relevant bit
	for (uint i = p_from_z; i < p_to_z; i++) {
		uint slice_ofs = dst_offset + params.max_cluster_element_count_div_32 + i;

		uint minmax = cluster_store.data[slice_ofs];

		if (minmax == 0) {
			minmax = 0xFFFF; //min 0, max 0xFFFF
		}

		uint elem_min = min(orig_index, minmax & 0xFFFF);
		uint elem_max = max(orig_index + 1, minmax >> 16); //always store plus one, so zero means range is empty when not written to

		minmax = elem_min | (elem_max << 16);
		cluster_store.data[slice_ofs] = minmax;
	}

	uint store_word = orig_index >> 5;
	uint store_bit = orig_index & 0x1F;

	//store the actual render_element index at the end, so the rendering code can reference it
	cluster_store.data[dst_offset + store_word] |= 1 << store_bit;
}

void main() {
	uvec2 pos = gl_GlobalInvocationID.xy;
	if (any(greaterThanEqual(pos, params.cluster_screen_size))) {
		return;
	}

	//counter for each type of render_element

	//base offset for this cluster
	uint base_offset = (pos.x + params.cluster_screen_size.x * pos.y);

#ifdef DIRECT
	ClusterRay ray = get_cluster_ray(pos);
	for (uint i = 0; i < params.render_element_count; i++) {
		uint from_z;
		uint to_z;
		if (get_element_slices(ray, i, from_z, to_z)) {
			store_element(base_offset, i, render_elements.data[i].type, from_z, to_z);
		}
	}
#else
	uint src_offset = base_offset * params.cluster_render_data_size;

	uint render_element_offset = 0;

	//check all render_elements and see which one was written to
	while (render_element_offset < params.render_element_count_div_32) {
		uint bits = cluster_render.data[src_offset + render_element_offset];
		while (bits != 0) {
			//if bits exist, check the render_element
			uint index_bit = findLSB(bits);
			uint index = render_element_offset * 32 + index_bit;
			uint type = render_elements.data[index].type;

			uint z_range_offset = src_offset + params.max_render_element_count_div_32 + index;
			uint z_range = cluster_render.data[z_range_offset];

			//if object was written, z was written, but check just in case
			if (z_range != 0) { //should always be > 0

				uint from_z = findLSB(z_range);
				uint to_z = findMSB(z_range) + 1;

				if (render_elements.data[index].touches_near) {
					from_z = 0;
				}

				if (render_elements.data[index].touches_far) {
					to_z = 32;
				}

				store_element(base_offset, index, type, from_z, to_z);
			}

			bits &= ~(1 << index_bit); //clear the bit to continue iterating
		}

		render_element_offset++;
	}
#endif
}
