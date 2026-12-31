// Direct, transform-only MultiMeshes. No indirect arguments or GPU writes.
// Surface draw order stays fixed. Only geometrically disjoint opaque rows commute.
function godotNativePrefix(){
 const cells=[],planes=new Float64Array(24);
 const stats={groups:0,rows:0,frames:0,changes:0,tests:0,late:0,guards:0,fallbacks:0,swaps:0,off:false};
 function prepare(raw,x,y,z,w,h,d){
  if(stats.off||stats.frames||typeof raw!=='string'||raw.length%64||raw.length>64*512||raw.length<64*2||
     ![x,y,z,w,h,d].every(Number.isFinite)||Math.min(w,h,d)<0)return null;
  const s=atob(raw),n=s.length/48,buf=new Uint8Array(s.length);
  for(let i=0;i<s.length;i++)buf[i]=s.charCodeAt(i);
  const src=new Float32Array(buf.buffer);
  if(!src.every(Number.isFinite))return null;
  const b=new Float64Array(6*n),score=new Float64Array(n);
  const pending=new Int16Array(n),meet=new Uint8Array(n*n);
  for(let i=0;i<n;i++){
   const m=i*6;
   for(let j=0;j<3;j++){
    const k=i*12+j*4;
    const a=src[k],c=src[k+1],e=src[k+2],f=src[k+3];
    b[m+j]=a*x+c*y+e*z+f;
    b[m+j+3]=Math.abs(a)*w+Math.abs(c)*h+Math.abs(e)*d+.03;
    if(Math.abs(b[m+j])+b[m+j+3]>10000)return null;
   }
   // Only a sort hint. Correctness uses the actual live world planes.
   score[i]=b[m+2]-b[m+5]+.68*Math.abs(b[m])-.05*b[m+1];
   for(let j=0;j<i;j++){
    const k=j*6;
    if(Math.abs(b[m]-b[k])<=b[m+3]+b[k+3]&&Math.abs(b[m+1]-b[k+1])<=b[m+4]+b[k+4]&&
       Math.abs(b[m+2]-b[k+2])<=b[m+5]+b[k+5]){
     meet[i*n+j]=1;pending[j]++;
    }
   }
  }
  const boxes=new Float64Array(n*6),result=new Uint8Array(buf.length);
  // A reverse topological sort keeps every potentially overlapping pair ordered.
  for(let j=n-1;j>=0;j--){
   let best=-1;
   for(let i=0;i<n;i++)if(!pending[i]&&(best===-1||score[i]>=score[best]))best=i;
   if(best===-1)return null;
   if(best!==j)stats.swaps++;
   pending[best]=-1;
   for(let i=0;i<best;i++)pending[i]-=meet[best*n+i];
   for(let i=0;i<6;i++)boxes[j*6+i]=b[best*6+i];
   for(let i=0;i<48;i++)result[j*48+i]=buf[best*48+i];
  }
  cells.push({n,boxes,count:n});
  stats.rows+=n;stats.groups++;
  return result;
 }
 function outside(b,k){
  for(let j=0;j<24;j+=4){
   const x=planes[j],y=planes[j+1],z=planes[j+2];
   if(x*b[k]+y*b[k+1]+z*b[k+2]-planes[j+3]>
      Math.abs(x)*b[k+3]+Math.abs(y)*b[k+4]+Math.abs(z)*b[k+5]+.375)return true;
  }
  return false;
 }
 function run(data,n){
  if(stats.off||!cells.length||cells.length!==n)return '';
  let raw;try{raw=JSON.parse(data);}catch(e){return "";}
  if(!Array.isArray(raw)||raw.length!==24||!raw.every(Number.isFinite))return '';
  for(let j=0;j<24;j+=4)if(Math.abs(Math.hypot(raw[j],raw[j+1],raw[j+2])-1)>.0002||Math.abs(raw[j+3])>10000)return '';
  planes.set(raw);
  const diff=[];
  for(let j=0;j<n;j++){
   const g=cells[j];
   let count=g.n;
   while(count>1&&outside(g.boxes,6*(count-1)))count--;
   stats.tests+=g.n-count+1;
   if(count!==g.count){
    diff.push(j,count===g.n?-1:count);
    g.count=count;stats.changes++;
   }
  }
  stats.frames++;
  return JSON.stringify(diff);
 }
 function reset(){
  for(const g of cells)g.count=g.n;
  stats.fallbacks++;
 }
 return {prepare,run,stats,reset,guard(late){stats.guards++;if(late)stats.late++;}};
}
