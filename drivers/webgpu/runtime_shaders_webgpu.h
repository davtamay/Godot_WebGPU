/**************************************************************************/
/*  runtime_shaders_webgpu.h                                              */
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

#pragma once

#ifdef WEBGPU_ENABLED

#include "core/string/ustring.h"
#include "core/templates/vector.h"

// Compiles shader variants that the export did not bake while the game runs.
// Nothing here knows about shader versions: ShaderRD asks for a variant by a
// number of its own and gets bytecode back for that number, or an error.
namespace WebGPURuntimeShaders {

struct Request {
	uint64_t id = 0;
	String name;
	// Complete GLSL, indexed by RenderingDeviceCommons::ShaderStage. Stages the
	// variant does not have are empty.
	Vector<String> stage_sources;
	Vector<uint64_t> dynamic_buffers;
};

enum Status {
	STATUS_COMPILED,
	// WebGPU cannot express the variant. The exporter leaves such a variant out
	// and keeps the others.
	STATUS_EXCLUDED,
	// The code has an error, or the compiler did not load or crashed.
	STATUS_FAILED,
};

struct Result {
	uint64_t id = 0;
	Status status = STATUS_FAILED;
	// What the exporter would have put into the cache.
	Vector<uint8_t> bytecode;
};

// Reads the page's configuration, on the render thread.
void initialize();

// Whether the export contains the compiler. Without it a miss is an error.
bool is_available();

// Fetches the compiler if the export asks for that ahead of the first miss.
void preload();

// Can be called from any thread. Every request gets exactly one result.
void request(const Request &p_request);

// Hands the next request to the compiler, on the render thread. Returns whether
// there was one. This and take_result() take a few milliseconds each, so the
// caller decides how many fit into a frame.
bool start_next();

// Takes one finished request, on the render thread.
bool take_result(Result &r_result);

} // namespace WebGPURuntimeShaders

#endif // WEBGPU_ENABLED
