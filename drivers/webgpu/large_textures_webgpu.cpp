/**************************************************************************/
/*  large_textures_webgpu.cpp                                             */
/**************************************************************************/
/*                         This file is part of:                          */
/*                             GODOT ENGINE                               */
/*                        https://godotengine.org                         */
/**************************************************************************/
/* Copyright (c) 2014-present Godot Engine contributors (see AUTHORS.md). */
/* Copyright (c) 2007-2014 Juan Linietsky, Ariel Manzur.                  */
/*                                                                        */
/* Permission is hereby granted, free of charge, to any person obtaining  */
/* a copy of this software and associated documentation files (the        */
/* "Software"), to deal in the Software without restriction, including    */
/* without limitation the rights to use, copy, modify, merge, publish,    */
/* distribute, sublicense, and/or sell copies of the Software, and to     */
/* permit persons to whom the Software is furnished to do so, subject to  */
/* the following conditions:                                              */
/*                                                                        */
/* The above copyright notice and this permission notice shall be         */
/* included in all copies or substantial portions of the Software.        */
/*                                                                        */
/* THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,        */
/* EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF     */
/* MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. */
/* IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY   */
/* CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,   */
/* TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE      */
/* SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.                 */
/**************************************************************************/

#include "large_textures_webgpu.h"

#include "file_access_streamed_webgpu.h"

#ifdef THREADS_ENABLED

#include "core/io/image.h"
#include "core/object/object.h"
#include "core/object/worker_thread_pool.h"
#include "core/os/mutex.h"
#include "scene/resources/compressed_texture.h"

struct LargeTexture {
	ObjectID id;
	String path;
	uint64_t position = 0;
	Ref<Image> image;
};

static Mutex large_textures_mutex;
static LocalVector<LargeTexture> large_textures_waiting;
// The one being read. One at a time: each is several megabytes to upload.
static LargeTexture large_texture;
static WorkerThreadPool::TaskID large_texture_task = WorkerThreadPool::INVALID_TASK_ID;

static void _wanted(CompressedTexture2D *p_texture, uint64_t p_pack_position) {
	LargeTexture texture;
	texture.id = p_texture->get_instance_id();
	texture.path = p_texture->get_load_path();
	texture.position = p_pack_position;
	MutexLock lock(large_textures_mutex);
	large_textures_waiting.push_back(texture);
}

static void _read(void *p_unused) {
	large_texture.image = CompressedTexture2D::load_with_large_sizes(large_texture.path);
}

void WebGPULargeTextures::start() {
	CompressedTexture2D::large_sizes_wanted = &_wanted;
	CompressedTexture2D::large_sizes_arrived = &FileAccessStreamedWebGPU::has_arrived;
}

void WebGPULargeTextures::update() {
	if (large_texture_task != WorkerThreadPool::INVALID_TASK_ID) {
		if (!WorkerThreadPool::get_singleton()->is_task_completed(large_texture_task)) {
			return;
		}
		WorkerThreadPool::get_singleton()->wait_for_task_completion(large_texture_task);
		large_texture_task = WorkerThreadPool::INVALID_TASK_ID;
		// Unless it was freed or loaded again meanwhile.
		Ref<CompressedTexture2D> texture = Object::cast_to<CompressedTexture2D>(ObjectDB::get_instance(large_texture.id));
		if (texture.is_valid() && texture->get_load_path() == large_texture.path) {
			texture->add_large_sizes(large_texture.image);
		}
		large_texture = LargeTexture();
		return;
	}
	MutexLock lock(large_textures_mutex);
	if (large_textures_waiting.is_empty()) {
		return;
	}
	uint32_t first = 0;
	for (uint32_t i = 1; i < large_textures_waiting.size(); i++) {
		if (large_textures_waiting[i].position < large_textures_waiting[first].position) {
			first = i;
		}
	}
	if (!FileAccessStreamedWebGPU::has_arrived(large_textures_waiting[first].position)) {
		return;
	}
	large_texture = large_textures_waiting[first];
	large_textures_waiting.remove_at_unordered(first);
	large_texture_task = WorkerThreadPool::get_singleton()->add_native_task(&_read, nullptr, false, "WebGPULargeTexture");
}

void WebGPULargeTextures::finish() {
	CompressedTexture2D::large_sizes_arrived = nullptr;
	CompressedTexture2D::large_sizes_wanted = nullptr;
	if (large_texture_task != WorkerThreadPool::INVALID_TASK_ID) {
		WorkerThreadPool::get_singleton()->wait_for_task_completion(large_texture_task);
		large_texture_task = WorkerThreadPool::INVALID_TASK_ID;
	}
	large_texture = LargeTexture();
	MutexLock lock(large_textures_mutex);
	large_textures_waiting.clear();
}

#else

void WebGPULargeTextures::start() {}
void WebGPULargeTextures::update() {}
void WebGPULargeTextures::finish() {}

#endif
