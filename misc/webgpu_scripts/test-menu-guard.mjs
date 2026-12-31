import fs from 'node:fs';
import assert from 'node:assert/strict';
const src=fs.readFileSync(new URL('../../platform/web/js/engine/engine.js', import.meta.url),'utf8');
const part=src.slice(src.indexOf("'prepareCachedGame': function"),src.indexOf(' * Start the game instance using the given configuration override'));
const body=part.slice(0,part.lastIndexOf('/**'));
const tick=()=>new Promise(setImmediate);
for(const mode of ['uncached','xr','mobile','hidden','disabled','lowcpu','eager','idle','normal','changed','unsupported','savedata','cellular']){
 const calls=[],stamp='a'.repeat(64),origin='https://example.org',config={experimentalWebGPU:true,webgpuAdaptiveStartup:true,webgpuStreamParts:true,executable:'e',mainPackParts:[stamp]};
 let dom,idle;
 const window={location:{search:''},__godotImageOrder:{sha:stamp},crossOriginIsolated:true,localStorage:{getItem:()=>mode==='uncached'?null:stamp},
 requestIdleCallback:fn=>idle=fn};
 const document={baseURI:origin+'/',hidden:false,readyState:'loading',addEventListener:(e,fn)=>{assert.equal(e,'DOMContentLoaded');dom=fn}};
 const navigator={hardwareConcurrency:mode==='lowcpu'?8:20,deviceMemory:8,gpu:{},connection:{saveData:mode==='savedata',type:mode==='cellular'?'cellular':'wifi'},userAgentData:{mobile:mode==='mobile'}};
 const proto=Function('window','document','navigator','performance','return ({'+body+'})')(window,document,navigator,{getEntriesByName:()=>[{transferSize:0,decodedBodySize:2000}]});
 const instance={...proto,config,delivery:{ready:Promise.resolve(mode==='unsupported'?'supported':'unsupported')},init:async()=>calls.push('init'),preloadMainPack:async()=>calls.push('pack')};
 if(mode==='xr')window.__godotXRSession={};
 if(mode==='changed')window.__godotImageOrder.sha='b'.repeat(64);
 if(mode==='hidden')document.hidden=true;
 if(mode==='disabled')instance.startRequested=true;
 instance.prepareCachedGame({allowCompactPool:true,menuFirst:mode!=='eager'});
 if(mode==='changed')window.__godotImageOrder.sha='c'.repeat(64);
 await tick();
 const warm=['eager','normal','idle','lowcpu','mobile','cellular'].includes(mode);
 assert.deepEqual(calls,warm?['init','pack']:[],mode);
 assert.equal(instance.cachedLaunch?.menuFirst===true,['normal','idle'].includes(mode),mode);
}
console.log('13 readiness guard cases passed')
