# The runtime shader fallback's WASM module: glslang + the baker's SPIR-V
# passes + Tint. Prototype; build.sh fetches the pinned sources and runs this.
cmake_minimum_required(VERSION 3.22)
project(godot_shader_module CXX C)

set(CMAKE_BUILD_TYPE None CACHE STRING "" FORCE)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_EXTENSIONS OFF)
set(OPT "-Oz" CACHE STRING "Optimization flags for every source and the link")
get_filename_component(GODOT_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../.." ABSOLUTE)
foreach(dir DAWN_DIR SPIRV_TOOLS_DIR SPIRV_HEADERS_DIR ABSL_DIR)
  if(NOT ${dir})
    message(FATAL_ERROR "Set ${dir}; see build.sh")
  endif()
endforeach()

string(APPEND CMAKE_CXX_FLAGS " ${OPT} -DNDEBUG -fno-rtti -fno-exceptions -w")
string(APPEND CMAKE_C_FLAGS " ${OPT} -DNDEBUG -w")

set(SPIRV_SKIP_EXECUTABLES ON CACHE BOOL "" FORCE)
set(SPIRV_SKIP_TESTS ON CACHE BOOL "" FORCE)
set(SPIRV_WERROR OFF CACHE BOOL "" FORCE)
set(SKIP_SPIRV_TOOLS_INSTALL ON CACHE BOOL "" FORCE)
set(SPIRV-Headers_SOURCE_DIR "${SPIRV_HEADERS_DIR}" CACHE PATH "" FORCE)
set(ABSL_ENABLE_INSTALL OFF CACHE BOOL "" FORCE)
set(ABSL_PROPAGATE_CXX_STD ON CACHE BOOL "" FORCE)
add_subdirectory("${SPIRV_TOOLS_DIR}" spirv-tools EXCLUDE_FROM_ALL)
add_subdirectory("${ABSL_DIR}" absl EXCLUDE_FROM_ALL)

# Tint: the SPIR-V reader and the WGSL writer with what they use.
set(tint_sources)
foreach(dir api/common utils lang/core lang/spirv/intrinsic lang/spirv/ir lang/spirv/reader lang/spirv/type
    lang/spirv/validate lang/wgsl/ast lang/wgsl/intrinsic lang/wgsl/ir lang/wgsl/program lang/wgsl/resolver
    lang/wgsl/sem lang/wgsl/writer)
  file(GLOB_RECURSE found CONFIGURE_DEPENDS "${DAWN_DIR}/src/tint/${dir}/*.cc")
  list(APPEND tint_sources ${found})
endforeach()
file(GLOB found CONFIGURE_DEPENDS "${DAWN_DIR}/src/tint/lang/spirv/*.cc" "${DAWN_DIR}/src/tint/lang/wgsl/*.cc")
list(APPEND tint_sources ${found} "${DAWN_DIR}/src/utils/assert.cc" "${DAWN_DIR}/src/utils/log.cc")
list(FILTER tint_sources EXCLUDE REGEX "_(test|fuzz|bench|windows|win|mac|linux|posix)\\.cc$|/ir/binary/|/protos/|/test_helper|/testing/")
add_library(tint STATIC ${tint_sources})
target_include_directories(tint PUBLIC "${DAWN_DIR}" "${DAWN_DIR}/include"
  PRIVATE "${SPIRV_TOOLS_DIR}" "${SPIRV_TOOLS_DIR}/include" "${SPIRV_HEADERS_DIR}/include" "${CMAKE_BINARY_DIR}/spirv-tools")
target_compile_definitions(tint PUBLIC DAWN_HAVE_UTILS_BUILD_CONFIG=1 TINT_BUILD_SPV_READER=1 TINT_BUILD_WGSL_WRITER=1 TINT_BUILD_WGSL_READER=0
  TINT_BUILD_SPV_WRITER=0 TINT_BUILD_GLSL_WRITER=0 TINT_BUILD_HLSL_WRITER=0 TINT_BUILD_MSL_WRITER=0
  TINT_BUILD_NULL_WRITER=0 TINT_BUILD_IR_BINARY=0 TINT_BUILD_GLSL_VALIDATOR=0 TINT_BUILD_IS_LINUX=0
  TINT_BUILD_IS_MAC=0 TINT_BUILD_IS_WIN=0 TINT_ENABLE_IR_DUMPING=0 TINT_ENABLE_IR_VALIDATION_ASSERTS=0)
target_link_libraries(tint PUBLIC SPIRV-Tools-opt SPIRV-Tools-static absl::strings)

# glslang: the engine's vendored copy and its source list, so both compile the same GLSL.
file(READ "${GODOT_DIR}/modules/glslang/SCsub" scsub)
string(REGEX MATCHALL "\"(glslang|SPIRV)/[A-Za-z_/]+\\.cpp\"" glslang_names "${scsub}")
set(glslang_sources)
foreach(name ${glslang_names})
  string(REPLACE "\"" "" name "${name}")
  if(NOT name MATCHES "OSDependent/Windows")
    list(APPEND glslang_sources "${GODOT_DIR}/thirdparty/glslang/${name}")
  endif()
endforeach()
add_library(glslang STATIC ${glslang_sources})
target_include_directories(glslang PUBLIC "${GODOT_DIR}/thirdparty/glslang" "${GODOT_DIR}/thirdparty"
  PRIVATE "${GODOT_DIR}/thirdparty/spirv-headers/include/spirv/unified1")
target_compile_definitions(glslang PUBLIC ENABLE_OPT=0)

find_package(Python3 REQUIRED COMPONENTS Interpreter)
set(passes "${CMAKE_BINARY_DIR}/bake_passes.gen.cpp")
add_custom_command(OUTPUT "${passes}"
  COMMAND Python3::Interpreter "${CMAKE_CURRENT_SOURCE_DIR}/extract_passes.py" "${GODOT_DIR}" "${passes}"
  DEPENDS extract_passes.py "${GODOT_DIR}/drivers/webgpu/rendering_shader_container_webgpu.cpp"
    "${GODOT_DIR}/drivers/webgpu/rendering_shader_container_webgpu.h")

add_executable(godot_shader_module module.cpp "${passes}" "${GODOT_DIR}/drivers/webgpu/spirv_preprocess.cpp"
  "${GODOT_DIR}/core/os/memory.cpp")
target_include_directories(godot_shader_module PRIVATE "${GODOT_DIR}" "${GODOT_DIR}/platform/web" "${CMAKE_BINARY_DIR}/gen")
file(MAKE_DIRECTORY "${CMAKE_BINARY_DIR}/gen/core/profiling")
file(WRITE "${CMAKE_BINARY_DIR}/gen/core/profiling/profiling.gen.h" "")
target_compile_definitions(godot_shader_module PRIVATE WEB_ENABLED UNIX_ENABLED)
target_link_libraries(godot_shader_module PRIVATE tint glslang)
target_link_options(godot_shader_module PRIVATE -sMODULARIZE=1 -sEXPORT_NAME=GodotShaderModule -sENVIRONMENT=worker,node
  -sFILESYSTEM=0 -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=33554432 -sSTACK_SIZE=1048576
  -sEXPORTED_RUNTIME_METHODS=HEAPU8,stringToNewUTF8 -sEXPORTED_FUNCTIONS=_malloc,_free -sINCOMING_MODULE_JS_API=instantiateWasm,locateFile,printErr,wasmBinary)
