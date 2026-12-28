// Reports information loss in the existing six-word C++ handoff.
// The permuted case is a robustness stressor outside standard projection layouts.
import {harness} from './harness.mjs';
import assert from 'node:assert/strict';
const {draw,api,xr,words,errors}=harness();
const base={x:0,y:0,width:900,height:820};
const color={};
const records=[];
for(const [name,vp,slices] of [
  ['control',[base,base],[0,1]],
  ['right shrinks',[base,{...base,width:600,height:500}],[0,1]],
  ['right offset',[base,{...base,x:20,width:600}],[0,1]],
  ['permutation stress',[base,base],[1,0]],
]) {
  const packets=[];
  const eyeInfo=[];
  draw(views=>{
    for (const view of views) {
      assert.equal(api.godot_webxr_get_pass_info(0),1);
      packets.push([...words]);
      eyeInfo.push({...view.image.viewport,...view.image.getViewDescriptor()});
    }
    records.push({name,eyeInfo,packets,firstViewport:xr.getViewport(),errors:errors.splice(0)});
  }, {vp,slices,color});
}
console.log(JSON.stringify({records,unchangedPackets:records.slice(1).map(r=>JSON.stringify(r.packets)===JSON.stringify(records[0].packets))},null,2));
