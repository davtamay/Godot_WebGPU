import assert from 'node:assert/strict'
import './shadow-reuse.js'
globalThis.GPUTextureUsage={COPY_SRC:1,COPY_DST:2,RENDER_ATTACHMENT:16}
const atlas={width:4,height:4,usage:18,format:'depth32float',sampleCount:1,mipLevelCount:1,depthOrArrayLayers:1}
let serial=0,allocated=0,copies=0,staticSubmitted=0,movingSubmitted=0,indirect=0,destroyed=0,bundles=0
const device={createTexture(){allocated++;return {destroy(){destroyed++},createView(){return {}}}}}
const encoder={copyTextureToTexture(){copies++}}
const raw=()=>({setIndexBuffer(){},setPipeline(){},setBindGroup(){},drawIndexed(n){if(n===300)staticSubmitted++;else movingSubmitted++},drawIndirect(){indirect++},executeBundles(){bundles++},end(){}})
const index={},pipeline={}
let key='P',live=true
function configure(budgetBytes){
 return ShadowReuse.createAtlasReuse({budgetBytes,settle:2,
 certificate:()=>live?{key,tick:serial,staticScene:true}:null,
 staticDraw:args=>args[0]===300})
}
let cache=configure(64)
function tick(opts={}){
 serial+=opts.advance??1
 const make=op=>cache.begin(encoder,raw,{colorAttachments:[],depthStencilAttachment:{view:{},depthLoadOp:op,depthClearValue:0,depthStoreOp:'store'}},atlas,device)
 const clear=make('clear')
 if(opts.badClear)clear.drawIndexed(3)
 clear.end()
 const p=make('load')
 p.setPipeline(pipeline)
 p.setIndexBuffer(index,'uint32')
 if(opts.bundle)p.executeBundles([])
 if(opts.indirect)p.drawIndirect()
 p.drawIndexed(300,8,opts.offset??4)
 p.drawIndexed(45,1,0)
 p.end()
}
tick();tick();tick()
assert.deepEqual([allocated,copies,staticSubmitted,movingSubmitted,cache.stats.hits],[1,2,2,3,1])
tick({offset:8});assert.equal(cache.stats.fills,2)
tick({indirect:true});tick({bundle:true});tick({badClear:true})
assert.deepEqual([indirect,bundles,cache.stats.hits],[1,1,1])
key='Q';tick();tick();tick()
assert.equal(cache.stats.hits,2)
tick({advance:0});tick({advance:3});assert.equal(cache.stats.hits,2)
live=false;tick();assert.equal(destroyed,1)
live=true;cache=configure(63);tick();tick();tick()
assert.equal(allocated,1)
console.log('PASS static, moving, topology, indirect, bundle, nonempty clear, pose, repeated or skipped tick, release, memory bypass')
