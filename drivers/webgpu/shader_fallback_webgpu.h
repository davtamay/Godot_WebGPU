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
// runs. What is asked for and answered is one variant of a shader, under the
// name of its baked cache file and its index in it: a scene shader has dozens,
// and a game draws with two or three. The page answers with the shader itself, from an
// earlier visit, or with what its shader module made of the GLSL.
//
// Nothing here refers to a shader version, which can change or be freed while
// it waits, only to the material storage's shader.
//
// Off, at no cost, unless the export contains the shader module, or the page
// provides __godotWebGPUShaderFallback() itself (see library_godot_webgpu.js).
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

enum State {
	STATE_UNKNOWN, // Not asked for yet.
	STATE_WAITING,
	STATE_READY,
	STATE_FAILED,
};

// What is known about a variant. While it waits, p_shader waits for it. When
// it is ready, r_binary is what an export would have baked. Any thread.
State find(const String &p_variant, RID p_shader, Vector<uint8_t> &r_binary);

// Asks for a variant that is unknown, which p_shader waits for from now on.
// p_stage_sources: the GLSL by stage, as ShaderRD builds it. Any thread.
void request(const String &p_variant, RID p_shader, const String &p_name, const Vector<String> &p_stage_sources, const Vector<uint64_t> &p_dynamic_buffers);

// The shader no longer waits for what it asked for: its code is being set.
void forget(RID p_shader);
bool is_waiting(RID p_shader);

// How many variants were asked for and not handed out yet. Any thread, and does
// not wait for update().
uint32_t get_pending_count();

// Render thread. Exchanges requests and answers with the page: at most one step
// of each kind per call, which takes a few milliseconds. r_worked: there was
// something to do, so there may be more. p_new_frame: the first call of a frame.
// r_waiting: shaders that asked for something since the last call. r_answered:
// shaders that something they asked for is known of now, which waits while the
// pipelines it leads to could not compile safely. Returns whether any shader
// still waits.
bool update(bool p_new_frame, LocalVector<RID> &r_waiting, LocalVector<RID> &r_answered, bool &r_worked);

} // namespace WebGPUShaderFallback

#endif // WEBGPU_ENABLED
