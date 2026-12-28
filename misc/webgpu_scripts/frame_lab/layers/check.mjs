import assert from 'node:assert/strict';
import {probe} from './gpu-probe.mjs';
assert.equal((await probe(undefined)).status,'unavailable');
assert.equal((await probe({requestAdapter:async()=>null})).status,'unavailable');
let released=false;
const fake={requestAdapter:async()=>({features:new Set(), requestDevice:async()=>({limits:{},destroy(){released=true;}})})};
const result=await probe(fake);
assert.equal(result.precision,'unsupported');
assert.equal(result.immediates,'unsupported');
assert.ok(released);
console.log('PASS missing API, missing adapter, no optional support, cleanup');
if (typeof Math.f16round!=='function') {
    console.log('SKIP half precision CPU sensitivity test. Requires Math.f16round.');
} else {
    const h=Math.f16round;
    const f=Math.fround;
    function sample(i,r) {
        const x=r(f(i/4095));
        const light=r(x*8);
        return [r(light/r(1+light)),Math.abs(r(x-r(0.6)))<r(0.0003)];
    }
    let maxRampError=0;
    const changedGaugeIndices=[];
    for(let i=0;i<4096;i++) {
        const a=sample(i,f);
        const b=sample(i,h);
        maxRampError=Math.max(maxRampError,Math.abs(a[0]-b[0]));
        if (a[1]!==b[1]) changedGaugeIndices.push(i);
    }
    assert.ok(maxRampError>0 && maxRampError<0.002);
    assert.ok(changedGaugeIndices.length>0);
    console.log(JSON.stringify({cpuReference:true,maxRampError,changedGaugeIndices}));
}
