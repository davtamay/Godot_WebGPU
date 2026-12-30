import {createRequire} from 'node:module'
import {createServer} from 'node:http'
import {once} from 'node:events'
import fs from 'node:fs'
import assert from 'node:assert/strict'
const {chromium}=createRequire(process.env.PLAYWRIGHT_PACKAGE||import.meta.url)('playwright')
assert(process.env.VIX_LOCK||process.env.GODOT_LIGHTING_OFFSCREEN==='1','Offscreen GPU job must be authorized by the host');fs.mkdirSync('logs',{recursive:true})
const shader=fs.readFileSync('screen-lighting.wgsl','utf8')
const module=fs.readFileSync('screen-lighting.mjs','utf8')
const server=createServer((req,res)=>{res.setHeader('Content-Type',req.url==='/screen-lighting.mjs'?'text/javascript':'text/html');res.end(req.url==='/screen-lighting.mjs'?module:'<title>Offscreen</title>')})
server.listen(0,'127.0.0.1');await once(server,'listening')
const browser=await chromium.launch({channel:'chrome',args:['--force_high_performance_gpu','--enable-gpu','--mute-audio']})
try{
 const page=await browser.newPage()
 await page.goto('http://127.0.0.1:'+server.address().port+'/')
 const result=await page.evaluate(async shader=>{
  const {createLighting}=await import('/screen-lighting.mjs')
  const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'})
  const d=await adapter.requestDevice()
  const errors=[]
  d.addEventListener('uncapturederror',e=>errors.push(e.error.message))
  d.pushErrorScope('validation')
  const ext=await createLighting(d,shader)
  const W=128,H=64,N=W*H
  const input=(data,format,bytes)=>{
   const t=d.createTexture({size:[W,H],format,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST})
   d.queue.writeTexture({texture:t},data,{bytesPerRow:W*bytes},[W,H])
   return t
  }
  const read=async(t,bytes)=>{
   const b=d.createBuffer({size:bytes*N,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST})
   const e=d.createCommandEncoder();e.copyTextureToBuffer({texture:t},{buffer:b,bytesPerRow:W*bytes},[W,H])
   d.queue.submit([e.finish()])
   await b.mapAsync(GPUMapMode.READ)
   const a=bytes===4?new Uint8Array(b.getMappedRange()).slice():new Float16Array(b.getMappedRange()).slice()
   b.unmap();b.destroy();return a
  }
  const z=new Float32Array(N),normal=new Float16Array(N*4),mv=new Float16Array(N*4),src=new Float16Array(N*4)
  for(let i=0;i<N;i++){
   const x=i%W,y=(i/W)|0,mirror=x>=37&&x<63,wall=x>=63
   z[i]=wall?2.4:2
   if(y>=45&&x>6&&x<21)z[i]=1.91
   if(x===0)z[i]=0
   normal.set(mirror?[.8660254,0,-.5,.05]:[0,0,-1,1],i*4)
   mv.set([0,0,z[i],0],i*4)
   src.set(wall?[2,.4,.1,1]:[.19+.12*(x%2),.23,.27,.7],i*4)
  }
  const half=a=>input(a,'rgba16float',8)
  const f={enabled:true,cut:false,frame:0,viewId:'left',sceneRevision:'test',tanHalf:[1,.5],center:[.5,.5],budgetBytes:N*36,
   color:half(src),surface:half(normal),motion:half(mv),depth:input(z,'r32float',4)}
  const run=async(opts={})=>{
   const out=ext.render({...f,...opts,frame:f.frame++})
   if(out.reason)return {reason:out.reason,bypass:out.color===f.color}
   const diag=await read(out.diagnostic,4),image=await read(out.color,8)
   const count=[0,0,0,0],max=[0,0,0,0];let nonfinite=0,alpha=0,sky=0,bright=0,shaded=0
   for(let i=0;i<N;i++){
    for(let j=0;j<4;j++){
     const k=i*4+j
     if(diag[k])count[j]++;max[j]=Math.max(max[j],diag[k])
     if(!Number.isFinite(image[k]))nonfinite++
     if(i%W===0&&src[k]!==image[k])sky++
    }
    if(src[i*4+3]!==image[i*4+3])alpha++
    if(diag[i*4+1]>0&&image[i*4]>.001+src[i*4])bright++
    if(diag[i*4]>0&&image[i*4+2]+.0001<src[i*4+2])shaded++
   }
   const pixel=(x,y)=>diag[(W*y+x)*4+2]
   return {count,max,nonfinite,alpha,sky,bright,shaded,reused:out.reused,samples:[5,6,7,8,9,10,11,12].map(x=>pixel(x,12)),value:image[(W*12+12)*4]}
  }
  const initial=await run()
  const M=new Float16Array(mv)
  for(const [i,v] of [[5,[0,0,0,0]],[6,[0,0,1,0]],[7,[.75,0,2,0]],[8,[-.1,0,2,0]],[9,[0,0,2,1]],[10,[NaN,0,2,0]],[12,[1/W,0,2,0]]])M.set(v,(12*W+i)*4)
  const A=new Float16Array(normal);A.set([.8,0,-.6,1],(12*W+11)*4)
  const moving=await run({motion:half(M),surface:half(A)})
  const cut=await run({cut:true})
  const eye=await run({viewId:'right'})
  const revision=await run({viewId:'right',sceneRevision:'other'})
  const changed=await run({viewId:'right',sceneRevision:'other',tanHalf:[1.01,.5]})
  f.frame+=2
  const skipped=await run({viewId:'right',sceneRevision:'other',tanHalf:[1.01,.5]})
  const disabled=await run({enabled:false}),budget=await run({budgetBytes:N*36-1}),missing=await run({motion:null}),settings=await run({settings:{history:.99}})
  const off=await run({settings:{aoStrength:0,reflection:0,history:0}})
  ext.dispose()
  const closed=await run()
  const validation=await d.popErrorScope()
  if(validation)errors.push(validation.message)
  return {adapter:[adapter.info.vendor,adapter.info.architecture],initial,moving,cut,eye,revision,changed,skipped,disabled,budget,missing,settings,off,closed,errors}
 },shader)
 fs.writeFileSync('logs/lighting.json',JSON.stringify(result,null,2))
 console.log(JSON.stringify(result.initial),JSON.stringify(result.moving),result.errors)
 assert.deepEqual(result.errors,[])
 for(const name of ['initial','moving','cut','eye','revision','changed','skipped','off']){
  const s=result[name]
  assert.equal(s.nonfinite+s.alpha+s.sky,0)
  if(name!=='moving')assert.equal(s.count[2],0)
 }
 assert(result.initial.bright>0&&result.initial.shaded>0)
 assert(result.moving.count[2]>0&&result.moving.value>result.initial.value)
 assert.deepEqual(result.moving.samples.slice(0,7),Array(7).fill(0))
 assert(result.moving.samples[7]>0)
 assert.deepEqual(result.off.count.slice(0,3),[0,0,0])
 for(const name of ['disabled','budget','missing','settings','closed'])assert(result[name].bypass)
 console.log('PASS')
}finally{await browser.close();server.close()}
