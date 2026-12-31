// The actual startup loader enters Emscripten before or after compilation. No fake timing assertions.
import fs from 'node:fs'
import assert from 'node:assert/strict'
const src=fs.readFileSync(new URL('../../platform/web/js/engine/startup.js', import.meta.url),'utf8')
for(const staged of [false,true])for(const mode of ['stream','unsupported','transport','bad','instantiate','mime','reusable']){
 const events=[]
 const error=new Error('synthetic')
 if(mode==='bad')error.name='CompileError'
 const record=(stage)=>events.push(stage)
 const stream=async r=>{
  record('compile')
  assert.equal(r.headers.get('content-type'),'application/wasm')
  await r.arrayBuffer()
  if(mode==='bad'||mode==='transport')throw error
  return 'module'
 }
 const wasm={compileStreaming:mode==='unsupported'?undefined:stream,compile:async()=>{record('buffer');return 'module'},instantiate:async m=>{
  assert.equal(m,'module')
  if(mode==='instantiate')throw error
  return 'instance'
 }}
 function Godot(options){
  record('begin')
  return new Promise(resolve=>options.instantiateWasm({},(i,m)=>{
   assert.equal(i,'instance');assert.equal(m,'module')
   resolve({initFS:async()=>record('FS')})
  }))
 }
 const api=Function('Godot','WebAssembly','WebSplitEngine',src+'\nreturn WebGPUStartup')(Godot,wasm,{instantiated:async()=>record('WASM')})
 const config={unloadAfterInit:mode!=='reusable',getModuleConfig:()=>({})}
 const response=new Response('stub',{headers:{'content-type':mode==='mime'?'text/plain':'application/wasm'}})
 const p=api.init(config,'index',Promise.resolve(response),Promise.resolve(null),async r=>{assert.equal(r,response);record('recover');return new Uint8Array()},()=>staged)
 if(['bad','instantiate'].includes(mode)){
  await assert.rejects(p,e=>e===error)
  assert(!events.includes('recover'))
 }else{
  await p
  if(mode==='reusable')assert.equal(await response.text(),'stub')
  assert.equal(events.at(-1),'FS')
  assert.equal(events.includes('recover'),mode==='transport')
 }
 assert.equal(events[0],staged?(mode==='unsupported'?'buffer':'compile'):'begin')
 assert.equal(events.filter(e=>e==='begin').length,(staged&&mode==='bad')?0:1)
}
console.log('14 streaming, ordering and failure cases passed')
