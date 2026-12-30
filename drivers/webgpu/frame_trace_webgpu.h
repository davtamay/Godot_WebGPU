#pragma once

#include <emscripten/emscripten.h>

// Written only inside the browser thread's driver guards. One fixed transfer
// per engine iteration. No queue fence, retained handle or asynchronous read.
namespace WebGPUFrameTrace {
enum Field {
	TEXTURE_MS,
	TEXTURE_BYTES,
	ARRAY_MS,
	ARRAY_BYTES,
	ARRAY_LAYERS,
	GEOMETRY_MS,
	GEOMETRY_BYTES,
	FLUSH_MS,
	PIPELINES,
	BUNDLE_BUILDS,
	BUNDLE_HITS,
	RENDER_SYNC_MS,
	RENDER_DRAW_MS,
	SUBMITS,
	ACQUIRED,
	NUM_FIELDS,
};
inline double sample[NUM_FIELDS] = {};
inline bool enabled = false;

inline void count(Field p_field) {
	if (enabled) {
		sample[p_field]++;
	}
}

struct Scope {
	Field field;
	double start;
	explicit Scope(Field p_field, bool p_active = enabled) :
			field(p_field), start(p_active ? emscripten_get_now() : -1) {}
	~Scope() {
		if (start >= 0) {
			sample[field] += emscripten_get_now() - start;
		}
	}
};
} // namespace WebGPUFrameTrace
