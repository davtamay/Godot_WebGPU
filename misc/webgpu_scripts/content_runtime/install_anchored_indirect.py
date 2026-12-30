"""Opt-in export helper for the supported Emscripten WebGPU ABI.

Call install(script) before final digest publication. A caller's HTML opts
in by assigning window.requestGodotFieldCompaction = true BEFORE startup.
Unsupported templates pass through unchanged. This module does not replace
the application-owned camera, scene lifecycle or XR view selection.
"""
from pathlib import Path
import json

ROOT = Path(__file__).resolve().parent
ANCHOR = 'WebGPU.Internals.jsObjectInsert(shaderModulePtr,device.createShaderModule(desc))'
MARKER = '/* godot:anchored-indirect:v1 */'

def install(script: str) -> str:
    if MARKER in script or script.count(ANCHOR) != 1 or 'WebGPU.getJsObject(devicePtr)' not in script:
        return script
    library = (ROOT/'anchored_indirect.js').read_text(encoding='utf-8-sig')
    shader = json.dumps((ROOT/'anchored_indirect.wgsl').read_text(encoding='utf-8-sig'))
    register = MARKER + """
if(typeof window!=='undefined'&&window['requestGodotFieldCompaction']===true&&!window['__godotFieldCompaction']){
 """ + library + """
 window['__godotFieldCompaction']=godotAnchoredIndirect(device,i=>WebGPU.getJsObject(i),""" + shader + """);
}
"""
    return script.replace(ANCHOR, register + ANCHOR)
