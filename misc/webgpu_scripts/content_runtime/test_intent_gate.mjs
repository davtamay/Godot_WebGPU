import assert from 'node:assert/strict';
import {admitSceneIntent, preparedDuringWindup} from './intent_gate.mjs';
const state={epoch:1,next:0};
const authorize=(epoch,id,confirmed=true,enabled=true,ready=false)=>admitSceneIntent(state,epoch,id,confirmed,enabled,ready);
for(let i=0;i<500;i++)assert.equal(authorize(1,6,false),0);
assert.equal(authorize(1,6,true,false),0);
assert.equal(authorize(1,6),6);
assert.equal(authorize(1,6,true,true,true),6); // keep active staging
assert.equal(authorize(2,6,true,true,true),0); // new epoch
assert.equal(authorize(2,9),9);
assert.equal(authorize(2,9,false),0);
assert.equal(authorize(2,9),9);
assert.equal(authorize(2,12),12);
for (const id of [null,undefined,NaN,-1,0,2.3,Infinity,'1'])assert.equal(authorize(2,id),0);
console.log('Intent checks passed');

const action={epoch:4,target:1,started:8,interruptible:0.08};
const probes=[];
const poll=t=>preparedDuringWindup(action,4,t,z=>{probes.push(z);return t>=8.037});
assert.equal(poll(8),false);
assert.equal(poll(8.018),false);
assert.equal(poll(8.037),true);
assert.equal(poll(8.115),false);
assert.deepEqual(probes,[1,1]);
assert.equal(preparedDuringWindup({...action,target:0},4,8.05,z=>z===0),true);
for (const change of [{target:-1},{target:'1'},{epoch:3},{started:9},{started:NaN},
    {interruptible:Infinity},{interruptible:0},{interruptible:-1}]) {
    assert.equal(preparedDuringWindup({...action,...change},4,8.05,()=>assert.fail()),false);
}
for(const reply of [false,undefined,null,1,Promise.resolve(true)]) {
    assert.equal(preparedDuringWindup(action,4,8.05,()=>reply),false);
}
console.log('Transition checks passed');
