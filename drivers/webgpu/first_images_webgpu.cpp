/**************************************************************************/
/*  first_images_webgpu.cpp                                               */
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

#include "first_images_webgpu.h"

#include "modules/modules_enabled.gen.h" // For WebP.

#if defined(THREADS_ENABLED) && defined(MODULE_WEBP_ENABLED)

#include "core/config/engine.h"
#include "core/config/project_settings.h"
#include "core/io/file_access.h"
#include "core/io/resource_format_binary.h"
#include "core/io/resource_importer.h"
#include "core/io/resource_loader.h"
#include "core/io/resource_uid.h"
#include "core/object/worker_thread_pool.h"
#include "core/os/mutex.h"
#include "core/os/os.h"
#include "scene/resources/compressed_texture.h"

#include "modules/webp/webp_common.h"
#ifdef MODULE_ETCPAK_ENABLED
#include "modules/etcpak/image_decompress_etcpak.h"
#endif

extern "C" {
int godot_js_webgpu_use_first_images();
int godot_js_webgpu_image_plan(char *p_data, int p_capacity);
}

// Unpacked images waiting for the scene, at most. Without a limit a scene with
// hundreds of textures would hold all of them at once, where loading them one
// by one holds a single one.
static constexpr uint64_t MEMORY_LIMIT = 64 * 1024 * 1024;
// Finding the images reads small files on the thread the page waits for
// (3 ms for 12 files on a desktop); a large scene stops looking here.
static constexpr uint64_t SEARCH_LIMIT_USEC = 50 * 1000;

struct FirstImage {
	String path;
	uint64_t size = 0;
	Ref<Image> image;
	Ref<Image> fallback;
	Image::Format encoded = Image::FORMAT_MAX;
	WorkerThreadPool::TaskID task = WorkerThreadPool::INVALID_TASK_ID;
};

static Mutex first_images_mutex;
static HashMap<String, FirstImage *> first_images_started;
static List<FirstImage *> first_images_waiting;
static uint64_t first_images_memory = 0;
// A larger decoded queue is opt-in for recorded desktop WebGPU loads.
// Preserve the per-image cap and the ordinary 64 MiB queue everywhere else.
static uint64_t first_images_limit = MEMORY_LIMIT;
static bool first_images_active = false;
static bool record_images = false;
static bool replay_images = false;
static uint32_t images_taken = 0;

// One handoff from the CTEX reader to the actual RD format fallback. Retain a
// COW snapshot, not a path or recycled object pointer. Consume at most once.
static SafeFlag fallback_enabled;
static uint32_t fallback_taken = 0;
struct PendingFallback {
	Vector<uint8_t> blocks;
	Ref<Image> output;
	Image::Format encoded = Image::FORMAT_MAX;
};
static PendingFallback handoff;

Ref<Image> WebGPUFirstImages::take_fallback(const Ref<Image> &p_source, Image::Format p_format) {
	if (!fallback_enabled.is_set()) {
		return Ref<Image>();
	}
	MutexLock lock(first_images_mutex);
	if (!first_images_active || handoff.output.is_null() || p_source->ptr() != handoff.blocks.ptr() ||
			p_source->get_data_size() != handoff.blocks.size() || p_source->get_format() != handoff.encoded ||
			p_format != handoff.output->get_format() || p_source->get_width() != handoff.output->get_width() ||
			p_source->get_height() != handoff.output->get_height() || p_source->has_mipmaps() != handoff.output->has_mipmaps()) {
		return Ref<Image>();
	}
	Ref<Image> result = handoff.output;
	handoff = PendingFallback();
	fallback_taken++;
	return result;
}

static void _unpack(void *p_first_image) {
	FirstImage *first = static_cast<FirstImage *>(p_first_image);
	Ref<FileAccess> f = FileAccess::open(first->path, FileAccess::READ);
	if (f.is_valid()) {
		f->seek(CompressedTexture2D::IMAGE_OFFSET);
		first->image = CompressedTexture2D::load_image_from_file(f);
#ifdef MODULE_ETCPAK_ENABLED
		const Ref<Image> &source = first->image;
		if (first->encoded != Image::FORMAT_MAX && source.is_valid() && source->get_format() == first->encoded) {
			// Same decoder and target as duplicate_decompress_and_convert. Do not
			// mutate the compressed resource or depend on late module registration.
			Ref<Image> tmp = Image::create_from_data(source->get_width(), source->get_height(), source->has_mipmaps(), first->encoded, source->get_data());
			if (tmp.is_valid()) {
				_decompress_etc(tmp.ptr());
				if (tmp->get_format() == Image::FORMAT_RGBA8) {
					if (first->encoded == Image::FORMAT_ETC2_RG11) {
						tmp->convert(Image::FORMAT_RG8);
					}
					first->fallback = tmp;
				}
			}
		}
#endif
	}
}

