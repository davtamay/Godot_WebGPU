// The runtime shader fallback's compiler: one GLSL stage in, WGSL out.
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

struct Output {
	std::vector<uint32_t> spirv;
	std::string wgsl;
	std::string log;
	double glslang_ms = 0;
	double passes_ms = 0;
	double tint_ms = 0;
};

static Output output;

static bool glsl_to_spirv(EShLanguage p_stage, const char *p_source, int p_client_version, int p_spirv_version) {
	static const bool initialized = glslang::InitializeProcess();
	(void)initialized;

	glslang::TShader shader(p_stage);
	shader.setStrings(&p_source, 1);
	shader.setEnvInput(glslang::EShSourceGlsl, p_stage, glslang::EShClientVulkan, 100);
	shader.setEnvClient(glslang::EShClientVulkan, (glslang::EShTargetClientVersion)p_client_version);
	shader.setEnvTarget(glslang::EShTargetSpv, (glslang::EShTargetLanguageVersion)p_spirv_version);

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
	glslang::GlslangToSpv(*program.getIntermediate(p_stage), output.spirv, &logger, &options);
	return !output.spirv.empty();
}

static bool spirv_to_wgsl(const Vector<uint8_t> &p_spirv) {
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
	output.wgsl = std::move(wgsl->wgsl);
	return true;
}

extern "C" {

// p_stage is RenderingDeviceCommons::ShaderStage. p_client_version and
// p_spirv_version are the engine's ShaderLanguageVersion and
// ShaderSpirvVersion, which hold glslang's own values.
EMSCRIPTEN_KEEPALIVE int shader_module_compile(int p_stage, const char *p_source, int p_client_version, int p_spirv_version) {
	static const EShLanguage stages[] = { EShLangVertex, EShLangFragment, EShLangTessControl, EShLangTessEvaluation, EShLangCompute };
	output = Output();
	pass_errors.clear();
	if (p_stage < 0 || p_stage >= (int)(sizeof(stages) / sizeof(stages[0]))) {
		output.log = "unsupported shader stage";
		return STATUS_GLSL_ERROR;
	}

	const double start = emscripten_get_now();
	const bool parsed = glsl_to_spirv(stages[p_stage], p_source, p_client_version, p_spirv_version);
	const double glslang_end = emscripten_get_now();
	output.glslang_ms = glslang_end - start;
	if (!parsed) {
		return STATUS_GLSL_ERROR;
	}

	Vector<uint8_t> spirv;
	spirv.resize(output.spirv.size() * 4);
	memcpy(spirv.ptrw(), output.spirv.data(), spirv.size());
	const bool transformed = WebGPUShaderPasses::run(spirv);
	const double passes_end = emscripten_get_now();
	output.passes_ms = passes_end - glslang_end;
	if (!transformed) {
		output.log = pass_errors;
		return STATUS_PASS_ERROR;
	}

	bool translated = spirv_to_wgsl(spirv);
	if (!translated) {
		// The exporter's second try: specialization constant expressions
		// frozen to their defaults.
		translated = spirv_to_wgsl(spirv_preprocess::freeze_spec_constant_ops(spirv));
	}
	output.tint_ms = emscripten_get_now() - passes_end;
	return translated ? STATUS_OK : STATUS_TINT_ERROR;
}

EMSCRIPTEN_KEEPALIVE const char *shader_module_wgsl() { return output.wgsl.data(); }
EMSCRIPTEN_KEEPALIVE int shader_module_wgsl_size() { return (int)output.wgsl.size(); }
EMSCRIPTEN_KEEPALIVE const uint32_t *shader_module_spirv() { return output.spirv.data(); }
EMSCRIPTEN_KEEPALIVE int shader_module_spirv_size() { return (int)output.spirv.size() * 4; }
EMSCRIPTEN_KEEPALIVE const char *shader_module_log() { return output.log.data(); }
EMSCRIPTEN_KEEPALIVE int shader_module_log_size() { return (int)output.log.size(); }
EMSCRIPTEN_KEEPALIVE double shader_module_ms(int p_step) {
	return p_step == 0 ? output.glslang_ms : (p_step == 1 ? output.passes_ms : output.tint_ms);
}
}
