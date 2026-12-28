import assert from 'node:assert/strict';
import test from 'node:test';
import {reference,eligible,cases} from './indirect15.mjs';
const limits={maxStorageBufferBindingSize:200000,maxBufferSize:200000,maxComputeWorkgroupsPerDimension:1024,maxComputeInvocationsPerWorkgroup:64,maxComputeWorkgroupSizeX:64,maxStorageBuffersPerShaderStage:3};
test('bounded admission and fallback',()=>{
 assert.ok(eligible(10000,10000,limits));
 assert.ok(!eligible(10001,10000,limits));
 assert.ok(!eligible(10000,20000,limits));
 assert.ok(!eligible(3,3,{...limits,maxComputeWorkgroupSizeX:32}));
 assert.ok(!eligible(65,65,{...limits,maxComputeWorkgroupsPerDimension:1}));
});
for(const [name,data,camera] of cases())test(name,()=>{
 const boxes=new Float32Array(data),n=boxes.length/4;
 const cpu=reference(boxes,camera),sim=[[],[]];
 // Reverse traversal models unordered atomic slots.
 for(let i=n-1;i>=0;i--){
   const [x,y,z,r]=boxes.subarray(4*i,4*i+4);
   if(z+r<.05||z-r>55||Math.abs(y)>z+r+r)continue;
   for(let j=0;j<2;j++)if(Math.abs(x-(camera+(j ? .032 : -.032)))<=z+r+r)sim[j].push(i);
 }
 assert.deepEqual(sim.map(a=>a.reverse()),cpu);
 if(name==='switches')assert.deepEqual(cpu,[[0],[1]]);
 if(name==='all')assert.deepEqual(cpu,[[0,1],[0,1]]);
 if(['none','empty','cut'].includes(name))assert.deepEqual(cpu,[[],[]]);
});

test('admission accounts for the argument and readback buffers',()=>{
 assert.equal(eligible(1,1,{...limits,maxStorageBufferBindingSize:31}),false);
 assert.equal(eligible(1,1,{...limits,maxBufferSize:39}),false);
 assert.equal(eligible(2,2,{...limits,maxBufferSize:47}),false);
 assert.equal(eligible(2,2,{...limits,maxStorageBufferBindingSize:32,maxBufferSize:48}),true);
});
test('pipeline rejection balances the validation scope and retains the original error',async()=>{
 const {verify}=await import('./indirect15.mjs');
 let depth=0;
 const failure=new Error('pipeline rejected');
 const device={
  pushErrorScope(kind){assert.equal(kind,'validation');depth++;},
  createShaderModule(){return {};},
  async createComputePipelineAsync(){throw failure;},
  async popErrorScope(){depth--;return new Error('secondary');}
 };
 await assert.rejects(verify(device),error=>error===failure);
 assert.equal(depth,0);
});
