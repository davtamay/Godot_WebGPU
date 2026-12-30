// Run against a trusted Godot_WebGPU checkout with GODOT_ROOT set, or from its root.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const native = join(process.env.GODOT_ROOT ?? '.', 'modules/webxr/native');
export const source = readFileSync(join(native,'library_godot_webxr.js'),'utf8');
const ext = readFileSync(join(native,'library_godot_webxr_ext.js'),'utf8');
export function harness() {
  const imports = new Map(), errors = [], calls = [], words = new Uint32Array(6);
  const textureAPI = {
    clear: () => imports.clear(), size: () => imports.size,
    importTexture(t) {
      if (!imports.has(t)) imports.set(t, imports.size + 1);
      return imports.get(t);
    },
  };
  const api = {};
  // Emscripten emits the $GodotWebXR object as the runtime global GodotWebXR.
  // Scope library registration separately to avoid shadowing that runtime object.
  const context = vm.createContext({
    window:{}, performance, HEAPU8: new Uint8Array(4096),
    LibraryManager: {library:api}, autoAddDeps() {}, mergeInto: Object.assign,
    Module: {GodotWebGPUXR:textureAPI}, MainLoop: {},
    GodotRuntime:{ error: e=>errors.push(e), setHeapValue:(p,v)=>{words[p/4]=v;} },
  });
  vm.runInContext(source.replace('const GodotWebXR =','const registration =')
    .replace('autoAddDeps(GodotWebXR,','autoAddDeps(registration,')
    .replace('LibraryManager.library, GodotWebXR);','LibraryManager.library, registration);'),context);
  vm.runInContext(ext,context);
  const xr = context.GodotWebXR = api.$GodotWebXR;
  context.GodotWebXRDepth = api.$GodotWebXRDepth;
  xr.pauseResumeMainLoop = () => {};
  xr.reportDiagnostic = () => {};
  let frame, callback;
  const start = () => {
    xr.space = {};
    xr.layer = {};
    xr.view_count = 2;
    xr.session = {
      renderState:{layers:[xr.layer]}, requestAnimationFrame:f=>{callback=f;},
      end:async()=>{}, updateRenderState(state) {this.pending=state;},
    };
    xr.gpu_binding = {
      createProjectionLayer:()=>({}),
      getViewSubImage(layer,view) {
        assert.equal(layer,xr.layer);
        calls.push(view);
        return view.image;
      },
    };
  };
  start();
  function draw(run,options={}) {
    const color = options.color ?? {};
    const views = Array.from({length:options.count??2},(_,i)=>({image:{
      colorTexture: color, depthStencilTexture:options.depth, motionVectorTexture:options.motion,
      viewport:options.vp?.[i] ?? {x:0,y:0,width:900,height:820},
      getViewDescriptor:()=>({baseArrayLayer:options.slices?.[i]??i,arrayLayerCount:1}),
    }}));
    frame = {getViewerPose:options.pose??(()=>({views}))};
    xr.requestAnimationFrame(()=>run(views));
    callback(123,frame);
  }
  return {api,xr,errors,imports,calls,words,draw,start,context};
}
