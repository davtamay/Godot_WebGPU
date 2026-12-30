// Optional WebGPU Mobile pre-tonemap adapter. The host controls provenance,
// viewport, XR state, budget, history resets and reflection receivers.
(function(global){
'use strict'
const bounded=(n,min,max)=>Number.isFinite(n)&&n>=min&&n<=max
const vec=(a,n)=>Array.isArray(a)&&a.length===n&&a.every(v=>bounded(v,-1e5,1e5))
const dot=(a,b)=>a.reduce((s,v,i)=>s+v*b[i],0)
function validPose(f){
 if(!f||!f.active||f.xr!==false||f.eyes!==1||f.camera!=='perspective'||f.jittered!==false)return false
 if(!Number.isSafeInteger(f.tick)||f.tick<0||typeof f.revision!=='string'||!f.revision||typeof f.cut!=='boolean')return false
 if(!vec(f.origin,3)||!vec(f.tanHalf,2)||!f.tanHalf.every(v=>bounded(v,.05,8))||
   !bounded(f.near,.001,1)||!bounded(f.far,1.01,5000))return false
 const axes=[f.right,f.down,f.forward]
 if(!axes.every(a=>vec(a,3)&&Math.abs(dot(a,a)-1)<.0001)||axes.some((a,i)=>Math.abs(dot(a,axes[(i+1)%3]))>.0001))return false
 const [a,b,c]=axes
 if(dot([a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]],c)<.9999)return false
 if(!Array.isArray(f.exclusions)||f.exclusions.length>5||!f.exclusions.every(p=>vec(p,4)&&bounded(p[3],.01,100)))return false
 if(!bounded(f.ambient,0,.6)||!bounded(f.temporal,0,.82)||!bounded(f.reflection,0,1))return false
 if(f.temporal&&f.staticExceptExclusions!==true)return false
 if(f.reflection){
  const p=f.receiver
  if(!p||!p.materialId||!vec(p.bounds,4)||p.bounds[2]<=p.bounds[0]||p.bounds[3]<=p.bounds[1]||
     !bounded(p.height,-1e4,1e4)||!bounded(p.tolerance,.001,.03)||!bounded(p.roughness,0,.46)||!bounded(p.reach,.3,8))return false
 }
 return !!(f.ambient||f.temporal||f.reflection)
}
function validTarget(f,c,d){
 return validPose(f)&&c&&d&&c.width===f.width&&c.height===f.height&&c.width===d.width&&c.height===d.height&&
  c.width>=8&&c.height>=8&&c.format==='rgb10a2unorm'&&d.format==='depth24plus-stencil8'&&c.sampleCount===1&&d.sampleCount===4&&
  c.depthOrArrayLayers===1&&d.depthOrArrayLayers===1&&c.mipLevelCount===1&&d.mipLevelCount===1&&
  (c.usage&6)===6&&(d.usage&4)!==0&&Number.isSafeInteger(f.budgetBytes)&&f.budgetBytes>=c.width*c.height*20
}
function compatible(prev,f,texture){
 if(!prev||f.cut||prev.texture!==texture||prev.tick+1!==f.tick||prev.revision!==f.revision||
  prev.near!==f.near||prev.far!==f.far||prev.tanHalf.some((v,i)=>v!==f.tanHalf[i])||
  prev.ambient!==f.ambient||prev.temporal!==f.temporal||prev.reflection!==f.reflection||
  prev.receiverKey!==JSON.stringify(f.receiver)||prev.diagnostic!==f.diagnostic)return false
 return Math.hypot(...prev.origin.map((v,i)=>v-f.origin[i]))<.35&&dot(prev.forward,f.forward)>.99&&dot(prev.down,f.down)>.99
}
const view=v=>[...v.origin,0,...v.right,0,...v.down,0,...v.forward,0]
async function create(device,wgsl){
 const module=device.createShaderModule({label:'Mobile resolved contact and edge reconstruction',code:wgsl})
 const report=await module.getCompilationInfo()
 const errors=report.messages.filter(m=>m.type==='error')
 if(errors.length)throw Error(errors.map(m=>m.lineNum+' '+m.message).join('\n'))
 const pipeline=await device.createRenderPipelineAsync({layout:'auto',
  vertex:{module,entryPoint:'vs'},fragment:{module,entryPoint:'fs',targets:[{format:'rgb10a2unorm'},{format:'rgba16float'}]},
  primitive:{topology:'triangle-list'}})
 const params=device.createBuffer({size:272,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST})
 let scratch,hist=[],groups=[],last=null,index=0,closed=false,boundC=null,boundD=null
 const stats={frames:0,history:0,cuts:0,bytes:0}
 function reset(){
  scratch?.destroy();hist.forEach(t=>t.destroy())
  scratch=null;hist=[];last=null;groups=[];boundC=null;boundD=null;stats.bytes=0
 }
 const dispose=()=>{if(!closed){closed=true;reset();params.destroy()}}
 device.lost.then(dispose)
 function schedule(encoder,raw,c,d,f,inspect){
  if(closed||!validTarget(f,c,d)){reset();return false}
  const w=c.width,h=c.height
  if(!scratch||scratch.width!==w||scratch.height!==h){
   reset()
   const make=(format,usage)=>device.createTexture({size:[w,h],format,usage:GPUTextureUsage.RENDER_ATTACHMENT|usage,label:'Mobile history'})
   scratch=make('rgb10a2unorm',GPUTextureUsage.COPY_SRC)
   hist=[make('rgba16float',GPUTextureUsage.TEXTURE_BINDING),make('rgba16float',GPUTextureUsage.TEXTURE_BINDING)]
   stats.bytes=w*h*20
  }
  if(boundC!==c||boundD!==d){
   last=null;boundC=c;boundD=d
   const z=d.createView({aspect:'depth-only',format:'depth24plus'}),source=c.createView()
   groups=hist.map(t=>device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[
    {binding:0,resource:{buffer:params}},{binding:1,resource:source},{binding:2,resource:z},{binding:3,resource:t.createView()}]}))
  }
  const reuse=f.temporal>0&&compatible(last,f,c)
  const plane=f.reflection?f.receiver:null
  const constants=new Float32Array(68)
  constants.set([...view(f),...view(reuse?last:f),...f.tanHalf,f.near,f.far,
    f.ambient,reuse?f.temporal:0,f.reflection,f.diagnostic?1:0,
    ...(plane?.bounds??[0,0,0,0]),plane?.height??0,plane?.tolerance??0,plane?.roughness??1,plane?.reach??0,...f.exclusions.flat()])
  device.queue.writeBuffer(params,0,constants)
  const pass=raw({label:'Mobile contact and temporal resolve',colorAttachments:[scratch,hist[index^1]].map(t=>({view:t.createView(),loadOp:'clear',clearValue:[0,0,0,0],storeOp:'store'}))})
  pass.setPipeline(pipeline);pass.setBindGroup(0,groups[index]);pass.draw(3);pass.end()
  encoder.copyTextureToTexture({texture:scratch},{texture:c},[w,h])
  if(inspect)inspect(device,encoder,scratch,f,reuse)
  index^=1;stats.frames++
  if(reuse)stats.history++;else stats.cuts++
  last={...f,texture:c,receiverKey:JSON.stringify(f.receiver),origin:f.origin.slice(),forward:f.forward.slice(),right:f.right.slice(),down:f.down.slice(),tanHalf:f.tanHalf.slice()}
  return true
 }
 return {stats,reset,schedule,dispose}
}
// Compatibility glue for a dedicated, single physical GPU page. A renderer
// owning its command encoders can use create().schedule directly instead.
function attach({wgsl,frame,inspect}){
 const views=new WeakMap(),devices=new WeakMap(),undo=[],pending=new WeakMap()
 let fx=null,activeDevice=null,closed=false,lastTick=-1
 const report={state:'waiting',error:'',schedule:null}
 const wrap=(type,name,fn)=>{const original=type.prototype[name];function hook(...args){return fn(this,original.bind(this),...args)}type.prototype[name]=hook;undo.push(()=>{if(type.prototype[name]===hook)type.prototype[name]=original})}
 function dispose(){if(!closed){closed=true;undo.reverse().forEach(fn=>fn());fx?.dispose();report.state='closed'}}
 if(!global.GPUDevice||!global.GPUCommandEncoder||typeof frame!=='function'||!wgsl)return {report,dispose}
 wrap(GPUDevice,'createTexture',(d,raw,o)=>{
  const t=raw(o)
  if(t.format==='rgb10a2unorm'||t.format==='depth24plus-stencil8'||(t.format==='rgba8unorm'&&t.sampleCount===1&&(t.usage&16)))devices.set(t,d)
  return t
 })
 wrap(GPUTexture,'createView',(t,raw,o)=>{
  const v=raw(o)
  if(devices.has(t))views.set(v,t)
  return v
 })
 wrap(GPUCommandEncoder,'beginRenderPass',(e,raw,o)=>{
  const job=pending.get(e)
  if(job){
   pending.delete(e)
   const next=o.colorAttachments?.[0]
   const resolved=views.get(next?.view);if(!global.__godotXRSession&&resolved?.format==='rgba8unorm'&&resolved.width===job.c.width&&resolved.height===job.c.height&&!o.depthStencilAttachment&&o.colorAttachments.length===1&&!next.resolveTarget&&next.storeOp==='store')fx.schedule(e,raw,job.c,job.d,job.f,inspect)
   else fx.reset()
  }
  const a=o.depthStencilAttachment,b=o.colorAttachments?.[0]
  if(!a||!b?.resolveTarget||o.colorAttachments.length!==1||a.depthStoreOp!=='discard'||a.depthReadOnly)return raw(o)
  const c=views.get(b.resolveTarget),d=views.get(a.view),ms=views.get(b.view)
  if(!c||!d||!ms||ms.sampleCount!==4||ms.format!==c.format)return raw(o)
  let f
  try{f=global.__godotXRSession?null:frame(c,d)}catch{f=null}
  if(!validTarget(f,c,d)){fx?.reset();return raw(o)}
  const device=devices.get(c)
  if(!activeDevice){
   activeDevice=device;report.state='compiling'
   create(device,wgsl).then(instance=>{
    if(closed){instance.dispose();return}
    fx=instance;report.state='ready';report.schedule=fx.stats
   }).catch(e=>{report.state='failed';report.error=String(e)})
  }
  if(!fx||activeDevice!==device||lastTick===f.tick)return raw(o)
  lastTick=f.tick
  pending.set(e,{c,d,f})
  return raw({...o,depthStencilAttachment:{...a,depthStoreOp:'store'}})
 })
 return {report,dispose}
}
global.MobileScreenLight={create,attach,validPose,validTarget,compatible}
})(globalThis)
