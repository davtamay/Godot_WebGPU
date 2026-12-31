import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const file = readFileSync(new URL('../../platform/web/js/engine/engine.js', import.meta.url), 'utf8');
const marker = "SafeEngine['preloadLaunchBinary'] =";
const entry = file.slice(file.indexOf(marker), file.indexOf('\n\t};',file.indexOf(marker))+4);
const site = 'https://test.invalid';
const config = {experimentalWebGPU:true,webgpuAdaptiveStartup:true,executable:'index',fileSizes:{'index.wasm':16}};
function trial(change) {
 const links=[];
 const env={
  SafeEngine:{},WebSplitEngine:{isRecording:()=>false}, URL, URLSearchParams,
  window:{isSecureContext:true,crossOriginIsolated:true,location:{origin:site,search:''}},
  navigator:{gpu:{},connection:{effectiveType:'4g'}},
  document:{hidden:false,baseURI:site+'/one/',querySelector:()=>links[0],
   createElement:()=>({relList:{supports:()=>true},setAttribute(){}}),
   head:{appendChild:e=>links.push(e)}}
 };
 const cfg={...config};
 change?.(env,cfg);
 runInNewContext(entry,env);
 const result=env.SafeEngine.preloadLaunchBinary(cfg);
 assert.equal(env.SafeEngine.preloadLaunchBinary(cfg),false);
 assert.equal(links.length,Number(result));
 if(result) {
  assert.equal(links[0].href,site+'/one/index.wasm');
  assert.equal(links[0].crossOrigin,'anonymous');
 }
 return result;
}
assert.equal(trial(),true);
for (const c of [
 e=>e.navigator.connection.saveData=true, e=>e.navigator.connection.type='cellular',
 e=>e.navigator.connection.effectiveType='3g', e=>e.document.hidden=true,
 e=>e.document.baseURI='https://other.invalid/', e=>e.window.__godotXRSession={},
 e=>e.WebSplitEngine.isRecording=()=>true, e=>e.window.location.search='?recordpipelines=fresh',
 e=>e.window.crossOriginIsolated=false, e=>e.navigator.gpu=null,
 (e,c)=>c.fileSizes={}, (e,c)=>c.engineRest='parts', (e,c)=>c.webgpuAdaptiveStartup=false,
 e=>e.document.createElement=()=>({}), e=>e.document.querySelector=()=>{throw Error('no DOM')}
]) assert.equal(trial(c),false);
console.log('PASS shared WASM preload and 15 bypass cases');