#define M_PI 3.14159265359
#define MAX_VIEWS 2

#include "../decal_data_inc.glsl"
#include "../oct_inc.glsl"
#include "../scene_data_inc.glsl"

#if !defined(MODE_RENDER_DEPTH) || defined(MODE_RENDER_MATERIAL) || defined(TANGENT_USED) || defined(NORMAL_MAP_USED) || defined(BENT_NORMAL_MAP_USED) || defined(LIGHT_ANISOTROPY_USED)
#ifndef NORMAL_USED
#define NORMAL_USED
#endif
#endif

#define USING_MOBILE_RENDERER

layout(push_constant, std430) uniform DrawCall {
	uint uv_offset;
	uint instance_index; // The first of the draw, in instance_slots.
	uint multimesh_motion_vectors_current_offset;
	uint multimesh_motion_vectors_previous_offset;
#ifdef UBERSHADER
	uint sc_packed_0;
	uint sc_packed_1;
	uint sc_packed_2;
	uint uc_packed_0;
#endif
}
draw_call;

/* Specialization Constants */

#ifdef UBERSHADER

#define POLYGON_CULL_DISABLED 0
#define POLYGON_CULL_FRONT 1
#define POLYGON_CULL_BACK 2

// Pull the constants from the draw call's push constants.
uint sc_packed_0() {
	return draw_call.sc_packed_0;
}

uint sc_packed_1() {
	return draw_call.sc_packed_1;
}

uint sc_packed_2() {
	return draw_call.sc_packed_2;
}

uint uc_cull_mode() {
	return (draw_call.uc_packed_0 >> 0) & 3U;
}

#else

// Pull the constants from the pipeline's specialization constants.
layout(constant_id = 0) const uint pso_sc_packed_0 = 0;
layout(constant_id = 1) const uint pso_sc_packed_1 = 0;
layout(constant_id = 2) const uint pso_sc_packed_2 = 0;

uint sc_packed_0() {
	return pso_sc_packed_0;
}

uint sc_packed_1() {
	return pso_sc_packed_1;
}

uint sc_packed_2() {
	return pso_sc_packed_2;
}

#endif

bool sc_use_light_projector() {
	return ((sc_packed_0() >> 0) & 1U) != 0;
}

bool sc_use_light_soft_shadows() {
	return ((sc_packed_0() >> 1) & 1U) != 0;
}

bool sc_use_directional_soft_shadows() {
	return ((sc_packed_0() >> 2) & 1U) != 0;
}

// Only specialize baked WebGPU color pipelines. A general ubershader
// always evaluates the original per-light shadow test, including on reentry.
bool sc_skip_omni_shadows() {
#if defined(WEBGPU_SCENE_BAKE) && !defined(UBERSHADER) && !defined(MODE_RENDER_DEPTH) && !defined(MODE_RENDER_MOTION_VECTORS)
	return (sc_packed_2() & 16u) != 0u;
#else
	return false;
#endif
}

bool sc_skip_spot_shadows() {
	return false;
}

bool sc_skip_area_shadows() {
	return false;
}

bool sc_decal_use_mipmaps() {
	return ((sc_packed_0() >> 3) & 1U) != 0;
}

bool sc_projector_use_mipmaps() {
	return ((sc_packed_0() >> 4) & 1U) != 0;
}

bool sc_disable_fog() {
	return ((sc_packed_0() >> 5) & 1U) != 0;
}

bool sc_use_depth_fog() {
	return ((sc_packed_0() >> 6) & 1U) != 0;
}

bool sc_use_fog_aerial_perspective() {
	return ((sc_packed_0() >> 7) & 1U) != 0;
}

bool sc_use_fog_sun_scatter() {
	return ((sc_packed_0() >> 8) & 1U) != 0;
}

bool sc_use_fog_height_density() {
	return ((sc_packed_0() >> 9) & 1U) != 0;
}

bool sc_use_lightmap_bicubic_filter() {
	return ((sc_packed_0() >> 10) & 1U) != 0;
}

bool sc_use_material_debanding() {
	return ((sc_packed_0() >> 11) & 1U) != 0;
}

bool sc_multimesh() {
	return ((sc_packed_0() >> 12) & 1U) != 0;
}

bool sc_multimesh_format_2d() {
	return ((sc_packed_0() >> 13) & 1U) != 0;
}

bool sc_multimesh_has_color() {
	return ((sc_packed_0() >> 14) & 1U) != 0;
}

bool sc_multimesh_has_custom_data() {
	return ((sc_packed_0() >> 15) & 1U) != 0;
}

bool sc_scene_use_ambient_cubemap() {
	return ((sc_packed_0() >> 16) & 1U) != 0;
}

