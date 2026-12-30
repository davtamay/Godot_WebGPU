import assert from 'node:assert/strict'
import {checkFrame} from './screen-lighting.mjs'
const input=(format)=>({format,width:128,height:64,sampleCount:1,depthOrArrayLayers:1,dimension:'2d',usage:4})
const f={enabled:true,cut:false,frame:1,viewId:'left',sceneRevision:1,tanHalf:[1,.5],center:[.5,.5],budgetBytes:128*64*36,color:input('rgba16float'),depth:input('r32float'),surface:input('rgba16float'),motion:input('rgba16float')}
assert.equal(checkFrame(f),'')
for (const override of [
 {sceneRevision:null},{viewId:null},{cut:null},{enabled:false},{frame:1.1},{budgetBytes:f.budgetBytes-1},
 {depth:input('depth32float')},{motion:null},{surface:null},{surface:{...f.surface,width:256}},
 {color:{...f.color,sampleCount:4}},{depth:{...f.depth,usage:16}},{motion:{...f.motion,depthOrArrayLayers:2}},
 {center:[1.2,.5]},{tanHalf:[0,.4]},{settings:{history:NaN}},{settings:{relativeTolerance:.5}},
 {settings:{aoStrength:2}},{settings:{reach:40}},{settings:{reflection:1.1}}
])assert(checkFrame({...f,...override}))
console.log('PASS valid frame and 20 missing/invalid-frame controls')
