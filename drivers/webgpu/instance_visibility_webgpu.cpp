#include "instance_visibility_webgpu.h"
#ifdef WEBGPU_CLUSTER_VISIBILITY
#include "core/os/mutex.h"
#include "core/os/thread.h"

extern "C" {
int godot_js_instances_stream(uint32_t *p_counts);
int godot_js_instances_accept(uint32_t p_count);
int godot_js_instances_ready();
int godot_js_instances_submit(const void *p_input, const void *p_models, const void *p_dirty, uint32_t p_size, uint32_t p_runs, uintptr_t p_slots, uintptr_t p_commands);
void godot_js_instances_finish();
}

namespace WebGPUInstances {
namespace {
constexpr uint32_t CAP = 4096, MAX_RUNS = 256, MAX_MESHES = 64;
struct Box {
	Vector3 center;
	float valid = 0;
	Vector3 extent;
	float unused = 0;
};
struct Run {
	uint32_t first, count, indices, mesh;
};
struct Input {
	Projection clip;
	uint32_t order[CAP];
	Run runs[MAX_RUNS];
	Box bounds[MAX_MESHES][9];
};
static_assert(sizeof(Input) == 64 + CAP * 4 + MAX_RUNS * 16 + MAX_MESHES * 9 * 32);
struct Mesh {
	void *surface = nullptr;
	uint32_t count = 0;
};
struct Identity {
	uint64_t generation = 0;
	uint64_t version = 0;
	uint64_t fill = 0;
};
struct Scene {
	Input input = {};
	Projection models[CAP];
	Identity ids[CAP];
	uint8_t dirty[CAP] = {};
	Mesh meshes[MAX_MESHES];
	int16_t first_to_run[CAP];
	uint32_t count = 0;
	uint32_t runs = 0;
	uint64_t fill = 0;
	uint64_t generation = 0;
	uint64_t frame = UINT64_MAX;
	RID slots, commands;
};
Scene *scene = nullptr;
// Loader threads can only publish immutable conservative bounds. Surface
// removal and consumption use the same lock, so no detached work item can
// outlive a surface, even if the allocator immediately recycles its address.
struct Pending {
	Mesh mesh;
	Box boxes[9];
};
Mutex registration;
Pending pending[MAX_MESHES];
uint32_t queued = 0;
uint32_t selection[MAX_MESHES];
int selected = 0;

void install(const Pending &p) {
	if (!scene) {
		scene = memnew(Scene);
	}
	for (uint32_t m = 0; m < MAX_MESHES; m++) {
		if (!scene->meshes[m].surface) {
			memcpy(scene->input.bounds[m], p.boxes, sizeof(p.boxes));
			scene->meshes[m] = p.mesh;
			return;
		}
	}
}
} // namespace

void configure_streaming() {
	MutexLock lock(registration);
	selected = Thread::is_main_thread() ? godot_js_instances_stream(selection) : 0;
}

bool wants(uint32_t p_indices) {
	if (!Thread::is_main_thread()) {
		MutexLock lock(registration);
		for (int i = 0; i < selected; i++) {
			if (selection[i] == p_indices) {
				return queued < MAX_MESHES;
			}
		}
		return false;
	}
	return godot_js_instances_accept(p_indices) != 0;
}

void add(void *p_surface, const uint32_t *p_bounds, uint32_t p_leaves, uint32_t p_count) {
	if (!p_leaves) {
		return;
	}
	Pending entry;
	entry.mesh = { p_surface, p_count };
	// Partition complete, inflated leaves by the octant of their center.
	// A leaf crossing a split retains its full extent in its assigned child.
	AABB boxes[9];
	bool used[9] = {};
	for (int pass = 0; pass < 2; pass++) {
		const Vector3 pivot = boxes[0].get_center();
		for (uint32_t i = 0; i < p_leaves; i++) {
			Vector3 c, e;
			memcpy(&c, p_bounds + i * 8, 12);
			memcpy(&e, p_bounds + i * 8 + 4, 12);
			const int j = pass ? 1 + (c.x > pivot.x) + 2 * (c.y > pivot.y) + 4 * (c.z > pivot.z) : 0;
			const AABB b(c - e, e * 2);
			boxes[j] = used[j] ? boxes[j].merge(b) : b;
			used[j] = true;
		}
	}
	for (int j = 0; j < 9; j++) {
		const Vector3 center = boxes[j].get_center();
		const Vector3 extent = boxes[j].size * 0.5f + Vector3(0.002f, 0.002f, 0.002f);
		if (!center.is_finite() || !extent.is_finite()) {
			return;
		}
		entry.boxes[j] = { center, used[j] ? 1.0f : 0.0f, extent, 0 };
	}
	MutexLock lock(registration);
	if (Thread::is_main_thread()) {
		install(entry);
	} else if (selected && queued < MAX_MESHES) {
		pending[queued++] = entry;
	}
}

void remove(void *p_surface) {
	MutexLock lock(registration);
	for (uint32_t i = 0; i < queued; i++) {
		if (pending[i].mesh.surface == p_surface) {
			pending[i] = pending[--queued];
			break;
		}
	}
	if (scene) {
		for (Mesh &m : scene->meshes) {
			if (m.surface == p_surface) {
				m = Mesh();
				break;
			}
		}
	}
}

bool begin(const Projection &p_clip, const uint32_t *p_slots, uint32_t p_count) {
	if (!Thread::is_main_thread() || !p_count || p_count > CAP) {
		return false;
	}
	{
		MutexLock lock(registration);
		while (queued) {
			const Pending &entry = pending[--queued];
			if (godot_js_instances_accept(entry.mesh.count)) {
				install(entry);
			}
		}
	}
	if (!scene || !godot_js_instances_ready()) {
		return false;
	}
	Scene &s = *scene;
	if (s.frame == RD::get_singleton()->get_frames_drawn() || s.fill == UINT64_MAX) {
		return false;
	}
	for (int i = 0; i < 4; i++) {
		if (!p_clip.columns[i].is_finite()) {
			return false;
		}
	}
	s.fill++;
	s.count = p_count;
	s.runs = 0;
	s.input.clip = p_clip;
	memcpy(s.input.order, p_slots, p_count * 4);
	memset(s.first_to_run, 0xff, p_count * sizeof(int16_t));
	return true;
}

bool bucket(void *p_surface, uint32_t p_first, uint32_t p_count) {
	MutexLock lock(registration);
	Scene &s = *scene;
	if (p_count < 2 || p_count > 128 || p_first >= s.count || p_count > s.count - p_first || s.runs == MAX_RUNS) {
		return false;
	}
	for (uint32_t m = 0; m < MAX_MESHES; m++) {
		if (s.meshes[m].surface == p_surface) {
			s.input.runs[s.runs] = { p_first, p_count, s.meshes[m].count, m };
			s.first_to_run[p_first] = int16_t(s.runs++);
			return true;
		}
	}
	return false;
}

bool append(uint32_t p_element, uint32_t p_slot, uint64_t &r_generation, uint64_t p_version, const Transform3D &p_transform) {
	Scene &s = *scene;
	// Accept only the persistent owner, never an extra slot from a repeated fill.
	if (p_slot >= CAP || (s.input.order[p_element] & 0x7fffffffu) != p_slot || s.ids[p_slot].fill == s.fill) {
		return false;
	}
	if (!r_generation) {
		if (s.generation == UINT64_MAX) {
			return false;
		}
		r_generation = ++s.generation;
	}
	Identity &id = s.ids[p_slot];
	if (id.generation != r_generation || id.version != p_version) {
		if (!p_transform.is_finite()) {
			return false;
		}
		s.models[p_slot] = Projection(p_transform);
		s.dirty[p_slot] = 1;
	}
	id = { r_generation, p_version, s.fill };
	return true;
}

bool submit() {
	Scene &s = *scene;
	if (!s.runs) {
		return false;
	}
	RD *rd = RD::get_singleton();
	s.frame = rd->get_frames_drawn();
	// Dedicated GPU-only order buffer. Dynamic binding matches the existing
	// shader layout. Never map it or share the shadow/alpha pass slot list.
	if (!s.slots.is_valid()) {
		s.slots = rd->storage_buffer_create(CAP * 4, {}, 0, RD::BUFFER_CREATION_DYNAMIC_PERSISTENT_BIT);
	}
	if (!s.commands.is_valid()) {
		s.commands = rd->storage_buffer_create(MAX_RUNS * 32, {}, RD::STORAGE_BUFFER_USAGE_DISPATCH_INDIRECT);
	}
	if (!s.slots.is_valid() || !s.commands.is_valid()) {
		return false;
	}
	const uintptr_t order = rd->get_driver_resource(RD::DRIVER_RESOURCE_BUFFER, s.slots);
	const uintptr_t args = rd->get_driver_resource(RD::DRIVER_RESOURCE_BUFFER, s.commands);
	if (!order || !args || !godot_js_instances_submit(&s.input, s.models, s.dirty, s.count, s.runs, order, args)) {
		return false;
	}
	memset(s.dirty, 0, sizeof(s.dirty));
	return true;
}

int command(uint32_t p_first, uint32_t p_count) {
	const int i = p_first < scene->count ? scene->first_to_run[p_first] : -1;
	return i >= 0 && scene->input.runs[i].count == p_count ? i : -1;
}

RID slots() { return scene->slots; }
RID commands() { return scene->commands; }

void finish() {
	MutexLock lock(registration);
	selected = 0;
	queued = 0;
	if (scene) {
		if (scene->commands.is_valid()) {
			RD::get_singleton()->free_rid(scene->commands);
		}
		if (scene->slots.is_valid()) {
			RD::get_singleton()->free_rid(scene->slots);
		}
		memdelete(scene);
		scene = nullptr;
	}
	godot_js_instances_finish();
}
} // namespace WebGPUInstances
#endif