bool sc_scene_use_reflection_color() {
	return ((sc_packed_0() >> 17) & 1U) != 0;
}

bool sc_scene_use_reflection_cubemap() {
	return ((sc_packed_0() >> 18) & 1U) != 0;
}

bool sc_scene_roughness_limiter_enabled() {
	return ((sc_packed_0() >> 19) & 1U) != 0;
}

uint sc_soft_shadow_samples() {
	return (sc_packed_0() >> 20) & 63U;
}

uint sc_penumbra_shadow_samples() {
	return (sc_packed_0() >> 26) & 63U;
}

uint sc_directional_soft_shadow_samples() {
	return (sc_packed_1() >> 0) & 63U;
}

uint sc_directional_penumbra_shadow_samples() {
	return (sc_packed_1() >> 6) & 63U;
}

#define SHADER_COUNT_NONE 0
#define SHADER_COUNT_SINGLE 1
#define SHADER_COUNT_MULTIPLE 2

uint option_to_count(uint option, uint bound) {
	switch (option) {
		case SHADER_COUNT_NONE:
			return 0;
		case SHADER_COUNT_SINGLE:
			return 1;
		case SHADER_COUNT_MULTIPLE:
			return bound;
	}
}

uint sc_omni_lights(uint bound) {
	uint option = (sc_packed_1() >> 12) & 3U;
	return option_to_count(option, bound);
}

uint sc_spot_lights(uint bound) {
	uint option = (sc_packed_1() >> 14) & 3U;
	return option_to_count(option, bound);
}

uint sc_area_lights(uint bound) {
	uint option = (sc_packed_1() >> 16) & 3U;
	return option_to_count(option, bound);
}

uint sc_reflection_probes(uint bound) {
	uint option = (sc_packed_1() >> 18) & 3U;
	return option_to_count(option, bound);
}

uint sc_directional_lights(uint bound) {
	uint option = (sc_packed_1() >> 20) & 3U;
	return option_to_count(option, bound);
}

uint sc_decals(uint bound) {
	if (((sc_packed_1() >> 22) & 1U) != 0) {
		return bound;
	} else {
		return 0;
	}
}

bool sc_directional_light_blend_split(uint i) {
	return ((sc_packed_1() >> (23 + i)) & 1U) != 0;
}

bool sc_use_lightmap_specular() {
	return ((sc_packed_1() >> 31) & 1U) != 0;
}

// On WebGPU a dynamic texture-array index expands into a switch
// for every sample. Specialize only the slot, never the slice or SH data.
uint sc_mobile_lightmap_slot(uint index) {
#if defined(WEBGPU_SCENE_BAKE) && !defined(UBERSHADER) && !defined(MODE_RENDER_DEPTH) && !defined(MODE_RENDER_MOTION_VECTORS)
	return (sc_packed_2() & 128u) != 0u ? 0u : index;
#else
	return index;
#endif
}

half sc_luminance_multiplier() {
	return ((sc_packed_2() >> 0) & 1U) != 0 ? half(2.0) : half(1.0);
}

bool sc_material_feedback() {
	return ((sc_packed_2() >> 1) & 1U) != 0;
}

layout(constant_id = 3) const bool sc_emulate_point_size = false;

#ifdef POINT_SIZE_USED

#define VERTEX_INDEX (sc_emulate_point_size ? gl_InstanceIndex : gl_VertexIndex)
#define INSTANCE_INDEX (sc_emulate_point_size ? (gl_VertexIndex / 6) : gl_InstanceIndex)

#else

#define VERTEX_INDEX gl_VertexIndex
#define INSTANCE_INDEX gl_InstanceIndex

#endif

// Like the luminance multiplier, but it is only for sky and reflection probes
// since they are always LDR.
#define REFLECTION_MULTIPLIER half(2.0)

/* Set 0: Base Pass (never changes) */

#include "../light_data_inc.glsl"

layout(set = 0, binding = 2) uniform sampler shadow_sampler;

#define INSTANCE_FLAGS_DYNAMIC (1 << 3)
#define INSTANCE_FLAGS_NON_UNIFORM_SCALE (1 << 4)
#define INSTANCE_FLAGS_USE_GI_BUFFERS (1 << 5)
#define INSTANCE_FLAGS_USE_SDFGI (1 << 6)
#define INSTANCE_FLAGS_USE_LIGHTMAP_CAPTURE (1 << 7)
#define INSTANCE_FLAGS_USE_LIGHTMAP (1 << 8)
#define INSTANCE_FLAGS_USE_SH_LIGHTMAP (1 << 9)
#define INSTANCE_FLAGS_USE_VOXEL_GI (1 << 10)
#define INSTANCE_FLAGS_PARTICLES (1 << 11)
#define INSTANCE_FLAGS_PARTICLE_TRAIL_SHIFT 16
//3 bits of stride
#define INSTANCE_FLAGS_PARTICLE_TRAIL_MASK 0xFF

