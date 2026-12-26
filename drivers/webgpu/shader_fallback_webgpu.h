/**************************************************************************/
/*  shader_fallback_webgpu.h                                              */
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
#include "core/templates/local_vector.h"
#include "core/templates/rid.h"
#include "core/templates/vector.h"

// Material shaders the export did not bake, supplied by the page while the game
// runs. The page answers with the file the export would have shipped, and the
// material's shader is then set up again, which finds it. So nothing here
// refers to a shader version, which can change or be freed while it waits.
//
// Off, at no cost, unless the page provides __godotWebGPUShaderFallback(path),
// which returns a promise of the file's bytes, or of null when there is none.
namespace WebGPUShaderFallback {

// Called once by the driver, before the first shader is set up.
void initialize();
bool is_enabled();

// While one of these exists, shader versions set up on this thread belong to
// the given shader of the material storage. Only those can wait: the engine's
// own shaders are needed at once.
class MaterialScope {
	const RID previous;

public:
	MaterialScope(RID p_shader);
	~MaterialScope();
};

// The shader of the innermost scope, or a null RID.
RID get_current_shader();

// Asks for a baked cache file on behalf of a shader. Returns false when there
// is nothing to wait for: the page has already answered. Any thread.
bool request(const String &p_file, RID p_shader);

// A file the page supplied, or an empty vector. Kept for the session, as a
// material made in code is often freed and made again. Any thread.
Vector<uint8_t> get_file(const String &p_file);

// The shader no longer waits for what it asked for: its code is being set.
void forget(RID p_shader);

// Render thread, once or more per frame. Exchanges requests and answers with
// the page. r_waiting: shaders that began to wait since the last call.
// r_answered: shaders with nothing left to wait for, to be set up again.
// Returns whether any shader still waits.
bool update(LocalVector<RID> &r_waiting, LocalVector<RID> &r_answered);

} // namespace WebGPUShaderFallback

#endif // WEBGPU_ENABLED
