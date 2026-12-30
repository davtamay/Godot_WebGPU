import assert from 'node:assert/strict';
import {admitSceneIntent} from './intent_gate.mjs';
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