#ifdef SCENE_COMPACT_BINDINGS
// Compact binding layout for devices with few storage buffers per stage
// (LightStorage::uses_compact_scene_bindings): omni, spot and area lights
// share one buffer of 3 x LIGHTS_PER_TYPE entries laid out [omni][spot][area];
// the compact variants define LIGHTS_PER_TYPE to LightStorage's max_lights.
layout(set = 0, binding = 3, std430) restrict readonly buffer Lights {
	LightData data[];
}
lights;
#define omni_lights lights
#define spot_lights lights
#define area_lights lights
// InstanceData members that carry the same names as the buffers.
#define INSTANCE_OMNI_LIGHTS omni_light_indices
#define INSTANCE_SPOT_LIGHTS spot_light_indices
#define INSTANCE_AREA_LIGHTS area_light_indices
#define SPOT_LIGHT_INDEX(index) ((index) + LIGHTS_PER_TYPE)
#define AREA_LIGHT_INDEX(index) ((index) + 2 * LIGHTS_PER_TYPE)
#else
layout(set = 0, binding = 3, std430) restrict readonly buffer OmniLights {
	LightData data[];
}
omni_lights;

layout(set = 0, binding = 4, std430) restrict readonly buffer SpotLights {
	LightData data[];
}
spot_lights;

layout(set = 0, binding = 5, std430) restrict readonly buffer AreaLights {
	LightData data[];
}
area_lights;
#define SPOT_LIGHT_INDEX(index) index
#define AREA_LIGHT_INDEX(index) index
#define INSTANCE_OMNI_LIGHTS omni_lights
#define INSTANCE_SPOT_LIGHTS spot_lights
#define INSTANCE_AREA_LIGHTS area_lights
#endif

layout(set = 0, binding = 6, std430) restrict readonly buffer ReflectionProbeData {
	ReflectionData data[];
}
reflections;

layout(set = 0, binding = 7, std140) uniform DirectionalLights {
	DirectionalLightData data[MAX_DIRECTIONAL_LIGHT_DATA_STRUCTS];
}
directional_lights;

#define LIGHTMAP_FLAG_USE_DIRECTION 1
#define LIGHTMAP_FLAG_USE_SPECULAR_DIRECTION 2

#define LIGHTMAP_SHADOWMASK_MODE_NONE 0
#define LIGHTMAP_SHADOWMASK_MODE_REPLACE 1
#define LIGHTMAP_SHADOWMASK_MODE_OVERLAY 2
#define LIGHTMAP_SHADOWMASK_MODE_ONLY 3

struct Lightmap {
	mat3x4 normal_xform_and_specular_intensity; // "normal_xform" is the 3x3 matrix. "specular_intensity" is the 4th row of the 1st column.
	vec2 light_texture_size;
	float exposure_normalization;
	uint flags;
};

#ifdef SCENE_COMPACT_BINDINGS
// MAX_LIGHTMAPS entries of 64 bytes: a uniform buffer under the compact
// binding layout (see LightStorage::uses_compact_scene_bindings).
layout(set = 0, binding = 8, std140) uniform Lightmaps {
	Lightmap data[MAX_LIGHTMAPS];
}
lightmaps;
#else
layout(set = 0, binding = 8, std140) restrict readonly buffer Lightmaps {
	Lightmap data[];
}
lightmaps;
#endif

struct LightmapCapture {
	vec4 sh[9];
};

layout(set = 0, binding = 9, std140) restrict readonly buffer LightmapCaptures {
	LightmapCapture data[];
}
lightmap_captures;

layout(set = 0, binding = 10) uniform texture2D decal_atlas;
layout(set = 0, binding = 11) uniform texture2D decal_atlas_srgb;

layout(set = 0, binding = 12, std430) restrict readonly buffer Decals {
	DecalData data[];
}
decals;

layout(set = 0, binding = 13, std430) restrict readonly buffer GlobalShaderUniformData {
	vec4 data[];
}
global_shader_uniforms;

layout(set = 0, binding = 14) uniform sampler DEFAULT_SAMPLER_LINEAR_WITH_MIPMAPS_CLAMP;

layout(set = 0, binding = 15) uniform texture2DArray ltc_luts; // binding 16 freed

layout(set = 0, binding = 17) uniform texture2D area_light_atlas;

