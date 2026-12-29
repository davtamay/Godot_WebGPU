#pragma once

#if defined(WEB_ENABLED) && defined(WEBGPU_ENABLED) && !defined(PROXY_TO_PTHREAD_ENABLED) && !defined(REAL_T_IS_DOUBLE)
#define WEBGPU_CLUSTER_VISIBILITY
#include "servers/rendering/rendering_device.h"

// Each draw retains the original instance slot, shaders, vertex data and material.
// Only the triangle list is compacted. Main render thread, one ordinary view.
namespace WebGPUClusters {
void add(void *p_surface, int p_vertices, int p_count, const Vector<uint8_t> &p_positions, const Vector<uint8_t> &p_indices, const AABB *p_box);
void remove(void *p_surface);
bool begin();
bool accepts(void *p_surface, uint32_t p_count);
bool append(void *p_surface, const Projection &p_clip, uint32_t p_element);
bool dispatch();
int slot(uint32_t p_element);
RID indices();
RID arguments();
void finish();
} // namespace WebGPUClusters
#endif
