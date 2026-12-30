// Opt-in renderer extension. One instance per queue, view and surface. The caller
// submits the geometry producer before calling render(). Returned texture is
// readable until the second next render or dispose. No global API interception.
const constants=Object.freeze({aoRadius:.55,aoStrength:.35,reach:4,reflection:.7,history:.72,relativeTolerance:.01})
const finite=(v,a,b)=>Number.isFinite(v)&&v>=a&&v<=b
const pair=(p,lo,hi)=>Array.isArray(p)&&p.length===2&&p.every(x=>finite(x,lo,hi))
export function checkFrame(f) {
 if(!f?.enabled || !f?.color || f.cut===undefined || typeof f.cut!=='boolean')return 'inactive'
 if(!Number.isSafeInteger(f.frame)||f.frame<0 || !f.viewId || !f.sceneRevision)return 'missing provenance'
 const {width,height}=f.color
 if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width*height<1||
    !Number.isSafeInteger(f.budgetBytes)||width*height*36>f.budgetBytes)return 'budget'
 if(!pair(f.tanHalf,.01,12)||!pair(f.center,0,1))return 'projection'
 for (const [texture,format] of [[f.color,['rgba16float','rgba8unorm']],[f.depth,['r32float']],[f.surface,['rgba16float']],[f.motion,['rgba16float']]]) {
  if(!texture||texture.width!==width||texture.height!==height||texture.sampleCount!==1||
   texture.depthOrArrayLayers!==1||texture.dimension!=='2d'||!(texture.usage&4)||!format.includes(texture.format))return 'geometry'
 }
 const c={...constants,...f.settings}
 if(!finite(c.aoRadius,.02,3)||!finite(c.aoStrength,0,.8)||!finite(c.reach,.1,20)||
 !finite(c.reflection,0,1)||!finite(c.history,0,.9)||!finite(c.relativeTolerance,.001,.03))return 'settings'
 return ''
}
export async function createLighting(device,code) {
 const shader=device.createShaderModule({code,label:'Reprojected screen lighting'})
 const report=await shader.getCompilationInfo()
 if(report.messages.some(m=>m.type==='error'))throw Error(report.messages.map(m=>m.lineNum+': '+m.message).join('\n'))
 const entries=[{binding:0,visibility:4,buffer:{type:'uniform'}},
 ...Array.from({length:6},(_,i)=>({binding:1+i,visibility:4,texture:{sampleType:'unfilterable-float'}})),
 ...['rgba16float','rgba16float','rgba8unorm'].map((format,i)=>({binding:i+7,visibility:4,storageTexture:{format}}))]
 const layout=device.createBindGroupLayout({entries})
 const pipeline=await device.createComputePipelineAsync({layout:device.createPipelineLayout({bindGroupLayouts:[layout]}),compute:{module:shader,entryPoint:'main'}})
 const buffer=device.createBuffer({size:48,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST})
 let scope=null,last=-1,size=null,bufs=[],index=0,closed=false
 const clear=()=>{bufs.forEach(t=>t.destroy());bufs=[];size=null;scope=null}
 const dispose=()=>{if(!closed){closed=true;clear();buffer.destroy()}}
 device.lost.then(dispose)
 function render(f) {
  const reason=closed?'closed':checkFrame(f)
  if(reason){clear();return {color:f?.color,reason,reused:false}}
  const {color,depth,surface,motion,cut,frame,viewId,sceneRevision,tanHalf,center}=f
  const {width:w,height:h}=color
  const s={...constants,...f.settings}
  const key=JSON.stringify([viewId,sceneRevision,w,h,tanHalf,center,s])
  if(size!==w+'x'+h){
   clear();size=w+'x'+h
   bufs=Array.from({length:5},(_,i)=>device.createTexture({
    size:[w,h],format:i===4?'rgba8unorm':'rgba16float',
    usage:GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_SRC}))
  }
  const reused=key===scope&&!cut&&last+1===frame&&s.history>0
  const values=new Float32Array([w,h,...tanHalf,...center,s.aoRadius,s.aoStrength,s.reach,s.reflection,reused?s.history:0,s.relativeTolerance])
  const previous=index,next=index^1
  const resources=[color,depth,surface,motion,bufs[previous],bufs[2+previous],bufs[next],bufs[2+next],bufs[4]]
  const group=device.createBindGroup({layout,entries:[{binding:0,resource:{buffer}},...resources.map((t,i)=>({binding:i+1,resource:t.createView({mipLevelCount:1})}))]})
  const enc=device.createCommandEncoder()
  const pass=enc.beginComputePass({label:'Screen lighting and history rejection'})
  pass.setPipeline(pipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroups(Math.ceil(w/8),Math.ceil(h/8));pass.end()
  device.queue.writeBuffer(buffer,0,values)
  device.queue.submit([enc.finish()])
  scope=key;index=next;last=frame
  return {color:bufs[next],diagnostic:bufs[4],reused,reason:''}
 }
 return {render,dispose,reset(){scope=null}}
}
