"""Specialize the native indirect bridge for static resident batches only."""
from pathlib import Path
import sys
D=Path(__file__).resolve().parent
sys.path.insert(0,str(D.parent))
from install_anchored_indirect import install as original

def once(s,a,b):
    if s.count(a)!=1:raise ValueError('Unsupported indirect bridge '+a)
    return s.replace(a,b)
def install(js):
    body=original(js)
    if body==js:raise ValueError('Expected unmodified WebGPU ABI')
    helper=(D/'sweep.js').read_text(encoding='utf-8-sig')
    body=once(body,"    const U=GPUBufferUsage;",helper+"\n    const sweep=godotVisibilitySweep();\n    const U=GPUBufferUsage;")
    body=once(body,'stats.groups++;stats.instances+=n;','sweep.include(batches.at(-1));stats.groups++;stats.instances+=n;')
    body=once(body,"groups:0,instances:0,frames:0,views:0,dispatches:0,skips:0,fault:''","groups:0,instances:0,frames:0,views:0,dispatches:0,skips:0,reused:0,fault:''")
    body=once(body,'const pad=0.4+','const pad=0.8+')
    body=once(body,'packed[49]=0.15;',"""packed[49]=0.5;
            if(status==='active' && sweep.covers(packed)){
                stats.reused++;return true;
            }""")
    body=once(body,'stats.views=packed[48];stats.frames++;','sweep.submitted(packed);stats.views=packed[48];stats.frames++;')
    return body
