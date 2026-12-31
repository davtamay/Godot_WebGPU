 function stage(buffer){
  if(cells.length||stats.off)return null;
  const meta=/* compiled metadata */;
  const src=buffer instanceof ArrayBuffer?new Uint32Array(buffer):
   ArrayBuffer.isView(buffer)&&buffer.byteOffset%4===0?new Uint32Array(buffer.buffer,buffer.byteOffset,buffer.byteLength/4):null;
  function verify(data,h){
   let v=2166136261;
   for(let i=0;i<data.length;i++)v=Math.imul(v^data[i],16777619);
   return (v>>>0)===h;
  }
  if(!src||src.length!==meta.words||!verify(src,meta.hash))return null;
  const copy=src.slice(),rows=new Float32Array(copy.buffer),key=new Int32Array(copy.buffer);
  const raw=atob(meta.changes),tmp=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++)tmp[i]=raw.charCodeAt(i);
  const fixes=new Uint32Array(tmp.buffer),values=new Float32Array(tmp.buffer);
  let id=0,correction=0;
  for(const [o,k,gx,gz,sequence] of meta.segments){
   const order=atob(sequence),b=new Float64Array(order.length*6);
   let n=0;
   if(key[o-6]!==10||key[o-5]!==k||key[o-4]!==gx||key[o-3]!==gz||key[o-2]!==32||key[o-1]!==12*order.length)return null;
   const box=meta.boxes[k];
   for(let i=0;i<order.length;i++){
    const from=order.charCodeAt(i);
    if(from===255)continue;
    if(from>=order.length)return null;
    if(from!==i)stats.swaps++;
    const start=o+12*i;
    for(let j=0;j<12;j++)copy[start+j]=src[o+from*12+j];
    const fix=fixes[correction]===id;
    for(let j=0;j<3;j++){
     const m=start+4*j;
     const a=rows[m],c=rows[m+1],e=rows[m+2],f=fix&&j<2?values[correction+1+j]:rows[m+3];
     b[6*n+j]=a*box[0]+c*box[1]+e*box[2]+f;
     b[6*n+j+3]=Math.abs(a)*box[3]+Math.abs(c)*box[4]+Math.abs(e)*box[5]+.03;
    }
    if(fix)correction+=3;
    n++;id++;
   }
   cells.push({n,boxes:b,count:n});
  }
  if(id!==meta.rows||correction!==fixes.length||!verify(copy,meta.post))return null;
  stats.rows=id;stats.groups=cells.length;
  return new Uint8Array(copy.buffer);
 }