// Call with the mutex locked.
static void _start_waiting() {
	while (!first_images_waiting.is_empty()) {
		FirstImage *first = first_images_waiting.front()->get();
		if (first_images_memory + first->size > first_images_limit) {
			return; // Continues when the scene has taken some.
		}
		first_images_waiting.pop_front();
		first_images_memory += first->size;
		first_images_started.insert(first->path, first);
		first->task = WorkerThreadPool::get_singleton()->add_native_task(&_unpack, first, true, "WebGPUFirstImage");
	}
}

static Ref<Image> _take(const String &p_path) {
	FirstImage *first = nullptr;
	{
		MutexLock lock(first_images_mutex);
		if (!first_images_active) {
			return Ref<Image>();
		}
		if (record_images && p_path.begins_with("res://.godot/imported/")) {
			print_line("WGPU_IMAGE " + p_path);
		}
		FirstImage **started = first_images_started.getptr(p_path);
		if (started == nullptr) {
			// Not started: the caller unpacks it, so nobody else should.
			for (List<FirstImage *>::Element *E = first_images_waiting.front(); E; E = E->next()) {
				if (E->get()->path == p_path) {
					memdelete(E->get());
					E->erase();
					break;
				}
			}
			return Ref<Image>();
		}
		first = *started;
		first_images_started.erase(p_path);
	}
	WorkerThreadPool::get_singleton()->wait_for_task_completion(first->task);
	Ref<Image> image = first->image;
	MutexLock lock(first_images_mutex);
	if (replay_images && image.is_valid()) {
		images_taken++;
	}
	if (first_images_active && first->fallback.is_valid() && image.is_valid()) {
		handoff.blocks = image->get_data();
		handoff.output = first->fallback;
		handoff.encoded = first->encoded;
	}
	first_images_memory -= first->size;
	memdelete(first);
	_start_waiting();
	return image;
}

