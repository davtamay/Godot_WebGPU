"""Opt in at export. The input is the full, non-Closure Emscripten JS file."""
from pathlib import Path

HERE = Path(__file__).resolve().parent
MARKER = '/* godot:checked-projection:v1 */'


def install(source: str) -> str:
    """Fail closed for unknown launcher versions. No side effects on the source file."""
    if MARKER in source:
        raise ValueError("projection bridge already installed")

    def change(before, after):
        nonlocal source
        if source.count(before) != 1:
            raise ValueError("unsupported XR launcher anchor " + before[:70])
        source = source.replace(before, after)

    helper = (HERE / "projection.js").read_text(encoding="utf-8")
    change('var GodotWebXR={', MARKER + '\n' + helper +
           '\nvar checkedProjection=createCheckedProjection(typeof window!=="undefined" ? window.godotXRProjectionObserver : null);var GodotWebXR={')
    change('if(GodotWebXR.gpu_binding&&Module["GodotWebGPUXR"]){if(GodotWebXR.texture_lifecycle_per_frame)',
           'if(GodotWebXR.gpu_binding){return GodotWebXR.frame_subimage=checkedProjection.acquire(GodotWebXR,layer,Module)}'
           'if(GodotWebXR.gpu_binding&&Module["GodotWebGPUXR"]){if(GodotWebXR.texture_lifecycle_per_frame)')
    change('GodotWebXR.frame_subimage=null;callback(time);if(quality',
           'GodotWebXR.frame_subimage=null;callback(time);checkedProjection.finish(true);if(quality')
    change('GodotWebXR.frame=null;GodotWebXR.pose=null;GodotWebXR.frame_subimage=null}};session.requestAnimationFrame',
           'checkedProjection.finish(false);GodotWebXR.frame=null;GodotWebXR.pose=null;GodotWebXR.frame_subimage=null}};session.requestAnimationFrame')
    change('GodotWebXR.session=null;GodotWebXR.gl_binding=null;', 'checkedProjection.drop();GodotWebXR.session=null;GodotWebXR.gl_binding=null;')
    change('WebGPU.Internals.jsObjectInsert(ptr,texture.createView(desc))',
           'WebGPU.Internals.jsObjectInsert(ptr,checkedProjection.view(texture,desc))')
    change('WebGPU.Internals.jsObjectInsert(ptr,commandEncoder.beginRenderPass(desc))',
           'WebGPU.Internals.jsObjectInsert(ptr,checkedProjection.begin(commandEncoder,desc))')
    return source
