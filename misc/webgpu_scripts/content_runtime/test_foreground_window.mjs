import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
const create=vm.runInNewContext(fs.readFileSync(new URL('foreground_window.js',import.meta.url),'utf8')+';godotForegroundWindow');
const sample={epoch:1,visibleAt:100,now:500,readyCount:2,profile:{godotWorkers:4,driver:'webgpu',xrCompatible:false}};
test('admit optional work once, bound the initial burst and reset on ownership change',()=>{
 const gate=create();
 assert(!gate(sample));
 assert(!gate({...sample,now:900,readyCount:16}));
 assert(!gate({...sample,now:2699}));
 assert(gate({...sample,now:2700}));
 assert(!gate({...sample,now:3000,hidden:true}));
 assert(gate({...sample,now:3005}));
 assert(!gate({...sample,epoch:2,now:3500,visibleAt:3100}));
});
test('leave XR, larger pools, other drivers and idle scenes alone',()=>{
 for(const change of [{immersive:true},{profile:{...sample.profile,godotWorkers:8}},
  {profile:{...sample.profile,driver:'webgl2'}},{readyCount:2},{profile:null}]){
  const gate=create();assert(!gate(sample));assert(gate({...sample,now:900,readyCount:16,...change}));
 }
});
test('a short approach and required work bypass the background extension',()=>{
 const gate=create();assert(!gate(sample));assert(gate({...sample,now:900,readyCount:15,etaMs:5900}));
 assert(create()({...sample,required:true}));
 assert(!create()({...sample,now:NaN}));
 assert.throws(()=>create({busyMs:-1}));
});