/* Set 1: Render Pass (changes per render pass) */

layout(set = 1, binding = 0, std140) uniform SceneDataBlock {
	SceneData data;
	SceneData prev_data;
}
scene_data_block;

struct InstanceData {
	highp mat3x4 transform;
	vec4 compressed_aabb_position_pad; // Only .xyz is used. .w is padding.
	vec3 compressed_aabb_size_pad; // Only .xyz is used.
	uint material_feedback_index; // Index into the material feedback buffer.
	vec4 uv_scale;
	uint flags;
	uint instance_uniforms_ofs; // Base offset in global buffer for instance variables.
	uint gi_offset; // GI information when using lightmapping (VCT or lightmap index).
	uint layer_mask;
	highp mat3x4 prev_transform;

	vec4 lightmap_uv_scale; // Doubles as uv_offset when needed.
	uvec2 reflection_probes;
	uvec2 INSTANCE_OMNI_LIGHTS;
	uvec2 INSTANCE_SPOT_LIGHTS;
	uvec2 INSTANCE_AREA_LIGHTS;
	uvec2 decals;
	uvec2 padding;
#ifdef USE_DOUBLE_PRECISION
	vec4 model_precision;
	vec4 prev_model_precision;
#endif
};

#if defined(WEBGPU_SCENE_BAKE) && !defined(USE_DOUBLE_PRECISION)
// Same binding and total size for both layouts. A slot tag travels through
// the flat varying, so vertex and fragment stages use the same addresses.
// Never bind an additional fragment storage buffer.
layout(set = 1, binding = 1, std430) buffer restrict readonly InstanceDataBuffer {
	uvec4 rows[];
}
instances;

bool mobile_split(uint i) {
	return (i & 0x80000000u) != 0u;
}

uint mobile_motion(uint i) {
	uint slot = i & 0x7fffffffu;
	return mobile_split(i) ? (slot & ~4095u) * 14u + (slot & 4095u) * 6u : slot * 14u;
}

uint mobile_attributes(uint i) {
	uint slot = i & 0x7fffffffu;
	return mobile_split(i) ? (slot & ~4095u) * 14u + 4096u * 6u + (slot & 4095u) * 8u : slot * 14u + 3u;
}

uint mobile_lighting(uint i) {
	return mobile_attributes(i) + (mobile_split(i) ? 4u : 7u);
}

highp mat3x4 mobile_matrix(uint row) {
	return mat3x4(uintBitsToFloat(instances.rows[row]), uintBitsToFloat(instances.rows[row + 1u]), uintBitsToFloat(instances.rows[row + 2u]));
}

#define MOBILE_MODEL(i) mobile_matrix(mobile_motion(i))
#define MOBILE_PREVIOUS(i) mobile_matrix(mobile_motion(i) + (mobile_split(i) ? 3u : 7u))
#define MOBILE_AABB_POSITION(i) uintBitsToFloat(instances.rows[mobile_attributes(i)])
#define MOBILE_AABB_SIZE(i) uintBitsToFloat(instances.rows[mobile_attributes(i) + 1u].xyz)
#define MOBILE_FEEDBACK(i) instances.rows[mobile_attributes(i) + 1u].w
#define MOBILE_UV(i) uintBitsToFloat(instances.rows[mobile_attributes(i) + 2u])
#define MOBILE_FLAGS(i) instances.rows[mobile_attributes(i) + 3u].x
#define MOBILE_UNIFORMS(i) instances.rows[mobile_attributes(i) + 3u].y
#define MOBILE_GI(i) instances.rows[mobile_attributes(i) + 3u].z
#define MOBILE_LAYERS(i) instances.rows[mobile_attributes(i) + 3u].w
#define MOBILE_LIGHTMAP(i) uintBitsToFloat(instances.rows[mobile_lighting(i)])
#define MOBILE_PROBES(i) instances.rows[mobile_lighting(i) + 1u].xy
#define MOBILE_OMNI(i) instances.rows[mobile_lighting(i) + 1u].zw
#define MOBILE_SPOT(i) instances.rows[mobile_lighting(i) + 2u].xy
#define MOBILE_AREA(i) instances.rows[mobile_lighting(i) + 2u].zw
#define MOBILE_DECALS(i) instances.rows[mobile_lighting(i) + 3u].xy
#else
layout(set = 1, binding = 1, std430) buffer restrict readonly InstanceDataBuffer {
	InstanceData data[];
}
instances;

