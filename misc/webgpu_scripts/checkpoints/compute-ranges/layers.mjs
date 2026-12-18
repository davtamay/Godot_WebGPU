// SSIL normal gather only. Reuse the unmodified snapshots and stock pipeline captured by gather-quality.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
const {chromium}=createRequire(process.env.PLAYWRIGHT_PACKAGE||'C:/ws/xr/testbed/package.json')('playwright');
const root=process.env.GATHER_DATA||'../msaa-bandwidth/';
const digest=x=>createHash('sha256').update(x).digest('hex');
const rec=['stock','fused'].map(arm=>JSON.parse(fs.readFileSync(root+arm+'-capture.json')));
const source=rec[0].programs.SsilShaderRD;
assert.equal(digest(source),'481e987febf3bb7c5708338b8c1735dc19404795d7312acebff334bd3ccb0eb7');
assert(!source.includes('params.pass_uv_offset'));
const candidate=source.replace('@compute @workgroup_size','var<private> view_layer : i32;\n@compute @workgroup_size')
 .replace('gl_GlobalInvocationID : vec3<u32>) {','gl_GlobalInvocationID : vec3<u32>) {\n  view_layer = i32(gl_GlobalInvocationID.z);')
 .replaceAll('params.m','view_layer')
 .replaceAll('params.pass_coord_offset','vec2<i32>(view_layer & 1i, view_layer >> 1u)')
 .replaceAll('texture_storage_2d<','texture_storage_2d_array<')
 .replace(/textureStore\((dest_image|edges_weights_image), (v_\d+), /g,'textureStore($1, $2, view_layer, ');
assert.equal(candidate.match(/textureStore\(.+?, view_layer, /g).length,2);
const paths=new Map();
for(const r of rec)for(const f of r.shots){
 const name='snap-'+r.arm+'-'+f.target+'.bin';
 assert.equal(digest(fs.readFileSync(root+name)),f.sha);paths.set('/'+name,root+name);
}
const server=createServer((req,res)=>{
 if(req.url==='/')return res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><link rel="icon" href="data:,">');
 if(req.method!=='GET'||!paths.has(req.url))return res.writeHead(404).end();
 fs.createReadStream(paths.get(req.url)).pipe(res);
});
const mode=process.argv[2]||'quick';
async function run({mode,source,candidate,shots}){
 const reverse=mode==='reverse',control=mode==='control',quick=mode==='quick';
 const ok=(v,msg)=>{if(!v)throw Error(msg)};
 const hash=async b=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',b))].map(x=>x.toString(16).padStart(2,'0')).join('');
 const a=await navigator.gpu.requestAdapter({powerPreference:'high-performance'}),d=await a.requestDevice({requiredFeatures:['timestamp-query','float32-filterable']});
 const U=GPUTextureUsage,B=GPUBufferUsage;
 const res={mode,gpu:[a.info.vendor,a.info.architecture],base:await hash(new TextEncoder().encode(source)),
    changed:await hash(new TextEncoder().encode(candidate)),errors:[],cases:[]};
 d.addEventListener('uncapturederror',e=>res.errors.push(e.error.message));d.pushErrorScope('validation');
 const check=async()=>{const e=await d.popErrorScope();if(e)throw Error(e.message);d.pushErrorScope('validation')};
 const buf=(size,usage)=>d.createBuffer({size,usage});
 const bg=(layout,rs)=>d.createBindGroup({layout,entries:Object.entries(rs).map(([k,resource])=>({binding:Number(k),resource}))});
 const layout=entries=>d.createBindGroupLayout({entries:entries.map(e=>({...e,visibility:GPUShaderStage.COMPUTE}))});
 const empty=layout([]),blank=bg(empty,{}),hist=layout([{binding:0,texture:{}},{binding:1,sampler:{}},{binding:2,buffer:{}}]);
 const g0=layout([{binding:0,texture:{viewDimension:'2d-array'}},{binding:1,sampler:{}},{binding:2,texture:{}},{binding:3,buffer:{}},{binding:510,buffer:{type:'read-only-storage'}}]);
 const pipes=[],outputs=[];
 for(const [arm,code]of [source,candidate].entries()){
    const viewDimension=arm?'2d-array':'2d';
    const g2=layout([{binding:0,storageTexture:{format:'rgba16float',viewDimension}},
                     {binding:1,storageTexture:{format:'r32float',access:'read-write',viewDimension}}]);
    outputs.push(g2);
    const pl=d.createPipelineLayout({bindGroupLayouts:[g0,empty,g2,hist]});
    const module=d.createShaderModule({code});
    pipes.push(await d.createComputePipelineAsync({layout:pl,compute:{module,entryPoint:'main'}}));
    await check();
 }
 const q=d.createQuerySet({type:'timestamp',count:8}),r=buf(256,B.QUERY_RESOLVE|B.COPY_SRC),b=buf(64,B.COPY_DST|B.MAP_READ);
 if(reverse)shots.reverse();
 for(const shot of shots){
   const tag=shot.arm+'-'+shot.target,payload=new Uint8Array(await (await fetch('/snap-'+tag+'.bin')).arrayBuffer());
   ok(await hash(payload)===shot.sha,'sha');
   const tex={},data={},cleanup=[],dest=[];
   function upload(bytes,usage=B.UNIFORM){let x=buf(bytes.byteLength,B.COPY_DST|usage);d.queue.writeBuffer(x,0,bytes);cleanup.push(x);return {buffer:x}}
   let cursor=0;
   for(const {name,size,level,w,h,pitch,format,layers,levels} of shot.layouts){
     const bytes=payload.slice(cursor,cursor+size);cursor+=size;
     if(!format){data[name]=bytes;continue}
     if(!level){tex[name]=d.createTexture({format,size:[w,h,layers],mipLevelCount:levels,usage:U.TEXTURE_BINDING|U.COPY_DST|(name==='normal'?U.STORAGE_BINDING:0)});cleanup.push(tex[name])}
     d.queue.writeTexture({texture:tex[name],mipLevel:level},bytes,{bytesPerRow:pitch,rowsPerImage:h},[w,h,layers]);
   }
   ok(cursor===payload.length,'byte count');
   ok(data.rotation.length===320,'rotation buffer');
   const rotations=upload(data.rotation),projection=upload(data.projection);
   const ops=shot.ops.slice(4);
   const [[w,h],[ew,eh]]=ops[0].output;
   ok(w===404&&h===163&&ew===w&&eh===h,'dimensions');
   const inputs=[],single=[],params=[];
   for(const [i,o]of ops.entries()){
      const bytes=data['params'+(4+i)],ints=new Int32Array(bytes.buffer);
      ok(o.name==='SsilShaderRD'&&o.args.join()==='51,21,1'&&ints[2]===i&&ints[3]===1,'SSIL dispatch');
      ok(ints[28]===(i&1)&&ints[29]===(i>>1),'offsets');
      const mask=ints.slice();for(const j of [2,28,29,30,31])mask[j]=0;
      params.push([...mask]);
      ok(params[i].join()===params[0].join(),'common parameters');
      ok(o.output.every(v=>v[3].baseArrayLayer===i)&&JSON.stringify(o,(k,v)=>k==='baseArrayLayer'?0:v)===JSON.stringify(ops[0]),'matching sampler and target');
      inputs.push(bg(g0,{0:tex.depth.createView(),1:d.createSampler(o.sampler),2:tex.normal.createView(),3:rotations,510:upload(bytes,B.STORAGE)}));
   }
   const history=bg(hist,{0:tex.history.createView(),1:d.createSampler(ops[0].histSampler),2:projection});
   for(const format of ['rgba16float','r32float']){
      const row=w*(format==='rgba16float'?8:4),pitch=Math.ceil(row/256)*256;
      const texture=d.createTexture({format,size:[w,h,4],usage:U.COPY_SRC|U.STORAGE_BINDING|U.COPY_DST});
      const buffer=buf(4*pitch*h,B.COPY_DST|B.MAP_READ);
      cleanup.push(texture,buffer);dest.push({row,pitch,texture,buffer,format});
   }
   for(let i=0;i<4;i++)single.push(bg(outputs[0],dest.map(x=>x.texture.createView({dimension:'2d',baseArrayLayer:i,arrayLayerCount:1}))));
   const layered=bg(outputs[1],dest.map(x=>x.texture.createView({dimension:'2d-array'})));
   function emit(enc,arm,timestampWrites,count=4){
     const p=enc.beginComputePass({timestampWrites});
     p.setPipeline(pipes[arm]);p.setBindGroup(1,blank);p.setBindGroup(3,history);
     for(let i=0;i<(arm?1:4);i++){
        p.setBindGroup(0,inputs[i]);p.setBindGroup(2,arm?layered:single[i]);p.dispatchWorkgroups(51,21,arm?count:1);
     }
     p.end();
   }
   async function render(arm,count=4){
      for(const {texture,row} of dest)d.queue.writeTexture({texture},new Uint8Array(4*row*h).fill(arm?62:111),{bytesPerRow:row,rowsPerImage:h},[w,h,4]);
      const enc=d.createCommandEncoder();emit(enc,arm,undefined,count);
      for(const {texture,buffer,pitch}of dest)enc.copyTextureToBuffer({texture},{buffer,bytesPerRow:pitch,rowsPerImage:h},[w,h,4]);
      d.queue.submit([enc.finish()]);await check();
      const results=[];
      for(const {buffer,pitch,row}of dest){
         await buffer.mapAsync(GPUMapMode.READ);const bytes=new Uint8Array(buffer.getMappedRange());
         for(let layer=0;layer<4;layer++){
            const raw=new Uint8Array(row*h);
            for(let y=0;y<h;y++){const pos=(layer*h+y)*pitch;raw.set(bytes.subarray(pos,pos+row),y*row);}
            results.push(raw);
         }
         buffer.unmap();
      }
      return results;
   }
   const orig=await render(0),missing=await render(1,3),changed=await render(1);
   const matches=[];
   for(let i=0;i<8;i++){
      let diff=0,negative=0;
      for(let j=0;j<orig[i].length;j++){
         if(orig[i][j]!==changed[i][j])diff++;
         if(orig[i][j]!==missing[i][j])negative++;
      }
      matches.push({bytes:orig[i].length,base:await hash(orig[i]),layered:await hash(changed[i]),diff,negative});
      ok(!diff&&!!negative===(i%4===3),'incorrect result '+tag+' '+i+' '+diff+' '+negative);
   }
   const iterations=64,observations=[];
   if(!quick)for(let trial=-5;trial<24;trial++){
      const order=(!!(trial&1)!==reverse)?[1,0,0,1]:[0,1,1,0],enc=d.createCommandEncoder();
      for(let j=0;j<4;j++)for(let i=0;i<iterations;i++)
         emit(enc,control?0:order[j],i===0?{querySet:q,beginningOfPassWriteIndex:2*j}:i===iterations-1?{querySet:q,endOfPassWriteIndex:2*j+1}:undefined);
      enc.resolveQuerySet(q,0,8,r,0);enc.copyBufferToBuffer(r,0,b,0,64);d.queue.submit([enc.finish()]);await b.mapAsync(GPUMapMode.READ);
      const t=new BigUint64Array(b.getMappedRange()),elapsed=order.map((_,i)=>Number(t[2*i+1]-t[2*i]));b.unmap();
      ok(elapsed.every(v=>v>0),'GPU interval');
      if(trial>=0)observations.push({order,elapsed});
   }
   res.cases.push({tag,sha:shot.sha,iterations,observations,matches});console.log('Exact',tag);
   cleanup.forEach(t=>t.destroy());
 }
 await check();await d.popErrorScope();return res;
}
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser=await chromium.launch({channel:'chrome',headless:true});
try{
 const page=await browser.newPage();page.on('console',m=>console.log(m.text()));await page.goto('http://127.0.0.1:'+server.address().port);
 const result=await page.evaluate(run,{mode,source,candidate,shots:rec.flatMap(r=>r.shots.map(s=>({...s,arm:r.arm})))});
 assert.equal(result.errors.length,0);
 fs.writeFileSync('layers-'+mode+'.json',JSON.stringify(result)+'\n');
 fs.writeFileSync('layered.wgsl',candidate);
}finally{await browser.close();server.close();}
