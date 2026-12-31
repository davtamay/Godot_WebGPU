"use strict";
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const source = name => fs.readFileSync(path.join(__dirname,name),"utf8");
const sweepFactory = vm.runInNewContext(source("sweep.js")+";godotVisibilitySweep", {});
const option = source("optin.js");
const probe = (query,opt={}) => {
    const window = {...opt.window};
    const navigator={gpu:{},maxTouchPoints:0,userAgentData:{mobile:false},...opt.navigator};
    const location={search:query};
    const matchMedia=()=>({matches:opt.fine!==false});
    vm.runInNewContext(option,{window,navigator,location,matchMedia,URLSearchParams});
    return window.requestGodotFieldCompaction;
};
const on="?fieldcompact=1";
assert.equal(probe(on),true);
for(const query of ["","?fieldcompact","?fieldcompact=0","?fieldcompact=true","?fieldcompact=1&fieldcompact=1"])
    assert.equal(probe(query),false);
for(const navigator of [{gpu:null},{maxTouchPoints:1},{userAgentData:{}},{userAgentData:{mobile:true}},{userAgentData:undefined}])
    assert.equal(probe(on,{navigator}),false);
for(const opt of [{fine:false},{window:{__godotXRSession:{}}},{window:{xrInVR:true}}])
    assert.equal(probe(on,opt),false);

const batch={bounded:true,cx:-50,cy:1,cz:40,ex:30,ey:35,ez:120};
const packed=()=>{const p=new Float32Array(52);p[0]=1;p[48]=1;p[49]=.5;return p};
const sweep=sweepFactory();
sweep.include(batch);
const base=packed();
assert(!sweep.covers(base));
sweep.submitted(base);
assert(sweep.covers(base));
const moved=packed();
moved[3]=.25;assert(sweep.covers(moved));
moved[3]=.35;assert(!sweep.covers(moved)); // not cumulative
moved[3]=0;moved[2]=.001;assert(sweep.covers(moved));
moved[2]=.003;assert(!sweep.covers(moved));
for(const [i,v]of [[48,2],[49,.1],[3,NaN],[5,Infinity]]){
 const p=packed();p[i]=v;assert(!sweep.covers(p));
}
for(const b of [{bounded:false},{...batch,cz:5000},{...batch,ez:NaN}]){
 const test=sweepFactory();test.include(b);test.submitted(base);assert(!test.covers(base));
}
let state=694;
const rand=()=>((state=(Math.imul(1664525,state)+1013904223)>>>0)/4294967296)*2-1;
let hits=0;
for(let i=0;i<50000;i++){
 const p=packed();
 for(let k=0;k<4;k++)p[k]+=rand()*(k===3?.25:.0015);
 if(!sweep.covers(p))continue;
 hits++;
 for(const x of [-80,-20]) for(const y of [-34,36])for(const z of [-80,160]){
   const drift=(p[0]-base[0])*x+(p[1]-base[1])*y+(p[2]-base[2])*z-p[3]+base[3];
   assert(Math.abs(drift)<=.32);
 }
}
assert(hits>5000&&hits<45000);
console.log("PASS gate, disabled paths, changed camera, non-accumulating translation and rotation, stereo fallback, "+hits*8+" AABB corners");
