/**************************************************************************/
/*  file_access_streamed_webgpu.cpp                                       */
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

#include "file_access_streamed_webgpu.h"

#include "core/os/os.h"
#include "core/os/thread.h"
#include "core/templates/safe_refcount.h"

extern "C" {
int godot_js_webgpu_pack_arrived(double p_position);
}

static String streamed_pack;
static SafeFlag streamed_pack_whole;

void FileAccessStreamedWebGPU::start(const String &p_pack) {
	streamed_pack = p_pack.get_file();
	FileAccess::make_default<FileAccessStreamedWebGPU>(FileAccess::ACCESS_RESOURCES);
	FileAccess::make_default<FileAccessStreamedWebGPU>(FileAccess::ACCESS_FILESYSTEM);
}

bool FileAccessStreamedWebGPU::has_arrived(uint64_t p_pack_position) {
	if (streamed_pack_whole.is_set()) {
		return true;
	}
	const int arrived = godot_js_webgpu_pack_arrived(p_pack_position);
	if (arrived == 2) {
		streamed_pack_whole.set();
	}
	return arrived != 0;
}

Error FileAccessStreamedWebGPU::open_internal(const String &p_path, int p_mode_flags) {
	streamed = !streamed_pack_whole.is_set() && p_path.get_file() == streamed_pack;
	return FileAccessUnix::open_internal(p_path, p_mode_flags);
}

uint64_t FileAccessStreamedWebGPU::get_buffer(uint8_t *p_dst, uint64_t p_length) const {
	if (streamed && !Thread::is_main_thread()) {
		const uint64_t end = get_position() + p_length;
		while (!has_arrived(end)) {
			OS::get_singleton()->delay_usec(10000);
		}
	}
	return FileAccessUnix::get_buffer(p_dst, p_length);
}