void WebGPUFirstImages::start() {
	if (first_images_active || Engine::get_singleton()->is_editor_hint() || WorkerThreadPool::get_singleton()->get_thread_count() < 1 || godot_js_webgpu_use_first_images() == 0) {
		return;
	}
	const uint64_t begin = OS::get_singleton()->get_ticks_usec();

	// The main scene and the autoloads, with everything they refer to. File
	// types are registered after the renderer, so this asks the readers of
	// imported and of binary files, which is what an exported scene is.
	Ref<ResourceFormatLoaderBinary> binary;
	binary.instantiate();
	List<String> pending;
	HashSet<String> seen;
	for (const KeyValue<StringName, ProjectSettings::AutoloadInfo> &autoload : ProjectSettings::get_singleton()->get_autoload_list()) {
		pending.push_back(autoload.value.path);
	}
	pending.push_back(GLOBAL_GET("application/run/main_scene"));
	// Dynamic loads are invisible in the static dependency graph. Add only
	// recorded directories' imported textures, then use the same decoder,
	// file checks, memory limit, worker ownership and demand fallback.
	Vector<char> plan;
	plan.resize(16384);
	const int length = godot_js_webgpu_image_plan(plan.ptrw(), plan.size());
	record_images = length == -1;
	replay_images = length > 0 && length < plan.size();
	images_taken = 0;
	fallback_taken = 0;
#ifdef MODULE_ETCPAK_ENABLED
	const int mode = replay_images ? godot_js_webgpu_use_first_images() : 0;
	first_images_limit = mode == 3 ? 3 * MEMORY_LIMIT : MEMORY_LIMIT;
	if (mode == 2 || mode == 3) {
		fallback_enabled.set();
	}
#endif
	if (replay_images) {
		for (const String &path : String::utf8(plan.ptr(), length).split("\n", false)) {
			pending.push_back(path);
		}
	}
	uint32_t found = 0;
	Image::webp_unpacker = WebPCommon::_webp_unpack; // Registered after the renderer, too.
	first_images_active = true;
	CompressedTexture2D::unpacked_image = &_take;
	while (!pending.is_empty() && OS::get_singleton()->get_ticks_usec() - begin < SEARCH_LIMIT_USEC) {
		String path = pending.front()->get();
		pending.pop_front();
		if (path.contains("::")) {
			path = path.get_slice("::", 2); // uid::type::path
		}
		path = ResourceUID::ensure_path_nocheck(path);
		if (path.is_empty() || seen.has(path)) {
			continue;
		}
		const bool imported = replay_images && path.begins_with("res://.godot/imported/") && path.ends_with(".ctex");
		if (!imported) {
			seen.insert(path);
		}
		String file = imported ? path : ResourceFormatImporter::get_singleton()->get_internal_resource_path(path);
		if (file.is_empty()) {
			file = ResourceLoader::path_remap(path);
		}
		const String extension = file.get_extension();
		if (extension == "scn" || extension == "res") {
			if (FileAccess::exists(file)) {
				binary->get_dependencies(file, &pending);
			}
		} else if (extension == "ctex" && !seen.has(file)) {
			seen.insert(file);
			Ref<FileAccess> f = FileAccess::open(file, FileAccess::READ);
			if (f.is_null()) {
				continue;
			}
			f->seek(CompressedTexture2D::IMAGE_OFFSET);
			const uint32_t type = f->get_32();
			const bool raw = type == CompressedTexture2D::DATA_FORMAT_IMAGE && imported && fallback_enabled.is_set();
			if (!raw && type != CompressedTexture2D::DATA_FORMAT_WEBP) {
				continue;
			}
			const int w = f->get_16();
			const int h = f->get_16();
			uint64_t budget = uint64_t(w) * h * 6;
			Image::Format encoded = Image::FORMAT_MAX;
			if (raw) {
				const uint32_t levels = f->get_32();
				const uint32_t fmt = f->get_32();
				if (w < 128 || w > 2048 || h != w || (w & (w - 1)) != 0 ||
						(levels && levels != uint32_t(Image::get_image_required_mipmaps(w, h, Image::FORMAT_RGBA8))) ||
						(fmt != Image::FORMAT_ETC2_RG11 && fmt != Image::FORMAT_ETC2_RGB8 && fmt != Image::FORMAT_ETC2_RGBA8)) {
					continue;
				}
				encoded = Image::Format(fmt);
				const uint64_t bytes = Image::get_image_data_size(w, h, encoded, levels != 0);
				if (f->get_length() != f->get_position() + bytes) {
					continue;
				}
				// Include the compressed input, RGBA scratch, and any RG conversion.
				budget = bytes + Image::get_image_data_size(w, h, Image::FORMAT_RGBA8, levels != 0);
				if (encoded == Image::FORMAT_ETC2_RG11) {
					budget += Image::get_image_data_size(w, h, Image::FORMAT_RG8, levels != 0);
				}
			}
			FirstImage *first = memnew(FirstImage);
			first->encoded = encoded;
			first->path = file;
			first->size = budget;
			if (!first->size) {
				memdelete(first);
				continue;
			}
			if (first->size > MEMORY_LIMIT) {
				memdelete(first);
				continue;
			}
			found++;
			MutexLock lock(first_images_mutex);
			first_images_waiting.push_back(first);
			_start_waiting();
		}
	}
	print_verbose(vformat("WebGPU: unpacking %d images of the first scene while the renderer starts (found in %d us).", found, OS::get_singleton()->get_ticks_usec() - begin));
}

void WebGPUFirstImages::finish() {
	LocalVector<FirstImage *> unused;
	{
		MutexLock lock(first_images_mutex);
		if (!first_images_active) {
			return;
		}
		first_images_active = false;
		first_images_limit = MEMORY_LIMIT;
		if (fallback_enabled.clear_if_set()) {
			print_line(vformat("WGPU_FALLBACK consumed=%d", fallback_taken));
		}
		handoff = PendingFallback();
		for (FirstImage *first : first_images_waiting) {
			memdelete(first);
		}
		first_images_waiting.clear();
		for (const KeyValue<String, FirstImage *> &started : first_images_started) {
			unused.push_back(started.value);
		}
		first_images_started.clear();
		if (replay_images) {
			print_line(vformat("WGPU_IMAGES consumed=%d", images_taken));
		}
		record_images = false;
		replay_images = false;
	}
	for (FirstImage *first : unused) {
		WorkerThreadPool::get_singleton()->wait_for_task_completion(first->task);
		MutexLock lock(first_images_mutex);
		first_images_memory -= first->size;
		memdelete(first);
	}
}

#else

void WebGPUFirstImages::start() {}
Ref<Image> WebGPUFirstImages::take_fallback(const Ref<Image> &, Image::Format) { return Ref<Image>(); }
void WebGPUFirstImages::finish() {}

#endif
