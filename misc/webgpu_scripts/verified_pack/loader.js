// Opt-in exact RGB8 transport. Only WebGPU application code calls this.
function makeChain(opts) {
 const MiB=1048576,hash=h=>typeof h==='string'&&/^[a-f0-9]{64}$/.test(h);
 const pos=x=>Number.isSafeInteger(x)&&x>=0;
 let failed=false;
 const privateBlocks=new WeakSet();
 function privateBlock(a){if(a instanceof Uint8Array&&!a.byteOffset&&a.length===a.buffer.byteLength)privateBlocks.add(a)}
 function drop(a,report,kind){
  if(!a?.buffer?.byteLength)return;
  const n=a.buffer.byteLength;
  try{a.buffer.transferToFixedLength(0);report[kind]=(report[kind]||0)+n}catch(_){}
 }
 function validate(m) {
  const c=m?.chain;
  if(!c||c.v!==1||!hash(c.sha)||!hash(m.sha)||c.source!==m.sha||
     !pos(c.size)||!pos(c.expanded)||!pos(m.size)||!c.size||c.size>=m.size||m.size>256*MiB||
     c.expanded>150*MiB||!Array.isArray(c.parts)||!c.parts.length||c.parts.length>64)return false;
  let sum=0,count=0;
  const spans=[];
  for(const x of c.parts){
   if(!pos(x?.n)||!x.n||x.n>6*MiB||!hash(x.h))return false;
   sum+=x.n;
   if(x.w!==undefined){
    if(!pos(x.at)||!pos(x.w)||x.w<128||x.w>2048||(x.w&(x.w-1))||++count>4||x.ranges!==undefined)return false;
    spans.push([x.at,4*x.w*x.w-1]);
   }else{
    if(!Array.isArray(x.ranges)||!x.ranges.length||x.ranges.length>5)return false;
    let used=0;
    for(const r of x.ranges){
     if(!Array.isArray(r)||r.length!==2||!pos(r[0])||!pos(r[1])||!r[1])return false;
     spans.push(r);used+=r[1]
    }
    if(used!==x.n)return false
   }
  }
  let cursor=0;
  for(const [at,n] of spans.sort((a,b)=>a[0]-b[0])){
   if(cursor!==at)return false;
   cursor+=n
  }
  return count>0&&cursor===c.expanded&&sum===c.size
 }
 function select(m) {
  return !failed&&opts.enabled()&&validate(m)?m.chain:m
 }
 async function demand(plan,prior,signal,get,digest,step,report){
  const ctl=new AbortController(),jobs=new Map();
  const trim=!!opts.trim?.();
  let worker,url,done=false,data;
  function releaseBlock(a){if(trim&&a&&privateBlocks.delete(a))drop(a,report,'scatterReleased')}
  const check=()=>{if(done||signal.aborted||ctl.signal.aborted)throw Error('Cancelled')};
  function stop(reason){
   if(done)return;
   done=true;if(worker)worker.terminate();
   if(url)URL.revokeObjectURL(url);
   for(const j of jobs.values()){clearTimeout(j.timer);j.reject(Error(reason))}
   jobs.clear();if(trim)for(const a of prior)releaseBlock(a?.data);prior.length=0;
   if(reason)ctl.abort();
  }
  const abort=()=>stop('Reversal');
  signal.addEventListener('abort',abort,{once:true});
  try{
   check();
   data=new Uint8Array(plan.expanded);
   const unpack=(idx,bytes,width)=>new Promise((resolve,reject)=>{
    if(!worker){
     url=URL.createObjectURL(new Blob([opts.source],{type:'text/javascript'}));
     worker=new Worker(url);
     worker.onmessage=e=>{
      const job=jobs.get(e.data.index);
      if(!job||done)return;
      jobs.delete(e.data.index);clearTimeout(job.timer);
      const buf=e.data.rgb;
      if(!(buf instanceof Uint8Array)||buf.length!==job.length)job.reject(Error('Decoder rejected'));
      else job.resolve(buf);
     };
     worker.onerror=e=>{e.preventDefault();stop('Decoder unavailable')};
    }
    const timer=setTimeout(()=>stop('Decoder deadline'),3500);
    jobs.set(idx,{resolve,reject,timer,length:4*width*width-1});
    if(trim&&!privateBlocks.delete(bytes))bytes=bytes.slice();
    worker.postMessage({index:idx,bytes,width},[bytes.buffer]);
   });
   let used=0;
   async function lane(queue){
    for(;;){
     check();const i=queue.shift(),p=plan.parts[i];if(!p)return;
     const block=prior[i];prior[i]=null;
     const reuse=block?.h===p.h&&block.data.length===p.n;
     const blob=reuse?block.data:await get(p,ctl,false);
     try{
     check();
     if(blob.length!==p.n)throw Error('Segment size');
     if(reuse)report.reused+=p.n;
     used+=p.n;step(used,plan.size);
     if(p.w){
      const t=performance.now();
      const rgb=await unpack(i,blob,p.w);try{check();
      data.set(rgb,p.at);report.decoded.push([i,t,performance.now(),rgb.length])}finally{if(trim)drop(rgb,report,"rgbReleased")}
     }else{
      let at=0;
      for(const [offset,size]of p.ranges){data.set(blob.subarray(at,at+size),offset);at+=size}
     }
     }finally{releaseBlock(blob)}
    }
   }
   // Separate finite queues for verified image sources and scatter ranges. No worker in speculation.
   const images=[],ranges=[];
   plan.parts.forEach((p,i)=>(p.w?images:ranges).push(i));
   await Promise.all([lane(images),trim?null:lane(images),lane(ranges),lane(ranges)]);
   check();if(trim&&worker){worker.terminate();worker=null}
   report.assembled=performance.now();
   if(used!==plan.size||await digest(data)!==plan.sha)throw Error('Reconstruction did not match export');
   check();report.end=performance.now();stop(null);
   return data
  }catch(e){
   stop('Chain failed');if(trim)drop(data,report,'discarded');
   if(!signal.aborted)failed=true;
   throw e
  }finally{signal.removeEventListener('abort',abort)}
 }
 return {select,validate,demand,privateBlock};
}