#pragma once
#include "cluster_visibility_webgpu.h"

#ifdef WEBGPU_CLUSTER_VISIBILITY
namespace WebGPUInstances {
void configure_streaming();
bool wants(uint32_t p_indices);
void add(void *p_surface, const uint32_t *p_bounds, uint32_t p_leaves, uint32_t p_count);
void remove(void *p_surface);
bool begin(const Projection &p_clip, const uint32_t *p_slots, uint32_t p_count);
bool bucket(void *p_surface, uint32_t p_first, uint32_t p_count);
bool append(uint32_t p_element, uint32_t p_slot, uint64_t &r_generation, uint64_t p_version, const Transform3D &p_transform);
bool submit();
int command(uint32_t p_first, uint32_t p_count);
RID slots();
RID commands();
void finish();
} // namespace WebGPUInstances
#endif
