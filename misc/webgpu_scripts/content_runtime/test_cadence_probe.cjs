const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const create=vm.runInNewContext(fs.readFileSync(__dirname+'/cadence_probe.js','utf8')+'\ncreateCadenceProbe');
const p=create();
let state;
const a={snapshot:()=>state},b={...a};
function sample(now,ticks,follows,advanced,lastRender,owner=a){
 state={ticks,follows,advanced,lastRender};p.sample(now,owner);
}
p.sample(0,null);
sample(10,1,0,0,1);
sample(60,2,1,0,30);
sample(125,3,2,0,20);
sample(181,4,2,0,12);
sample(202,5,2,1,6);
p.breakSequence();
sample(999,6,3,1,30);
sample(1200,8,4,1,22);
sample(1300,9,4,1,10,b);
sample(1370,9,4,1,23,b);
sample(1470,10,4,1,23,b);
assert.deepEqual({...p.summary()},{intervals:5,late:3,afterSkip:1,longCPU:2,early:1,skipped:2});
console.log('PASS optional cadence probe, skipped callback and CPU correlation, inactive, missed samples and replacement');
