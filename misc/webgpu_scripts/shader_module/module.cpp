// The run-time shader fallback's compiler: the GLSL stages of one shader variant
// in, WGSL out.
//
// Same steps as an export: glslang with the options of modules/glslang, the
// exporter's SPIR-V passes (shader_passes_webgpu.cpp), Tint with the options the baker
// passes on its command line. The untouched SPIR-V is returned as well,
// because the engine reflects the shader's bindings from it.

#include "core/templates/vector.h"
#include "drivers/webgpu/shader_passes_webgpu.h"
#include "drivers/webgpu/spirv_preprocess.h"

#include <glslang/Public/ResourceLimits.h>
#include <glslang/Public/ShaderLang.h>
#include <glslang/SPIRV/GlslangToSpv.h>

#include "src/tint/lang/core/ir/module.h"
#include "src/tint/lang/spirv/reader/reader.h"
#include "src/tint/lang/wgsl/writer/writer.h"

#include <emscripten/emscripten.h>

#include <cstdio>
#include <string>
#include <vector>

// The engine's error macros, without the engine.
static std::string pass_errors;

void _err_print_error(const char *p_function, const char *p_file, int p_line, const char *p_error, bool p_editor_notify, ErrorHandlerType p_type) {
	pass_errors += std::string(p_function) + ": " + p_error + "\n";
}

void _err_print_error(const char *p_function, const char *p_file, int p_line, const char *p_error, const char *p_message, bool p_editor_notify, ErrorHandlerType p_type) {
	_err_print_error(p_function, p_file, p_line, p_error, p_editor_notify, p_type);
}

void _err_print_index_error(const char *p_function, const char *p_file, int p_line, int64_t p_index, int64_t p_size, const char *p_index_str, const char *p_size_str, const char *p_message, bool p_editor_notify, bool p_fatal) {
	_err_print_error(p_function, p_file, p_line, p_index_str, p_editor_notify, ERR_HANDLER_ERROR);
}

void _err_flush_stdout() {}

bool is_print_verbose_enabled() {
	return false;
}

enum Status {
	STATUS_OK,
	STATUS_GLSL_ERROR,
	STATUS_PASS_ERROR,
	STATUS_TINT_ERROR,
};

struct Stage {
	EShLanguage language = EShLangVertex;
	std::string glsl;
	std::vector<uint32_t> spirv;
	std::string wgsl;
};

struct Output {
	std::vector<Stage> stages;
	std::string log;
	double glslang_ms = 0;
	double passes_ms = 0;
	double tint_ms = 0;
};

static Output output;

// What the exporter's glslang is called with (modules/glslang), whichever
// driver the editor runs on.
static const int CLIENT_VERSION = 100;
static const int SPIRV_VERSION = glslang::EShTargetSpv_1_3;

static bool glsl_to_spirv(Stage &r_stage) {
	static const bool initialized = glslang::InitializeProcess();
	(void)initialized;

	const char *source = r_stage.glsl.c_str();
	glslang::TShader shader(r_stage.language);
	shader.setStrings(&source, 1);
	shader.setEnvInput(glslang::EShSourceGlsl, r_stage.language, glslang::EShClientVulkan, 100);
	shader.setEnvClient(glslang::EShClientVulkan, (glslang::EShTargetClientVersion)CLIENT_VERSION);
	shader.setEnvTarget(glslang::EShTargetSpv, (glslang::EShTargetLanguageVersion)SPIRV_VERSION);

	const EShMessages messages = (EShMessages)(EShMsgSpvRules | EShMsgVulkanRules);
	if (!shader.parse(GetDefaultResources(), 100, false, messages)) {
		output.log = shader.getInfoLog();
		return false;
	}
	glslang::TProgram program;
	program.addShader(&shader);
	if (!program.link(messages)) {
		output.log = program.getInfoLog();
		return false;
	}
	spv::SpvBuildLogger logger;
	glslang::SpvOptions options;
	glslang::GlslangToSpv(*program.getIntermediate(r_stage.language), r_stage.spirv, &logger, &options);
	return !r_stage.spirv.empty();
}

