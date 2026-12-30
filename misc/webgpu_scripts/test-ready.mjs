import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const env = { document:{hidden:false}, __godotWebGPUCompilesPending:0, __godotWebGPUHoldPending:0, __godotWebGPUPackPending:0, __godotWebGPUPackStats:{compiled:11,failed:0,trim_failed:0} };
runInNewContext(readFileSync(new URL('./covered-ready.js',import.meta.url),'utf8'),{window:env});
const gpu={}, other={};
for (const reason of ['hidden','immersive','generation','frame','device','submitted','host','compilation','pipeline','held','missing','failed','trim']){
 const sample=env.GodotCoveredFrames();
 const quiet=(tick)=>sample(gpu,1,tick,gpu,true);
 for(let i=1;i<=4;i++)assert.equal(quiet(i),false);
 const original={...env};
 if(reason==='hidden')env.document={hidden:true};
 if(reason==='immersive')env.__godotXRSession={};
 if(reason==='compilation')env.__godotWebGPUCompilesPending=2;
 if(reason==='pipeline')env.__godotWebGPUPackPending=-1;
 if(reason==='held')env.__godotWebGPUHoldPending=1;
 if(reason==='missing')delete env.__godotWebGPUCompilesPending;
 if(reason==='failed')env.__godotWebGPUPackStats={compiled:11,failed:1};
 if(reason==='trim')env.__godotWebGPUPackStats={compiled:11,trim_failed:1};
 assert.equal(sample(reason==='device'?other:gpu,reason==='generation'?2:1,reason==='frame'?4:5,
  reason==='submitted'||reason==='device'?other:gpu,reason!=='host'),false,reason);
 delete env.__godotXRSession;
 Object.assign(env,original);
 for(let i=6;i<=9;i++)assert.equal(quiet(i),false);
 assert.equal(quiet(10),true);
}
delete env.__godotWebGPUHoldPending;
const fresh=env.GodotCoveredFrames();
for(let i=0;i<5;i++)assert.equal(fresh(gpu,2,i,gpu,true),i===4);
delete env.__godotWebGPUPackStats;
assert.equal(fresh(gpu,2,5,gpu,true),false);
console.log('PASS no prior hold, missing pack and 13 interruptions reset the covered-frame count, five quiet frames recover');
