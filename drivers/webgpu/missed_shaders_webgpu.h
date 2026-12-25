/**************************************************************************/
/*  missed_shaders_webgpu.h                                               */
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

// Development builds only: keeps the code of every material shader the export
// did not bake, so that the next export can bake it.
#if defined(WEBGPU_ENABLED) && defined(DEBUG_ENABLED)
#define WEBGPU_MISSED_SHADERS_ENABLED

#include "core/string/ustring.h"

namespace WebGPUMissedShaders {

// What a material's shader was made from: its code in Godot's shading language
// and the file it came from, if any. Both are shared strings, not copies.
struct Source {
	String code;
	String path;
};

// While one of these exists, shader versions set up on this thread belong to
// the given source. ShaderRD only ever sees the GLSL generated from it.
class SourceScope {
	const Source source;
	const Source *previous = nullptr;

public:
	SourceScope(const String &p_code, const String &p_path);
	~SourceScope();
};

// The source of the innermost scope, or an empty one.
Source get_current_source();

// Queues the source of a shader missing from the baked cache for the page, once,
// and reports it as an error unless it is compiled while the game runs. Can be
// called from any thread.
void report(const String &p_shader_name, const Source &p_source, bool p_is_compiled = false);

// Hands queued sources to the page. Called once per frame by the driver.
void flush();

} // namespace WebGPUMissedShaders

#endif // WEBGPU_ENABLED && DEBUG_ENABLED
