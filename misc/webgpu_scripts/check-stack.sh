#!/usr/bin/env bash
# Enforce patch-boundary rules on every commit in upstream/master..HEAD.
# Run from repo root (Git Bash / WSL / Linux) before every push.
set -euo pipefail

# Files any patch may add/edit freely.
ALLOWED='^(drivers/webgpu/|thirdparty/brotli/enc/|platform/web/rendering_context_driver_webgpu|platform/web/js/libs/library_godot_webgpu\.js|modules/webxr/native/library_godot_webxr_ext\.js|modules/webxr/webxr_composition_layer|modules/webxr/doc_classes/WebXRCompositionLayer|misc/webgpu_scripts/|docs/webgpu-|\.github/workflows/(build-verdict|web-baseline|upstream-sync|tint-builder|shader-module|windows-package|landscape-watch|profiled-template|ship-web-windows)\.yml|editor/shader/shader_baker/shader_baker_export_plugin_platform_webgpu|platform/web/export/engine_splitter\.(cpp|h)$)'
# Shared upstream files: edits allowed ONLY in commits tagged [shared].
SHARED_OK='^(core/io/file_access_compressed\.(cpp|h)$|drivers/gles3/(shader_gles3\.(cpp|h)|rasterizer_scene_gles3\.cpp)$|platform/web/doc_classes/EditorExportPlatformWeb\.xml$|drivers/windows/(dir_access_windows|file_access_windows)\.cpp$|platform/windows/(os_windows|display_server_windows)\.cpp$|platform/windows/export/export_plugin\.cpp$|core/object/class_db\.(cpp|h)$|core/core_builders\.py$|core/object/worker_thread_pool\.cpp$|platform/web/(audio_driver_web\.(cpp|h)|godot_audio\.h|js/libs/library_godot_audio\.js)|platform/web/js/libs/audio\.worklet\.js|servers/audio/audio_server\.cpp|core/SCsub|thirdparty/README\.md|platform/web/(detect|emscripten_helpers)\.py|platform/web/SCsub|drivers/SCsub|main/main\.cpp|servers/rendering_server\.cpp|servers/rendering/rendering_server\.cpp|doc/classes/ProjectSettings\.xml|platform/web/js/engine/|platform/web/display_server_web\.(cpp|h)|platform/web/(os_web|web_main)\.cpp|misc/dist/html/(service-worker\.js|full-size\.html)|editor/editor_node\.cpp|editor/export/editor_export_platform\.cpp|editor/export/shader_baker/shader_baker_export_plugin\.(cpp|h)|servers/rendering/renderer_rd/storage_rd/light_storage\.(cpp|h)|servers/rendering/renderer_rd/storage_rd/(texture_storage\.h|material_storage\.(cpp|h))$|servers/rendering/renderer_rd/forward_mobile/scene_shader_forward_mobile\.(cpp|h)|servers/rendering/renderer_rd/shaders/forward_mobile/scene_forward_mobile(_inc)?\.glsl|servers/rendering/renderer_rd/shaders/(area_lights_inc|scene_forward_lights_inc)\.glsl|servers/rendering/renderer_rd/shaders/scene_forward_vertex_lights_inc\.glsl|servers/rendering/renderer_rd/shader_rd\.(cpp|h)|editor/shader/shader_baker/SCsub|platform/web/export/export_plugin\.(cpp|h)|servers/rendering/renderer_rd/environment/gi\.(cpp|h)|servers/rendering/renderer_rd/environment/sky\.(cpp|h)$|servers/rendering/renderer_rd/environment/fog\.(cpp|h)$|servers/rendering/renderer_rd/shaders/environment/(sdfgi_preprocess|sdfgi_integrate|sdfgi_direct_light)\.glsl|servers/rendering/renderer_rd/effects/(tone_mapper|copy_effects|fsr|fsr2)\.cpp|servers/rendering/renderer_rd/effects/copy_effects\.h$|servers/rendering/renderer_rd/effects/ss_effects\.(cpp|h)$|servers/rendering/renderer_rd/shaders/effects/(tonemap|glow_raster)\.glsl$|servers/rendering/renderer_rd/forward_mobile/render_forward_mobile\.(cpp|h)|servers/rendering/renderer_rd/instance_slots\.h$|servers/rendering/renderer_rd/cluster_builder_rd\.(cpp|h)|servers/rendering/renderer_rd/shaders/cluster_(store|debug)\.glsl$|servers/rendering/renderer_rd/forward_clustered/(render|scene_shader)_forward_clustered\.(cpp|h)|servers/rendering/renderer_rd/shaders/forward_clustered/(best_fit_normal|integrate_dfg|scene_forward_clustered|scene_forward_clustered_inc)\.glsl|servers/rendering/renderer_rd/shaders/environment/volumetric_fog_process\.glsl|servers/rendering/renderer_rd/renderer_scene_render_rd\.(cpp|h)|servers/rendering/rendering_device_commons\.h|servers/rendering/rendering_device(_driver)?\.h|servers/rendering/rendering_device\.cpp|servers/rendering/renderer_rd/renderer_canvas_render_rd\.cpp|drivers/vulkan/rendering_device_driver_vulkan\.cpp|drivers/d3d12/rendering_device_driver_d3d12\.cpp|drivers/metal/rendering_device_driver_metal\.cpp|servers/rendering/renderer_rd/storage_rd/(render_scene_buffers_rd\.(cpp|h)|particles_storage\.(cpp|h)|texture_storage\.cpp)|modules/webxr/(SCsub|config\.py|register_types\.cpp|webxr_interface(_js)?\.(cpp|h)|godot_webxr\.h|doc_classes/WebXRInterface\.xml|native/(library_godot_webxr\.js|webxr\.externs\.js))|servers/xr/xr_interface\.h|servers/rendering/renderer_viewport\.(cpp|h)|servers/rendering/renderer_scene_cull\.(cpp|h)|servers/rendering/rendering_method\.h|scene/main/viewport.h|scene/main/window.(cpp|h)|editor/inspector/editor_property_name_processor\.cpp|editor/settings/editor_build_profile\.cpp|scene/3d/trail_3d\.(cpp|h)|modules/raycast/raycast_occlusion_cull\.cpp|modules/ktx/texture_loader_ktx\.cpp|servers/rendering/renderer_rd/pipeline_hash_map_rd\.h|platform/web/godot_js\.h|platform/web/js/libs/library_godot_display\.js|scene/resources/material\.cpp|modules/basis_universal/(image_compress_basisu\.(cpp|h)|register_types\.cpp)|scene/resources/compressed_texture\.(cpp|h)|modules/csg/csg_shape\.cpp|modules/webp/webp_common\.cpp)'

fail=0
for c in $(git rev-list --reverse upstream/master..HEAD); do
  subj=$(git log -1 --format=%s "$c")
  while IFS= read -r f; do
    [[ "$f" =~ $ALLOWED ]] && continue
    if [[ "$f" =~ $SHARED_OK ]]; then
      if [[ "$subj" != *"[shared]"* ]]; then
        echo "SHARED file '$f' in commit lacking [shared] tag: $subj"
        fail=1
      fi
    else
      echo "FORBIDDEN file '$f' touched by: $subj"
      fail=1
    fi
  done < <(git diff-tree --no-commit-id --name-only -r "$c")
done

# An export runs this code on many threads at once. A static string that is filled when it is
# first needed is then written by several of them, and the export fails now and then. One that
# is initialized where it is declared, static const String x = ..., is filled once.
if git grep -nE '^\s+static String \w+;' HEAD -- platform/windows/os_windows.cpp drivers/windows drivers/webgpu editor/shader/shader_baker platform/web; then
  echo "Static strings that several threads can fill at once, see above"
  fail=1
fi

if [[ $fail -eq 0 ]]; then
  echo "check-stack: OK ($(git rev-list --count upstream/master..HEAD) patch(es) clean)"
fi
exit $fail
