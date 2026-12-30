import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {prepare,camera} from './cluster_cull.mjs';
const kernel=fs.readFileSync(new URL('./stream_walk.js',import.meta.url),'utf8');
const compile=vm.runInNewContext(kernel+'\n;godotStreamWalker');
const tree={c:[0,0,0],r:[30,20,20],children:[
    {c:[-11,0,0],r:[1,1,1],slots:[[0,'near'],[1,'both']]},
    {c:[12,0,0],r:[2,1,1],slots:[[2,'far'],[3,'both']]},
]};
const walk=compile(tree);
const q=walk([-12,0,0],[12,0,0],2,4);
assert.deepEqual(Array.from(q.wanted),['near','both','far']);
assert.deepEqual(Array.from(q.retained),['near','both']);
const near=walk([-10,0,0],[-10,0,0],0,0);
assert.equal(q,near);
assert.deepEqual(Array.from(q.wanted),['near','both']);
assert.deepEqual(Array.from(walk([0,0,100],[0,0,100],4,8).wanted),[]);
assert.equal(q.inspected,1);
assert.deepEqual(Array.from(walk([NaN,0,0],null,1,1).wanted),['near','both','far']);
const batch={
 staticIndependent:true,identity:true,shadow:0,rows:[[1,0,0,1,1,1]],
 transforms:[1,0,0,1,0,1,0,0,0,0,1,0],commands:[[3,0,0],[6,3,-1]],
};
const data=prepare([batch,batch]);
assert.equal(data.rows.byteLength,96);
assert.equal(data.offsets[1].rowByteOffset,48);
assert.equal(data.batches[12+8],1);
assert.deepEqual(Array.from(data.commands.slice(0,10)),[3,1,0,0,0,6,1,3,0xffffffff,0]);
for(const bad of [{shadow:1},{staticIndependent:false},{identity:false},{dynamic:true},{range:true},{custom:true},{colors:true},{lod:true},{overrides:true},{transforms:[]},{commands:[[1,1,1.5]]},{rows:[]},{rows:[[1,2,3,0,1,-1]]}]) {
 assert.throws(()=>prepare([{...batch,...bad}]));
}
const face=[[1,0,0,1],[-1,0,0,1],[0,1,0,1],[0,-1,0,1],[0,0,1,1],[0,0,-1,1]];
assert.equal(camera([face],.02)[48],1);
assert.equal(camera([face,face],.02)[48],2);
for(const bad of [null,[],[face,null],[face.slice(1)],[face,face,face],[[[0,0,0,0],...face.slice(1)]]])assert.equal(camera(bad,.02)[48],0);
console.log('PASS stream hierarchy, deterministic order, malformed views and static instance eligibility');
