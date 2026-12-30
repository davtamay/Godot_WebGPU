// Depth-only, single-sample, clear-then-load directional shadows.
// This adapter requires a positive host certificate for the current frame.
// Never infer immutability from object counts or draw similarity alone.
(function(global){
'use strict'
function createAtlasReuse({certificate,staticDraw,budgetBytes=0,settle=3,validate=false}){
 if(typeof certificate!=='function'||typeof staticDraw!=='function'||!Number.isSafeInteger(budgetBytes)||budgetBytes<0||!Number.isSafeInteger(settle)||settle<1)throw TypeError('Invalid atlas policy')
 let atlas=null,key=null,previous=null,staticTarget=null,pending=null,seen=0,last=-1
 const stats={fills:0,hits:0,bypass:0,savedDraws:0,savedTriangles:0,dynamicDraws:0,bytes:0}
 const ids=new WeakMap();let serial=0
 function id(obj){if(!obj)return 0;if(!ids.has(obj))ids.set(obj,++serial);return ids.get(obj)}
 function dispose(){if(staticTarget)staticTarget.destroy();staticTarget=null;previous=null;pending=null;atlas=null;key=null;seen=0;last=-1;stats.bytes=0}
 function begin(enc,raw,desc,texture,device){
  const a=desc.depthStencilAttachment
  if(!a||desc.colorAttachments?.length!==0||!texture||!device)return raw(desc)
  const bytes=texture.width*texture.height*(texture.format==='depth16unorm'?2:4)
  if(!['depth16unorm','depth32float'].includes(texture.format)||texture.sampleCount!==1||texture.depthOrArrayLayers!==1||texture.mipLevelCount!==1||!(texture.usage&GPUTextureUsage.COPY_DST)||bytes>budgetBytes||desc.timestampWrites||desc.occlusionQuerySet||a.depthStoreOp!=='store'||a.depthReadOnly){
   if(texture===atlas)dispose()
   return raw(desc)
  }
  let proof;try{proof=certificate(texture)}catch{proof=null}
  if(!proof?.staticScene||!proof.key||!Number.isSafeInteger(proof.tick)||proof.tick<0){
   if(texture===atlas)dispose()
   return raw(desc)
  }
  if(a.depthLoadOp==='clear'){
   if(texture!==atlas)dispose()
   if(proof.key!==key||proof.tick!==last+1){previous=null;seen=0}
   last=proof.tick;key=proof.key;atlas=texture
   pending={tick:last,clear:a.depthClearValue??0,ok:true}
   seen++
   const real=raw(desc)
   // This contract requires a dedicated, empty atlas clear.
   if(seen<settle)return real
   const token=pending
   return new Proxy(real,{get(t,k){
    const f=t[k];if(typeof f!=='function')return f
    return (...args)=>{if(k!=='end'&&k!=='setViewport'&&k!=='setScissorRect'&&k!=='pushDebugGroup'&&k!=='popDebugGroup'&&k!=='insertDebugMarker'){stats.clearMethod=String(k);token.ok=false};return f.apply(t,args)}
   },set(t,k,v){t[k]=v;return true}})
  }
  const token=pending;pending=null
  if(atlas!==texture||a.depthLoadOp!=='load'||seen<settle||key!==proof.key||!token?.ok||proof.tick!==token.tick){
   stats.why=[atlas===texture,a.depthLoadOp,seen,key===proof.key,token?.ok,proof.tick===token?.tick];previous=null;stats.bypass++;return raw(desc)
  }
  const ops=[],signature=[token.clear]
  const state={indexBuffer:null,vertices:[],groups:[],pipeline:null};let index=null,pipeline=null,saveCount=0,triangles=0,dyn=0
  const supported=new Set(['setPipeline','setBindGroup','setIndexBuffer','setVertexBuffer','setViewport','setScissorRect','setStencilReference','setBlendConstant','pushDebugGroup','popDebugGroup','insertDebugMarker','drawIndexed'])
  function replay(target,part){
   for(const op of ops)if(op.static===undefined||part===undefined||op.static===part)target[op.method](...op.args)
   target.end()
  }
  function end(){
   if(!token.ok||!saveCount){
    stats.bad=[token.ok,saveCount];previous=null;stats.bypass++;return replay(raw(desc))
   }
   const sig=JSON.stringify(signature)
   const make=(label,usage)=>device.createTexture({label,size:[texture.width,texture.height],format:texture.format,usage:usage|GPUTextureUsage.RENDER_ATTACHMENT})
   const clear=t=>({...desc,depthStencilAttachment:{...a,view:t.createView(),depthLoadOp:'clear',depthClearValue:token.clear}})
   if(validate){
    // Optional independent per-frame reference. Only used by the hash harness.
    const control=make('shadow-reference',GPUTextureUsage.COPY_SRC)
    replay(raw(clear(control)))
    validate(control)
   }
   if(previous!==sig||!staticTarget){
    if(!staticTarget){staticTarget=make('immutable shadow depth',GPUTextureUsage.COPY_SRC);stats.bytes=bytes}
    replay(raw(clear(staticTarget)),true)
    previous=sig;stats.fills++
   }else{
    stats.savedDraws+=saveCount;stats.savedTriangles+=triangles;stats.hits++
   }
   enc.copyTextureToTexture({texture:staticTarget},{texture},[texture.width,texture.height])
   stats.dynamicDraws+=dyn
   if(dyn)replay(raw(desc),false)
  }
  const api={end,label:desc.label}
  return new Proxy(api,{get(target,method){
   if(method in target)return target[method]
   if(typeof method!=='string'||method==='then')return undefined
   return (...args)=>{
    if(!supported.has(method)){stats.unsupported=String(method);token.ok=false}
    if(method==='setBindGroup'&&args[2])args[2]=args[2].slice()
    if(method==='setBlendConstant'&&args[0])args[0]=structuredClone(args[0])
    if(method==='setIndexBuffer'){state.indexBuffer=args;index=[id(args[0]),...args.slice(1)]}
    if(method==='setVertexBuffer')state.vertices[args[0]]=args.slice(1);if(method==='setBindGroup')state.groups[args[0]]=args.slice(1);if(method==='setPipeline'){state.pipeline=args[0];pipeline=id(args[0])}
    if(method==='setViewport'||method==='setScissorRect')signature.push([method,...args])
    const op={method,args}
    if(method==='drawIndexed'){
     try{op.static=staticDraw(args,proof,state)===true}catch{token.ok=false;op.static=false}
     if(op.static){saveCount++;triangles+=args[0]*(args[1]??1)/3;signature.push([index,pipeline,args])}
     else dyn++
    }
    ops.push(op)
   }
  }})
 }
 return {begin,stats,dispose}
}
// Optional browser glue for a dedicated single-device worker or page. For a
// native driver integration, call begin directly at render-pass creation.
function attachAtlasReuse(ext,accept){
 const devices=new WeakMap(),textures=new WeakMap(),undo=[]
 const wrap=(c,k,fn)=>{const base=c.prototype[k];function hook(...args){return fn(this,base.bind(this),...args)}c.prototype[k]=hook;undo.push(()=>{if(c.prototype[k]===hook)c.prototype[k]=base})}
 wrap(GPUDevice,'createTexture',(d,raw,o)=>{
  const size=o.size;const probe={width:size.width??size[0],height:size.height??size[1],format:o.format,sampleCount:o.sampleCount??1};const t=raw(accept(probe)?{...o,usage:o.usage|GPUTextureUsage.COPY_DST}:o)
  if(accept(t))devices.set(t,d)
  return t
 })
 wrap(GPUTexture,'createView',(t,raw,o)=>{
  const v=raw(o)
  if(devices.has(t)&&(!o||(!o.baseMipLevel&&!o.baseArrayLayer&&(!o.dimension||o.dimension==='2d'))))textures.set(v,t)
  return v
 })
 wrap(GPUCommandEncoder,'beginRenderPass',(e,raw,o)=>{
  const t=textures.get(o.depthStencilAttachment?.view)
  return t?ext.begin(e,raw,o,t,devices.get(t)):raw(o)
 })
 return ()=>{undo.reverse().forEach(f=>f());ext.dispose()}
}
global.ShadowReuse={createAtlasReuse,attachAtlasReuse}
})(globalThis)
