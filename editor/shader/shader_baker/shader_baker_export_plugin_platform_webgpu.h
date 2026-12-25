/**************************************************************************/
/*  shader_baker_export_plugin_platform_webgpu.h                          */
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

#include "editor/export/shader_baker/shader_baker_export_plugin.h"

class ShaderBakerExportPluginPlatformWebGPU : public ShaderBakerExportPluginPlatform {
	GDSOFTCLASS(ShaderBakerExportPluginPlatformWebGPU, ShaderBakerExportPluginPlatform);

public:
	virtual RenderingShaderContainerFormat *create_shader_container_format(const Ref<EditorExportPlatform> &p_platform, const Ref<EditorExportPreset> &p_preset) override;
	virtual bool matches_driver(const String &p_driver) override;
	virtual bool skips_variant(const Vector<String> &p_stage_sources) const override;
	virtual bool bakes_disabled_groups() const override;
	virtual void prepare_stage_sources(Vector<String> &r_sources) const override;
	virtual PackedByteArray load_baked_shader(const String &p_name, const Vector<String> &p_stage_sources, const Vector<uint64_t> &p_dynamic_buffers) const override;
	virtual void store_baked_shader(const String &p_name, const Vector<String> &p_stage_sources, const Vector<uint64_t> &p_dynamic_buffers, const PackedByteArray &p_bytes) const override;
	virtual PackedByteArray pack_cache_file(const PackedByteArray &p_bytes) const override;
	virtual PackedStringArray get_extra_files() const override;
	virtual PackedStringArray get_extra_shader_codes(bool p_debug) override;
	virtual void finish_bake(const Vector<PackedByteArray> &p_cache_files) override;

	// Writes the project's recorded pipeline pack to p_target with a trimmed
	// version of its shaders added. False when nothing was written: the
	// tools are not there, or no shader got smaller.
	static bool trim_pipeline_pack(const String &p_source, const String &p_target, String &r_report);

	// What a web export does about shaders that were not baked.
	enum MissedShaders {
		MISSED_SHADERS_OFF,
		MISSED_SHADERS_AUTOMATIC,
		MISSED_SHADERS_PRELOAD,
	};
	// Checks the shader module that the web template left at p_base_path and
	// returns what the page has to know about it. Empty when the export has
	// none; its files are removed then. r_warning says why, unless it is off.
	static Dictionary prepare_shader_module(const String &p_base_path, MissedShaders p_mode, String &r_warning);

private:
	struct TrimJob {
		String code;
		String entry_point;
		String overrides;
		bool fragment = false;
		String trimmed_code;
		String trimmed_entry_point;
	};
	struct TrimBatch {
		String tint_path;
		String optimizer_path;
		LocalVector<TrimJob> jobs;
		void run(uint32_t p_index, void *p_userdata);
	};

	// Results of earlier exports of any project, by a hash of everything that
	// goes into them. Empty: nothing is kept.
	String baked_shader_dir;
	void _open_baked_shader_dir(const Vector<String> &p_tools);
	String _get_baked_shader_path(const String &p_name, const Vector<String> &p_stage_sources, const Vector<uint64_t> &p_dynamic_buffers) const;

	Ref<EditorExportPlatform> export_platform;
	Ref<EditorExportPreset> export_preset;
	bool debug_export = false;
};
