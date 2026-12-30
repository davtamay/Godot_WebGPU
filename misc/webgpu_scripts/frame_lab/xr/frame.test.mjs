import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { harness, source } from './harness.mjs';
function released(xr) {
  for (const key of ['frame','pose','frame_subimage']) assert.equal(xr[key],null,key);
  assert.equal(xr.getSubImage(),null);
}
for (const stage of ['pose','callback','diagnostic']) {
  test('release frame after '+stage+' exception and recover',()=>{
    const {xr,draw} = harness();
    const fail=()=>{throw Error('injected');};
    if(stage==='diagnostic') xr.reportDiagnostic=fail;
    assert.throws(()=>draw(()=>{xr.getSubImage(); if(stage==='callback')fail();},
      stage==='pose'?{pose:fail}:{}),/injected/);
    released(xr);
    xr.reportDiagnostic=()=>{};
    draw(v=>assert.equal(xr.getSubImage(),v[0].image));
    released(xr);
  });
}
test('frame observer gets session totals and disables itself on failure',()=>{
  const {xr,draw,context,errors}=harness();
  const samples=[];
  context.window.godotXRFrameObserver=(...sample)=>samples.push(sample);
  draw(()=>xr.getSubImage());
  assert.equal(samples.length,1);
  const [session,time,duration,...metrics]=samples[0];
  assert.equal(session,xr.session);
  assert.equal(time,123);
  assert.ok(Number.isFinite(duration) && duration>=0);
  assert.deepEqual(metrics,[2,true,'webgpu',context.HEAPU8.byteLength]);
  context.window.godotXRFrameObserver=()=>{throw Error('observer failure');};
  draw(()=>xr.getSubImage());
  assert.equal(context.window.godotXRFrameObserver,null);
  assert.match(errors.at(-1),/observer failure/);
  released(xr);
  draw(()=>xr.getSubImage());
  released(xr);
});
test('session teardown from inside callback immediately releases subimage',()=>{
  const {xr,draw,api,start,imports}=harness();
  for(let i=0;i<25;i++) {
    draw(()=>{
      assert.equal(api.godot_webxr_get_pass_info(0),1);
      api.godot_webxr_uninitialize();
      released(xr);
      assert.equal(imports.size,0);
    });
    start();
  }
});
test('input callback throws, input event frame released',()=>{
  const {xr,context}=harness();
  const start=source.indexOf("['selectstart', 'selectend', 'squeezestart', 'squeezeend'].forEach");
  const end=source.indexOf("session.addEventListener('visibilitychange'",start);
  assert.ok(start>=0 && end>start);
  const listeners={};
  context.session=xr.session;
  context.session.addEventListener=(k,fn)=>{listeners[k]=fn;};
  const inputSource={};
  xr.input_sources=[inputSource];
  context.oninputevent=()=>{throw Error('input failure');};
  xr.getInputSourceId=()=>0;
  vm.runInContext(source.slice(start,end),context);
  assert.equal(Object.keys(listeners).length,4);
  for (const fn of Object.values(listeners)) {
    fn({frame:{},inputSource:{}}); // Stale slot.
    assert.throws(()=>fn({frame:{},inputSource}),/input failure/);
    released(xr);
  }
  xr.session={};
  for (const fn of Object.values(listeners)) fn({frame:{},inputSource});
  released(xr);
});
test('cached lookup, one query per view and distinct motion extents',()=>{
  const {draw,api,calls,words,xr}=harness();
  draw(views=>{
    assert.equal(api.godot_webxr_get_pass_info(0),1);
    assert.equal(api.godot_webxr_get_pass_info(0),1);
    assert.deepEqual(calls,views);
    assert.deepEqual([...words],[0,1,2,3,300,265]);
  },{depth:{},motion:{width:300,height:265}});
  released(xr);
});
test('fresh imports switch to per-frame mode and stabilize',()=>{
  const {draw,api,imports,xr}=harness();
  for(let i=0;i<100;i++){
    draw(()=>assert.equal(api.godot_webxr_get_pass_info(0),1));
    assert.ok(imports.size<=26);
    if(i>=26)assert.equal(imports.size,1);
  }
  assert.equal(xr.texture_lifecycle_per_frame,true);
});
test('rotating imports remain reusable and replacement waits for activation',()=>{
  const {draw,xr,api,imports}=harness();
  const colors=[{},{},{}];
  for(let i=0;i<100;i++)draw(()=>assert.equal(api.godot_webxr_get_pass_info(0),1),{color:colors[i%3]});
  assert.equal(imports.size,3);
  draw(()=>assert.equal(api.godot_webxr_get_pass_info(0),0),{count:1});
  assert.equal(imports.size,0);
  xr.session.renderState=xr.session.pending;
  draw(()=>assert.equal(api.godot_webxr_get_pass_info(0),1),{count:1});
  assert.equal(imports.size,1);
});
test('WebGL base-layer viewport does not import GPU textures',()=>{
  const {xr,draw,imports}=harness();
  xr.disable_webxr_layers=true;
  xr.gpu_binding=null;
  const viewport={x:7,y:5,width:1024,height:720};
  xr.layer.getViewport=()=>viewport;
  draw(()=>assert.equal(xr.getViewport(),viewport));
  assert.equal(imports.size,0);
});
for (const restart of [false,true]) {
  test('discard a late frame after '+(restart?'session replacement':'teardown'),()=>{
    const {api,xr,start,draw}=harness();
    let late,poses=0,callbacks=0;
    xr.session.requestAnimationFrame=fn=>{late=fn;};
    xr.requestAnimationFrame(()=>callbacks++);
    api.godot_webxr_uninitialize();
    if(restart) start();
    late(100,{getViewerPose(){poses++;return {views:[]};}});
    assert.equal(poses,0);
    assert.equal(callbacks,0);
    released(xr);
    if(!restart) start();
    draw(()=>{callbacks++;assert.equal(api.godot_webxr_get_pass_info(0),1);});
    assert.equal(callbacks,1);
    released(xr);
  });
}
