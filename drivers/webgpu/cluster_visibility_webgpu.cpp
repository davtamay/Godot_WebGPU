#include "cluster_visibility_webgpu.h"
#include "instance_visibility_webgpu.h"

#ifdef WEBGPU_CLUSTER_VISIBILITY
#include "core/os/thread.h"

extern "C" {
int godot_js_cluster_accept(int p_count);
int godot_js_cluster_add(void *p_id, const uint32_t *p_source, int p_words, int p_count);
void godot_js_cluster_remove(void *p_id);
int godot_js_cluster_ready();
int godot_js_cluster_submit(const void *p_jobs, int p_count, uintptr_t p_index, uintptr_t p_args);
void godot_js_cluster_finish();
}

namespace WebGPUClusters {
constexpr uint32_t TRIANGLES = 128;
constexpr uint32_t MAX_JOBS = 256;
constexpr uint32_t MAX_INDICES = 12 * 1024 * 1024;
static HashMap<void *, uint32_t> surfaces;
static RID index_buffer;
static RID index_array;
static RID commands;
static uint64_t frame = UINT64_MAX;
struct Job {
	Projection clip;
	uint32_t source;
	uint32_t first;
	uint32_t slot;
	uint32_t count;
};
static_assert(sizeof(Job) == 80);
static Job jobs[MAX_JOBS];
static uint32_t used = 0;
static uint32_t total = 0;
static HashMap<uint32_t, int> slots;

void add(void *p_surface, int p_vertices, int p_count, const Vector<uint8_t> &p_positions, const Vector<uint8_t> &p_indices, const AABB *p_box) {
	if (p_count < 3 * 1024 || p_count > int(3 * TRIANGLES * 1024) || p_count % 3 || p_vertices <= 0 ||
			p_positions.size() / (p_box ? 8 : 12) < p_vertices || p_indices.size() != p_count * (p_vertices <= 65536 ? 2 : 4)) {
		return;
	}
	const bool instances = WebGPUInstances::wants(p_count);
	if (!instances && (!Thread::is_main_thread() || !godot_js_cluster_accept(p_count))) {
		return;
	}
	// Imported triangle order is authoritative, including shared edges and ties.
	// Each leaf encloses one contiguous patch of the locality-optimized index list.
	const uint32_t groups = (p_count + TRIANGLES * 3 - 1) / (TRIANGLES * 3);
	Vector<uint32_t> words;
	const uint32_t base = instances ? 0 : p_count;
	words.resize(base + groups * 8);
	uint32_t *dst = words.ptrw();
	const uint8_t *vb = p_positions.ptr();
	const uint8_t *ib = p_indices.ptr();
	for (uint32_t g = 0; g < groups; g++) {
		AABB box;
		const uint32_t first = g * TRIANGLES * 3;
		for (uint32_t j = first; j < MIN(first + TRIANGLES * 3, uint32_t(p_count)); j++) {
			const uint32_t ix = p_vertices <= 65536 ? reinterpret_cast<const uint16_t *>(ib)[j] : reinterpret_cast<const uint32_t *>(ib)[j];
			if (ix >= uint32_t(p_vertices)) {
				return;
			}
			if (!instances) {
				dst[j] = ix;
			}
			Vector3 v;
			if (p_box) {
				const uint16_t *q = reinterpret_cast<const uint16_t *>(vb) + ix * 4;
				v = p_box->position + p_box->size * (Vector3(q[0], q[1], q[2]) / 65535.0f);
			} else {
				memcpy(&v, vb + ix * 12, 12);
			}
			if (!v.is_finite()) {
				return;
			}
			if (j == first) {
				box.position = v;
			} else {
				box.expand_to(v);
			}
		}
		const Vector3 center = box.get_center();
		const Vector3 extent = box.size * 0.5f + Vector3(0.002f, 0.002f, 0.002f);
		uint32_t *bounds = dst + base + g * 8;
		memcpy(bounds, &center, 12);
		memcpy(bounds + 4, &extent, 12);
		bounds[3] = bounds[7] = 0;
	}
	if (instances) {
		WebGPUInstances::add(p_surface, dst, groups, p_count);
		return;
	}
	if (godot_js_cluster_add(p_surface, dst, words.size(), p_count)) {
		surfaces.insert(p_surface, p_count);
	}
}

void remove(void *p_surface) {
	WebGPUInstances::remove(p_surface);
	if (surfaces.erase(p_surface)) {
		godot_js_cluster_remove(p_surface);
	}
}

bool begin() {
	RD *rd = RD::get_singleton();
	if (surfaces.is_empty() || !Thread::is_main_thread() || frame == rd->get_frames_drawn() || !godot_js_cluster_ready()) {
		return false;
	}
	if (index_buffer.is_null()) {
		index_buffer = rd->index_buffer_create(MAX_INDICES, RD::INDEX_BUFFER_FORMAT_UINT32, {}, false, RD::BUFFER_CREATION_AS_STORAGE_BIT);
		if (index_buffer.is_valid()) {
			index_array = rd->index_array_create(index_buffer, 0, MAX_INDICES);
			commands = rd->storage_buffer_create(MAX_JOBS * 32, {}, RD::STORAGE_BUFFER_USAGE_DISPATCH_INDIRECT);
		}
	}
	slots.clear();
	used = total = 0;
	return index_array.is_valid() && commands.is_valid();
}

bool accepts(void *p_surface, uint32_t p_count) {
	const uint32_t *n = surfaces.getptr(p_surface);
	return n && p_count && p_count <= MAX_JOBS - used && *n <= (MAX_INDICES - total) / p_count;
}

bool append(void *p_surface, const Projection &p_clip, uint32_t p_element) {
	for (int i = 0; i < 4; i++) {
		if (!p_clip.columns[i].is_finite()) {
			return false;
		}
	}
	const uint32_t count = surfaces[p_surface];
	jobs[used] = { p_clip, uint32_t(uintptr_t(p_surface)), total, used, count };
	slots.insert(p_element, used);
	used++;
	total += count;
	return true;
}

bool dispatch() {
	if (used == 0) {
		return false;
	}
	RD *rd = RD::get_singleton();
	frame = rd->get_frames_drawn();
	const uintptr_t out = rd->get_driver_resource(RD::DRIVER_RESOURCE_BUFFER, index_buffer);
	const uintptr_t args = rd->get_driver_resource(RD::DRIVER_RESOURCE_BUFFER, commands);
	return out && args && godot_js_cluster_submit(jobs, used, out, args);
}

int slot(uint32_t p_element) {
	const int *found = slots.getptr(p_element);
	return found ? *found : -1;
}

RID indices() { return index_array; }
RID arguments() { return commands; }

void finish() {
	if (commands.is_valid()) {
		RD::get_singleton()->free_rid(commands);
	}
	if (index_buffer.is_valid()) {
		RD::get_singleton()->free_rid(index_buffer);
	}
	commands = index_buffer = index_array = RID();
	slots.clear();
	surfaces.clear();
	frame = UINT64_MAX;
	godot_js_cluster_finish();
}
} // namespace WebGPUClusters
#endif
