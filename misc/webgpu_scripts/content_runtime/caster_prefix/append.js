 function appendStatic(expected){
  if(stats.off||stats.frames||stats.staticGroups||expected!==@@size@@)return false;
  const raw=atob('@@boxes@@'),tmp=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++)tmp[i]=raw.charCodeAt(i);
  const bounds=new DataView(tmp.buffer),extra=[];
  let offset=0,total=0;
  for(const n of @@counts@@){
   const boxes=new Float64Array(6*n);
   for(let i=0;i<n;i++){
    for(let a=0;a<3;a++){
     const low=bounds.getInt16(offset+2*a,true)/128;
     const high=bounds.getInt16(offset+2*a+6,true)/128;
     if(high<low)return false;
     boxes[i*6+a]=(low+high)/2;
     boxes[i*6+3+a]=(high-low)/2;
    }
    offset+=12;
   }
   extra.push({boxes,n,count:n});total+=n;
  }
  if(offset!==raw.length||extra.length!==expected)return false;
  cells.push(...extra);stats.groups=cells.length;stats.rows+=total;stats.staticGroups=expected;
  return true;
 }
