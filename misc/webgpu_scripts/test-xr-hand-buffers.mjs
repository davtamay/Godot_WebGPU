import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Drive the engine entry point. Count the arrays actually passed to WebXR
// and compare the values copied to WASM, including when only one fill succeeds.
const source=fs.readFileSync(process.argv[2] || new URL('../../modules/webxr/native/library_godot_webxr.js',import.meta.url),'utf8');
const baseline=process.argv.includes('--baseline');
const heap=new Float32Array(2048), warnings=[], poses=new Set(), radii=new Set(), lists=new Set();
let serial=0, poseOK=true, radiiOK=true, calls=0, enumerations=0;
const runtime={
    setHeapValue(address,value){heap[address/4]=value;},
    heapCopy(target,src,address){target.set(src,address/4);},
    print(message){warnings.push(message);}
};
const context={GodotRuntime:runtime, HEAPF32:heap, autoAddDeps(){}, mergeInto(){}, LibraryManager:{library:{}}};
// Emscripten emits the $GodotWebXR member as the runtime GodotWebXR global.
vm.runInNewContext(source.slice(0,source.lastIndexOf('autoAddDeps')).replace('const GodotWebXR =','const library =')+
    '\nthis.entry=library.godot_webxr_update_input_source;this.GodotWebXR=library.$GodotWebXR;',context);
const xr=context.GodotWebXR;
xr.session={};xr.space={};
function hand(id,count=25){
    const spaces=Array.from({length:count},(_,joint)=>({id,joint}));
    return {targetRaySpace:{},hand:{values(){enumerations++;return spaces.values();}}};
}
xr.frame={
    getPose(){return {transform:{matrix:new Float32Array(16)}};},
    fillPoses(joints,space,output){
        assert.equal(space,xr.space);assert.equal(joints.length,25);assert.equal(output.length,400);
        poses.add(output);lists.add(joints);calls++;
        for(let j=0;j<25;j++) for(let k=0;k<16;k++) output[j*16+k]=serial+joints[j].id*1000+joints[j].joint*16+k;
        return poseOK;
    },
    fillJointRadii(joints,output){
        assert.equal(joints.length,output.length);assert.ok(lists.has(joints));radii.add(output);calls++;
        joints.forEach(({id,joint},i)=>{output[i]=serial+id*1000+joint;});return radiiOK;
    }
};
const update=id=>context.entry(id,0,64,68,72,76,144,148,152,192,196,240,256,2048);
function check(id,handId){
    assert.equal(update(id),true);assert.equal(heap[60],1);
    for(let i=0;i<400;i++) assert.equal(heap[64+i],serial+handId*1000+i);
    for(let i=0;i<25;i++) assert.equal(heap[512+i],serial+handId*1000+i);
}
xr.input_sources=[hand(1),hand(2)];
for(serial=0;serial<900;serial++){check(0,1);check(1,2);}
const first={frames:serial,hands:2,poseBuffers:poses.size,radiusBuffers:radii.size,jointLists:lists.size,enumerations,batchCalls:calls};
assert.equal(first.batchCalls,3600);
for(const k of ['poseBuffers','radiusBuffers','jointLists','enumerations']) assert.equal(first[k],baseline?1800:2);
for(const failure of ['pose','radius']){
    const before=heap.slice(64,464),radiiBefore=heap.slice(512,537);
    poseOK=failure!=='pose';radiiOK=failure!=='radius';update(0);assert.equal(heap[60],0);
    assert.deepEqual(heap.slice(64,464),before);assert.deepEqual(heap.slice(512,537),radiiBefore);
}
poseOK=radiiOK=true;
xr.input_sources[0]=hand(3,27);check(0,3);check(0,3);assert.equal(warnings.length,1);
if(!baseline){xr.input_sources[0]=hand(4,24);update(0);assert.equal(heap[60],0);}
xr.input_sources[0]=hand(5);check(0,5);
console.log(JSON.stringify(first));
