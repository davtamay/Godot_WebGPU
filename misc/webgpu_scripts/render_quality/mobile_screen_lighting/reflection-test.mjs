import {createRequire} from 'node:module'
import {createServer} from 'node:http'
import {once} from 'node:events'
import fs from 'node:fs'
import assert from 'node:assert/strict'
const {chromium}=createRequire(process.env.PLAYWRIGHT_PACKAGE||import.meta.url)('playwright')
assert(process.env.VIX_LOCK||process.env.GODOT_LIGHTING_OFFSCREEN==='1')
const code=fs.readFileSync('mobile.wgsl','utf8')
const server=createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end('<title>Offscreen perspective reflection control</title>')})
server.listen(0,'127.0.0.1');await once(server,'listening')
const browser=await chromium.launch({channel:'chrome',args:['--force_high_performance_gpu','--enable-gpu','--mute-audio']})
try{
 const page=await browser.newPage()
 await page.addInitScript({path:'mobile.js'})
 await page.goto('http://127.0.0.1:'+server.address().port+'/')
 const result=await page.evaluate(async wgsl=>{
  const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'})
  const d=await adapter.requestDevice()
  d.pushErrorScope('validation')
  const W=192,H=128,N=W*H
  const tex=(format,sampleCount,usage)=>d.createTexture({format,sampleCount,usage,size:[W,H]})
  const c=tex('rgb10a2unorm',1,23),ms=tex('rgb10a2unorm',4,20),z=tex('depth24plus-stencil8',4,20)
  const fx=await MobileScreenLight.create(d,wgsl)
  const plane={bounds:[-1,-5.8,1,-2],height:0,tolerance:.028,roughness:.05,reach:6,materialId:'gloss'}
  const f={active:true,xr:false,eyes:1,camera:'perspective',jittered:false,tick:0,revision:'scene',cut:false,
   origin:[0,1.25,0],right:[1,0,0],down:[0,-1,0],forward:[0,0,-1],tanHalf:[.75,.5],near:.04,far:100,
   width:W,height:H,budgetBytes:20*N,ambient:.4,temporal:.7,reflection:.75,diagnostic:true,
   exclusions:[],staticExceptExclusions:true,receiver:plane}
  const scene=d.createShaderModule({code:`
   struct Out{@location(0) c:vec4f,@builtin(frag_depth) z:f32}
   @vertex fn vs(@builtin(vertex_index) id:u32)->@builtin(position) vec4f{
    return vec4f(vec2f(f32((id<<1u)&2u),f32(id&2u))*2.-1.,0.,1.);
   }
   @fragment fn fs(@builtin(position) p:vec4f)->Out{
    let d=vec2f(p.xy/vec2f(192.,128.)*2.-1.)*vec2f(.75,.5);
    let z=min(6.,1.25/max(.0001,d.y));
    let wall=select(vec3f(.74,.21,.1),vec3f(.16,.46,.7),d.x>0.);
    let sky=select(wall,vec3f(.92),d.y<-.35);
    return Out(vec4f(select(vec3f(.17,.16,.14),sky,z>=6.),1.),(.04*100./z-.04)/(100.-.04));
   }`})
  const p=await d.createRenderPipelineAsync({layout:'auto',vertex:{module:scene,entryPoint:'vs'},
   fragment:{module:scene,entryPoint:'fs',targets:[{format:c.format}]},multisample:{count:4},
   depthStencil:{format:z.format,depthWriteEnabled:true,depthCompare:'always'}})
  async function run(opts={}){
   const encoder=d.createCommandEncoder()
   const pass=encoder.beginRenderPass({colorAttachments:[{view:ms.createView(),resolveTarget:c.createView(),loadOp:'clear',storeOp:'discard'}],
    depthStencilAttachment:{view:z.createView(),depthClearValue:0,depthLoadOp:'clear',depthStoreOp:'store',stencilClearValue:0,stencilLoadOp:'clear',stencilStoreOp:'discard'}})
   pass.setPipeline(p);pass.draw(3);pass.end()
   const used=fx.schedule(encoder,encoder.beginRenderPass.bind(encoder),c,z,{...f,...opts,tick:f.tick++})
   const read=d.createBuffer({size:N*4,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ})
   encoder.copyTextureToBuffer({texture:c},{buffer:read,bytesPerRow:4*W},[W,H])
   d.queue.submit([encoder.finish()])
   await read.mapAsync(GPUMapMode.READ)
   const data=new Uint32Array(read.getMappedRange())
   let hits=0,leaks=0,bright=0,peak=0
   for(let i=0;i<N;i++){
    const blue=(data[i]>>>20)&1023
    const x=((i%W+.5)/W*2-1)*.75,y=((Math.floor(i/W)+.5)/H*2-1)*.5
    const dep=1.25/y
    if(blue>0){hits++;peak=Math.max(peak,blue);if(y<=0||dep>5.8||dep<2||Math.abs(x*dep)>1)leaks++}
    if(y>0&&dep<=5.8&&dep>=2&&Math.abs(x*dep)<1&&blue>150)bright++
   }
   read.unmap();read.destroy()
   if(!used)return {used};return opts.diagnostic===false?{used,bright}:{used,hits,leaks,peak}
  }
  const enabled=await run(),off=await run({reflection:0}),unknown=await run({receiver:null})
  const actual=await run({diagnostic:false}),hidden=await run({receiver:{...plane,bounds:[42,-5.8,50,-2]}})
  const noXR=await run({xr:true}),noBudget=await run({budgetBytes:20*N-1})
  const error=(await d.popErrorScope())?.message
  fx.dispose()
  return {enabled,off,unknown,actual,hidden,noXR,noBudget,error}
 },code)
 fs.mkdirSync('logs',{recursive:true})
 fs.writeFileSync('logs/reflection.json',JSON.stringify(result,null,2))
 console.log(JSON.stringify(result))
 assert(!result.error)
 assert(result.enabled.used&&result.enabled.hits>100&&!result.enabled.leaks&&result.actual.bright>10)
 assert(!result.off.hits&&!result.unknown.used&&!result.hidden.hits&&!result.noXR.used&&!result.noBudget.used)
 console.log('PASS')
}finally{await browser.close();server.close()}