#define MOBILE_MODEL(i) instances.data[i].transform
#define MOBILE_PREVIOUS(i) instances.data[i].prev_transform
#define MOBILE_AABB_POSITION(i) instances.data[i].compressed_aabb_position_pad
#define MOBILE_AABB_SIZE(i) instances.data[i].compressed_aabb_size_pad
#define MOBILE_FEEDBACK(i) instances.data[i].material_feedback_index
#define MOBILE_UV(i) instances.data[i].uv_scale
#define MOBILE_FLAGS(i) instances.data[i].flags
#define MOBILE_UNIFORMS(i) instances.data[i].instance_uniforms_ofs
#define MOBILE_GI(i) instances.data[i].gi_offset
#define MOBILE_LAYERS(i) instances.data[i].layer_mask
#define MOBILE_LIGHTMAP(i) instances.data[i].lightmap_uv_scale
#define MOBILE_PROBES(i) instances.data[i].reflection_probes
#define MOBILE_OMNI(i) instances.data[i].INSTANCE_OMNI_LIGHTS
#define MOBILE_SPOT(i) instances.data[i].INSTANCE_SPOT_LIGHTS
#define MOBILE_AREA(i) instances.data[i].INSTANCE_AREA_LIGHTS
#define MOBILE_DECALS(i) instances.data[i].decals
#endif

layout(set = 1, binding = 26, std430) buffer restrict readonly InstanceSlotBuffer {
	uint data[];
}
instance_slots;

#ifdef USE_RADIANCE_OCTMAP_ARRAY

layout(set = 1, binding = 2) uniform texture2DArray radiance_octmap;

#else

layout(set = 1, binding = 2) uniform texture2D radiance_octmap;

#endif

layout(set = 1, binding = 3) uniform texture2DArray reflection_atlas;

layout(set = 1, binding = 4) uniform texture2D shadow_atlas;

layout(set = 1, binding = 5) uniform texture2D directional_shadow_atlas;

// this needs to change to providing just the lightmap we're using..
layout(set = 1, binding = 6) uniform texture2DArray lightmap_textures[MAX_LIGHTMAP_TEXTURES * 2];

#ifdef USE_MULTIVIEW
layout(set = 1, binding = 9) uniform texture2DArray depth_buffer;
layout(set = 1, binding = 10) uniform texture2DArray color_buffer;
#define multiviewSampler sampler2DArray
#else
layout(set = 1, binding = 9) uniform texture2D depth_buffer;
layout(set = 1, binding = 10) uniform texture2D color_buffer;
#define multiviewSampler sampler2D
#endif // USE_MULTIVIEW

layout(set = 1, binding = 11) uniform sampler decal_sampler;

layout(set = 1, binding = 12) uniform sampler light_projector_sampler;

layout(set = 1, binding = 13 + 0) uniform sampler SAMPLER_NEAREST_CLAMP;
layout(set = 1, binding = 13 + 1) uniform sampler SAMPLER_LINEAR_CLAMP;
layout(set = 1, binding = 13 + 2) uniform sampler SAMPLER_NEAREST_WITH_MIPMAPS_CLAMP;
layout(set = 1, binding = 13 + 3) uniform sampler SAMPLER_LINEAR_WITH_MIPMAPS_CLAMP;
layout(set = 1, binding = 13 + 4) uniform sampler SAMPLER_NEAREST_WITH_MIPMAPS_ANISOTROPIC_CLAMP;
layout(set = 1, binding = 13 + 5) uniform sampler SAMPLER_LINEAR_WITH_MIPMAPS_ANISOTROPIC_CLAMP;
layout(set = 1, binding = 13 + 6) uniform sampler SAMPLER_NEAREST_REPEAT;
layout(set = 1, binding = 13 + 7) uniform sampler SAMPLER_LINEAR_REPEAT;
layout(set = 1, binding = 13 + 8) uniform sampler SAMPLER_NEAREST_WITH_MIPMAPS_REPEAT;
layout(set = 1, binding = 13 + 9) uniform sampler SAMPLER_LINEAR_WITH_MIPMAPS_REPEAT;
layout(set = 1, binding = 13 + 10) uniform sampler SAMPLER_NEAREST_WITH_MIPMAPS_ANISOTROPIC_REPEAT;
layout(set = 1, binding = 13 + 11) uniform sampler SAMPLER_LINEAR_WITH_MIPMAPS_ANISOTROPIC_REPEAT;

#ifdef TEXTURE_STREAMING
// Texture streaming material feedback buffer access
layout(set = 1, binding = 25, std430) buffer restrict MaterialFeedbackBuffer {
	uint data[];
}
material_feedback;
#endif

/* Set 2 Skeleton & Instancing (can change per item) */

layout(set = 2, binding = 0, std430) restrict readonly buffer Transforms {
	vec4 data[];
}
transforms;

/* Set 3 User Material */