static bool spirv_to_wgsl(const Vector<uint8_t> &p_spirv, std::string &r_wgsl) {
	const uint32_t *words = (const uint32_t *)p_spirv.ptr();
	auto ir = tint::spirv::reader::ReadIR(std::vector<uint32_t>(words, words + p_spirv.size() / 4));
	if (ir != tint::Success) {
		output.log = ir.Failure().reason;
		return false;
	}
	tint::wgsl::writer::Options options;
	options.allow_non_uniform_derivatives = true;
	options.allowed_features = tint::wgsl::AllowedFeatures::Everything();
	auto wgsl = tint::wgsl::writer::WgslFromIR(ir.Get(), options);
	if (wgsl != tint::Success) {
		output.log = wgsl.Failure().reason;
		return false;
	}
	r_wgsl = std::move(wgsl->wgsl);
	return true;
}

extern "C" {

EMSCRIPTEN_KEEPALIVE void shader_module_begin() {
	output = Output();
	pass_errors.clear();
}

// p_stage is RenderingDeviceCommons::ShaderStage.
EMSCRIPTEN_KEEPALIVE int shader_module_add_stage(int p_stage, const char *p_source) {
	static const EShLanguage languages[] = { EShLangVertex, EShLangFragment, EShLangTessControl, EShLangTessEvaluation, EShLangCompute };
	if (p_stage < 0 || p_stage >= (int)(sizeof(languages) / sizeof(languages[0]))) {
		return 0;
	}
	Stage stage;
	stage.language = languages[p_stage];
	stage.glsl = p_source;
	output.stages.push_back(std::move(stage));
	return 1;
}

// Compiles the stages of one shader variant, which belong together: the passes
// fit a vertex stage to its fragment stage.
EMSCRIPTEN_KEEPALIVE int shader_module_compile() {
	double start = emscripten_get_now();
	for (Stage &stage : output.stages) {
		if (!glsl_to_spirv(stage)) {
			return STATUS_GLSL_ERROR;
		}
	}
	double end = emscripten_get_now();
	output.glslang_ms = end - start;

	start = end;
	std::vector<Vector<uint8_t>> modules;
	int vertex = -1;
	int fragment = -1;
	for (size_t i = 0; i < output.stages.size(); i++) {
		const Stage &stage = output.stages[i];
		Vector<uint8_t> spirv;
		spirv.resize(stage.spirv.size() * 4);
		memcpy(spirv.ptrw(), stage.spirv.data(), spirv.size());
		modules.push_back(spirv);
		if (stage.language == EShLangVertex) {
			vertex = (int)i;
		} else if (stage.language == EShLangFragment) {
			fragment = (int)i;
		}
	}
	if (vertex >= 0 && fragment >= 0) {
		WebGPUShaderPasses::link(modules[vertex], modules[fragment]);
	}
	for (Vector<uint8_t> &spirv : modules) {
		if (!WebGPUShaderPasses::run(spirv)) {
			output.log = pass_errors;
			return STATUS_PASS_ERROR;
		}
	}
	end = emscripten_get_now();
	output.passes_ms = end - start;

	start = end;
	for (size_t i = 0; i < modules.size(); i++) {
		// The exporter's second try: specialization constant expressions
		// frozen to their defaults.
		std::string &wgsl = output.stages[i].wgsl;
		if (!spirv_to_wgsl(modules[i], wgsl) && !spirv_to_wgsl(spirv_preprocess::freeze_spec_constant_ops(modules[i]), wgsl)) {
			return STATUS_TINT_ERROR;
		}
	}
	output.tint_ms = emscripten_get_now() - start;
	return STATUS_OK;
}

EMSCRIPTEN_KEEPALIVE const char *shader_module_wgsl(int p_index) {
	return output.stages[p_index].wgsl.data();
}
EMSCRIPTEN_KEEPALIVE int shader_module_wgsl_size(int p_index) {
	return (int)output.stages[p_index].wgsl.size();
}
EMSCRIPTEN_KEEPALIVE const uint32_t *shader_module_spirv(int p_index) {
	return output.stages[p_index].spirv.data();
}
EMSCRIPTEN_KEEPALIVE int shader_module_spirv_size(int p_index) {
	return (int)output.stages[p_index].spirv.size() * 4;
}
EMSCRIPTEN_KEEPALIVE const char *shader_module_log() { return output.log.data(); }
EMSCRIPTEN_KEEPALIVE int shader_module_log_size() { return (int)output.log.size(); }
EMSCRIPTEN_KEEPALIVE double shader_module_ms(int p_step) {
	return p_step == 0 ? output.glslang_ms : (p_step == 1 ? output.passes_ms : output.tint_ms);
}
}
