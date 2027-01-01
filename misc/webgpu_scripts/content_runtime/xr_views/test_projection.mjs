import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const create=runInNewContext(readFileSync(new URL('projection.js',import.meta.url),'utf8')+'\ncreateCheckedProjection');
function texture(w=704,h=704,layers=2,format='rgba8unorm'){
    return {width:w,height:h,depthOrArrayLayers:layers,format,usage:20,dimension:'2d',sampleCount:1,
        createView(d={}){return {texture:this,d}},destroy(){this.destroyed=true}};
}
function setup(){
    const events=[],passes=[],submits=[];
    let lose;
    const device={lost:new Promise(resolve=>lose=resolve),
        queue:{submit(cmd){submits.push(cmd)}},createShaderModule:d=>d,
        createRenderPipeline:d=>({...d,getBindGroupLayout:()=>({})}),
        createSampler:()=>({}),createBindGroup:d=>d,
        createTexture:({size,format})=>texture(...size,format),
        createCommandEncoder:()=>({
            beginRenderPass(desc){
                const record={desc};passes.push(record);
                return {setViewport(...v){record.viewport=v},setScissorRect(...v){record.scissor=v},
                    setPipeline(v){record.pipeline=v},setBindGroup(){},draw(n){record.vertices=n},end(){}};
            },finish(){return {}}
        })};
    const layer={}, shared=texture(),images=[0,1].map(i=>({viewport:{x:0,y:0,width:704,height:704},
        colorTexture:shared,reads:0,queries:0,desc:{dimension:'2d',baseArrayLayer:i,arrayLayerCount:1,mipLevelCount:1},
        getViewDescriptor(){this.reads++;return this.desc}}));
    const session={frameRate:90,renderState:{layers:[layer]},environmentBlendMode:'alpha-blend'};
    const xr={session,frame:{},pose:{views:[0,1]},layer,layer_generation:1,gpu_color_format:shared.format,
        gpu_binding:{getViewSubImage(l,i){assert.equal(l,layer);images[i].queries++;return images[i]}}};
    const imports={n:0,clear(){this.n++}},module={GodotWebGPUXR:imports,preinitializedWebGPUDevice:device};
    const bridge=create(v=>events.push(v));
    const acquire=()=>bridge.acquire(xr,layer,module);
    function draw(out,n=2){
        for(let i=0;i<n;i++){
            const v=bridge.view(out.colorTexture,{dimension:'2d',baseArrayLayer:i,arrayLayerCount:1});
            bridge.begin(device.createCommandEncoder(),{colorAttachments:[{view:v,loadOp:'load',storeOp:'store'}]});
        }
    }
    return {bridge,xr,device,layer,images,imports,events,passes,submits,acquire,draw,lose};
}
test('view descriptors read once, no subsequent-frame shortcut or observer resource leakage',()=>{
    const x=setup();
    const a=x.acquire(); assert.equal(x.acquire(),a);
    assert.equal(a,x.images[0]);x.draw(a);x.bridge.finish(true);
    x.xr.frame={};x.images[1].viewport.width=550;
    const b=x.acquire();x.draw(b);x.bridge.finish(true);
    for(const e of x.images)assert.deepEqual([e.queries,e.reads],[2,2]);
    const [f,g]=x.events;
    assert.equal(f.projectionWrites,2);assert.equal(f.copyPasses,0);assert.equal(f.stageBytes,0);
    assert.equal(f.budgetMs,1000/90);
    assert.equal(g.shared,false);assert.equal(g.copyPasses,2);assert.equal(g.stageBytes,704*704*8);
    assert.equal(g.clearedPixels,704*704);
    assert(!JSON.stringify(g).includes('colorTexture'));
});
test('permuted full color layers remap only projection slices without copies or staging',()=>{
    const x=setup();
    for(const v of x.images)v.desc.baseArrayLayer=1-v.desc.baseArrayLayer;
    const out=x.acquire(); x.draw(out);x.bridge.finish(true);
    assert.deepEqual(x.passes.map(p=>p.desc.colorAttachments[0].view.d.baseArrayLayer),[1,0]);
    assert(x.events[0].remap);assert.equal(x.events[0].copyPasses,0);
    assert.equal(x.events[0].stageBytes,0);
});
test('side-by-side AR retains other rectangles, color format and shader alpha',()=>{
    const x=setup(), t=texture(1100,800,1,'bgra8unorm-srgb');
    x.xr.gpu_color_format=t.format;
    for(const [i,v] of x.images.entries()){
        v.desc.baseArrayLayer=0;v.colorTexture=t;
        v.viewport={x:i*550,y:30,width:i?450:550,height:740};
    }
    const out=x.acquire();x.draw(out);x.bridge.finish(true);
    assert.equal(x.submits.length,1);assert.equal(x.events[0].stageBytes,550*740*8);
    const [left,right]=x.passes.slice(-2);
    assert.deepEqual(left.viewport,[0,30,550,740,0,1]);
    assert.deepEqual(right.scissor,[550,30,450,740]);
    for(const p of [left,right]){
        assert.equal(p.desc.colorAttachments[0].loadOp,'load');
        assert.equal(p.pipeline.fragment.targets[0].format,t.format);
        assert.equal(p.pipeline.fragment.targets[0].blend,undefined);
        assert.match(p.pipeline.fragment.module.code,/return textureSampleLevel/);
        assert.equal(p.vertices,3);
    }
});
test('distinct eye textures and swapped targets after same-session resize',()=>{
    const x=setup();x.draw(x.acquire());x.bridge.finish(true);
    x.xr.frame={};
    for(const v of x.images){v.colorTexture=texture(880,800,1);v.viewport.width=880;
        v.viewport.height=800;v.desc.baseArrayLayer=0;}
    const before=x.acquire();
    assert.equal(before.viewport.width,704);
    x.draw(before);x.bridge.finish(true);
    assert.equal(x.passes.at(-1).desc.colorAttachments[0].view.texture,x.images[1].colorTexture);
    assert.equal(x.events.at(-1).clearedPixels,880*800*2);
    x.xr.session={...x.xr.session,frameRate:undefined};x.xr.frame={};
    const after=x.acquire();
    assert(before.colorTexture.destroyed);assert.equal(after.viewport.width,880);
    x.draw(after);x.bridge.finish(true);
    assert.equal(x.events.at(-1).epoch,2);assert.equal(x.events.at(-1).budgetMs,null);
});
test('unsupported descriptors, inactive layers, overlap and incomplete outputs never submit stale copies',()=>{
    for(const change of [
        x=>x.xr.session.renderState.layers=[],
        x=>x.images[0].viewport.width=0,x=>x.images[0].viewport.x=1,
        x=>x.images[0].desc.baseArrayLayer=1,x=>x.images[1].desc.arrayLayerCount=2,
        x=>x.images[0].desc.baseMipLevel=1,x=>x.images[1].desc.baseArrayLayer=-1,
        x=>x.images[0].colorTexture.format='bgra8unorm',x=>x.images[0].getViewDescriptor=()=>{throw Error('expired')},
        x=>x.images[0].depthStencilTexture=texture(),x=>delete x.images[1].getViewDescriptor,
    ]){
        const x=setup();change(x);assert.equal(x.acquire(),null);assert.equal(x.acquire(),null);
        x.bridge.finish(true);assert.equal(x.submits.length,0);assert(x.events[0].error);
        assert(x.images.every(v=>v.reads<=1&&v.queries<=1));
    }
    const x=setup();x.images[0].viewport.width=612;x.draw(x.acquire(),1);x.bridge.finish(true);
    assert.equal(x.submits.length,0);assert(x.events[0].error);
});
test('paired warp depth and motion survive only compatible full layers',()=>{
    const x=setup(),d=texture(352,352,2,'depth32float'),m=texture(352,352,2,'rgba16float');
    for(const v of x.images)Object.assign(v,{depthStencilTexture:d,motionVectorTexture:m});
    const a=x.acquire();assert.equal(a.depthStencilTexture,d);assert.equal(a.motionVectorTexture,m);
    x.draw(a);x.bridge.finish(true);x.xr.frame={};x.images[0].viewport.width=580;
    assert.equal(x.acquire(),null);
});
test('loss invalidates cached staging and cannot damage the next device',async()=>{
    const x=setup();x.images[0].viewport.width=612;const a=x.acquire();
    x.lose({});await Promise.resolve();
    assert(a.colorTexture.destroyed);assert.equal(x.acquire(),null);
    assert.equal(x.events.at(-1).event,'device-lost');assert.equal(x.submits.length,0);
});
test('legacy imageIndex and mono, callback exceptions and rejected sessions',()=>{
    const x=setup();
    x.images.forEach((e,i)=>{delete e.getViewDescriptor;e.imageIndex=i});
    const a=x.acquire();x.draw(a);x.bridge.finish(true);assert(x.events[0].shared);
    x.xr.frame={};x.xr.pose.views=[0];x.images[0].colorTexture=texture(704,704,1);
    const b=x.acquire();x.draw(b,1);x.bridge.finish(true);assert.equal(x.events[1].projectionWrites,1);
    x.xr.frame={};x.images[0].viewport.width=500;const c=x.acquire();x.draw(c,1);
    x.bridge.finish(false);assert(x.events.at(-1).error);assert.equal(x.submits.length,0);
    x.xr.frame={};const e=x.acquire();x.draw(e,1);x.xr.session=null;
    x.bridge.finish(true);assert(x.events.at(-1).error);assert.equal(x.submits.length,0);
});
