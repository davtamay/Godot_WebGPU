/**************************************************************************/
/*  engine_splitter.h                                                     */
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

#include "core/string/ustring.h"
#include "core/templates/list.h"
#include "core/templates/vector.h"

// Cuts a finished web engine in two by what recorded runs of a game used (see
// platform/web/js/engine/split_engine.js), with Binaryen's wasm-split and
// wasm-dis. Emscripten ships them in upstream/bin.
class WebEngineSplitter {
	static Error _run(const String &p_tool, const List<String> &p_arguments, String &r_error);
	static Error _merge_recordings(const Vector<String> &p_recordings, Vector<uint8_t> &r_used, String &r_error);
	static Error _add_called_functions(const String &p_engine, Vector<uint8_t> &r_used, String &r_error);

public:
	static bool has_tools();
	// Writes an engine that records which functions run.
	static Error instrument(const String &p_engine, const String &p_recorder, String &r_error);
	// Replaces the engine by its first part and writes the rest beside it.
	static Error split(const String &p_engine, const String &p_rest, const Vector<String> &p_recordings, String &r_error);
	static Vector<String> find_recordings(const String &p_directory);
};
