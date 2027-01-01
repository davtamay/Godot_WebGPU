import assert from 'node:assert/strict';
import {test} from 'node:test';
import {certifyCasters,createSunCache,contains} from './sun_cache.mjs';

const surface={id:'leaf',coverage:'cutout',reviewed:true,frozen:true,fullInstances:true,moving:false,
    wind:false,skinned:false,displaced:false,deforming:false,viewDependent:false,lodStable:true,
    timeDependent:false,animated:false,complete:true,transform:0,mesh:0,material:0,shader:0,lod:0,
    layer:0,instances:0,visibility:0,deformation:0,immutableAlpha:true,residentMips:true,
    alphaTestStable:true,texture:1,sampler:0,mips:1,uv:0,threshold:0};
const actor={id:'actor',moving:true,skinned:true};
const catalog=certifyCasters([surface,actor],1);
const generation={device:1,world:1,stream:1,light:1,projection:1,layer:1,pipeline:1,clock:1};
function frame(serial,extra={}){
    const corners=Array.from({length:8},(_,i)=>[i&1?20:-20,i&2?20:-20,i&4?20:-20]);
    return {serial,corners,eye:[0,1.7,0],forward:[0,0,-1],api:'webgpu',renderer:'mobile',eyes:1,xr:false,
        mode:'orthogonal',suns:1,distance:60,dynamicDistance:60,resolution:4096,format:'depth32float',
        samples:1,filter:'pcf',angular:0,complete:true,frustumCertified:true,fullPrism:true,late:false,
        lost:false,streamReady:true,resourcesReady:true,motionDiscontinuity:false,worldID:'A',deviceID:'one',
        basis:[1,0,0,0,1,0,0,0,1],pancake:20,texel:1/16,depthSpan:276,bias:.1,normalBias:2,fade:.32,
        opacity:.9,filterRevision:0,guardTexels:8,filterReach:4,biasReach:3,casterCeiling:20,
        versions:{...generation},catalog,catalogVersion:1,...extra};
}
const enabled=options=>createSunCache({enabled:true,...options});
const ready=(ticket,extra={})=>({ticket,complete:true,depthValid:true,allCasters:true,validated:true,ready:true,map:{},...extra});
function filled(options){
    const c=enabled(options),r=c.evaluate(frame(1));
    assert.equal(r.mode,'ordinary');assert(r.refresh);
    assert(c.publish(r.refresh,ready(r.refresh)));
    return c;
}
test('disabled by default and does not request a map',()=>{
    const r=createSunCache().evaluate(frame(1));assert.equal(r.reason,'disabled');assert.equal(r.refresh,null);
});
test('a copied decision cannot omit live actors',()=>{
    const c=filled(),r=c.evaluate(frame(2));
    assert.deepEqual(r.dynamic,['actor']);
    assert.equal(c.validForSubmission({...r,dynamic:[]},frame(2)),false);
    assert.equal(c.validForSubmission(r,frame(2)),false);
});
test('a fabricated submission with no resident atlas falls back',()=>{
    const c=enabled();c.evaluate(frame(1));
    assert.equal(c.validForSubmission({mode:'reuse',serial:1},frame(1)),false);
});
test('certified cutouts and opaque surfaces partition independently of dynamic inputs',()=>{
    assert.deepEqual(catalog.live,['actor']);assert.deepEqual(catalog.immutable,['leaf']);
    assert.throws(()=>certifyCasters([surface,surface],1));assert.throws(()=>certifyCasters([surface],-1));
    assert.throws(()=>catalog.live.push('new'));
    const opaque=certifyCasters([{...surface,coverage:'opaque',residentMips:false}],0);
    assert.equal(opaque.immutable.length,1);
    const c=filled(),r=c.evaluate(frame(2));
    assert.deepEqual(r.dynamic,['actor']);assert(c.validForSubmission(r,frame(2)));
});
for(const k of Object.keys(surface).filter(k=>k!=='id')){
    test('defers uncertain '+k+' to live shadows',()=>{
        const v=surface[k];
        const value=typeof v==='boolean'?!v:undefined;
        const spec=certifyCasters([{...surface,[k]:value}],1);
        assert.deepEqual(spec.live,['leaf']);
        assert.equal(enabled().evaluate(frame(1,{catalog:spec})).reason,'no-static-casters');
    });
}
for(const [field,value]of Object.entries({api:'webgl',renderer:'forward',eyes:2,xr:true,mode:'cascades',
    suns:2,distance:59,dynamicDistance:36,resolution:2048,format:'depth16unorm',samples:4,filter:'pcss',angular:.1,
    complete:false,fullPrism:false,late:true,lost:true,streamReady:false,resourcesReady:false,
    motionDiscontinuity:true,frustumCertified:false,worldID:'',deviceID:null,corners:[],forward:[0,0,0],eye:[NaN,0,0],
    basis:[1,0,0,0,1,0,0,0,-1],texel:0,depthSpan:0,guardTexels:7,filterReach:Infinity,
    biasReach:-1,filterRevision:-1,casterCeiling:NaN,pancake:-1,bias:NaN,normalBias:Infinity,opacity:2,fade:-1,
    catalog:{...catalog},catalogVersion:0,versions:{}})){
    test('ordinary fallback for '+field,()=>{
        const c=filled(),r=c.evaluate(frame(2,{[field]:value}));
        assert.equal(r.mode,'ordinary');assert.equal(r.refresh,null);
        assert.notEqual(c.evaluate(frame(3)).mode,'reuse');
    });
}
for(const k of Object.keys(generation)){
    test('rejects changed and rolled back '+k+' revision',()=>{
        const c=filled(),n=frame(2);n.versions[k]++;
        const r=c.evaluate(n);assert(r.refresh);assert(c.publish(r.refresh,ready(r.refresh)));
        assert.equal(c.evaluate(frame(3)).reason,'stale-revision');
    });
}
for(const field of ['transform','mesh','material','shader','layer','instances','lod','visibility','texture','mips','uv','threshold','sampler']){
    test('changed immutable '+field+' requires a fresh map',()=>{
        const c=filled();
        const next=certifyCasters([{...surface,[field]:surface[field]+1},actor],2);
        assert.equal(c.evaluate(frame(2,{catalog:next,catalogVersion:2})).reason,'refresh');
    });
}
for(const [key,v]of Object.entries({worldID:'B',deviceID:'two',fade:.33,opacity:.92,normalBias:3,
    basis:[0,1,0,-1,0,0,0,0,1],bias:.2,texel:.064,depthSpan:277,pancake:19,filterRevision:1})){
    test('changed '+key+' cannot use the prior sample footprint',()=>{
        assert.equal(filled().evaluate(frame(2,{[key]:v})).reason,'refresh');
    });
}
for(let axis=0;axis<3;axis++)for(const sign of [-1,1]){
    test('coverage checks side '+axis+' / '+sign+' with filter border',()=>{
        const c=filled(),r=c.evaluate(frame(2)),f=frame(3);
        const lo=sign<0;
        const x=(lo?r.grid.lo:r.grid.hi)[axis]-sign*(.5+(axis===2&&!lo?20:0));
        f.corners[lo?0:7][axis]=x;
        assert.equal(c.evaluate(f).mode,'reuse');
        f.serial++;f.corners[lo?0:7][axis]+=sign/1024;
        assert.equal(c.evaluate(f).mode,'ordinary');
    });
}
test('a newly relevant offscreen caster beyond the upper Z slab forces fallback',()=>{
    const c=filled(),r=c.evaluate(frame(2));
    assert.equal(c.evaluate(frame(3,{casterCeiling:r.grid.hi[2]})).mode,'ordinary');
});
test('no attempt to shrink coverage to fit',()=>{
    const f=frame(2);f.corners[0][0]=-300;
    assert.equal(filled().evaluate(f).reason,'cannot-cover');
    assert.equal(contains({},{},0),false);
});
test('motion discontinuities, reverse turn and duplicate frames force the normal path',()=>{
    const c=filled();
    assert.equal(c.evaluate(frame(2,{eye:[0,1.7,6]})).reason,'jump');
    assert.equal(c.evaluate(frame(3,{forward:[0,0,1],eye:[0,1.7,6]})).reason,'jump');
    assert.equal(c.evaluate(frame(3)).reason,'stale-frame');
});
test('old ticket cannot overwrite a replacement after streaming',()=>{
    const c=enabled(),a=c.evaluate(frame(1)).refresh,b=frame(2);
    b.versions.stream=2;
    const next=c.evaluate(b).refresh;
    assert(!c.publish(a,ready(a)));
    assert(c.publish(next,ready(next)));
    assert(!c.publish(next,ready(next)));
    assert.equal(c.evaluate({...b,serial:3}).mode,'reuse');
});
test('failed or aborted refresh leaves a still-covered prior map available',()=>{
    const c=filled({prewarmTexels:16}),r=c.evaluate(frame(2)),edge=frame(3);
    edge.corners[7][0]=127;
    const early=c.evaluate(edge);assert.equal(early.mode,'reuse');assert(early.refresh);
    assert(!c.publish(early.refresh,ready(early.refresh,{map:r.map})));
    const next=c.evaluate({...edge,serial:4});assert.equal(next.map,r.map);
    assert(c.cancel(next.refresh));assert(!c.publish(next.refresh,ready(next.refresh)));
    assert.equal(c.evaluate(frame(5)).map,r.map);
});
test('prewarm succeeds without changing the map already selected for this frame',()=>{
    const c=filled({prewarmTexels:16}),edge=frame(2);
    edge.corners[7][0]=127;
    const r=c.evaluate(edge),receipt=ready(r.refresh);
    assert(r.refresh);assert(c.publish(r.refresh,receipt));assert(c.validForSubmission(r,edge));
    assert.equal(c.evaluate({...edge,serial:3}).map,receipt.map);
});
test('incomplete receipts, old ownership and stale command snapshots fail closed',()=>{
    for(const k of ['ticket','complete','depthValid','allCasters','validated','ready','map']){
        const c=enabled(),ticket=c.evaluate(frame(1)).refresh;
        assert(!c.publish(ticket,ready(ticket,{[k]:null})));
        assert.equal(c.evaluate(frame(2)).reason,'refresh');
    }
    const c=enabled(),a=c.evaluate(frame(1)).refresh;
    assert.equal(c.evaluate(frame(2)).reason,'awaiting-refresh');
    c.invalidate();assert(!c.publish(a,ready(a)));
    const b=filled(),hit=b.evaluate(frame(2)),late=frame(2);late.corners[0][0]+=.01;
    assert(!b.validForSubmission(hit,late));
    assert(!b.validForSubmission(hit,frame(2)));
});
test('cancelled out-of-window ticket never becomes visible after returning',()=>{
    const c=enabled(),old=c.evaluate(frame(1)).refresh;
    const f=frame(2);f.corners[7][0]=130;
    assert(c.evaluate(f).refresh);assert(!c.publish(old,ready(old)));
    assert.equal(c.evaluate(frame(3)).mode,'ordinary');
});
