// Supports opaque 8-bit RGB only. Treat a different decoder result as a miss.
async function exactRGB(bytes,n){
 const im=await createImageBitmap(new Blob([bytes],{type:'image/jpeg'}),{premultiplyAlpha:'none',colorSpaceConversion:'none'});
 let rgba;
 try{
  if(im.width!==n||im.height!==n)throw Error('decoded dimensions');
  const f=new VideoFrame(im,{timestamp:0});
  try{
   rgba=new Uint8Array(n*n*4);
   const [layout]=await f.copyTo(rgba,{format:'RGBA'});
   if(layout.offset!==0||layout.stride!==n*4)throw Error('decoded stride');
  }finally{f.close()}
 }finally{im.close()}
 // Full mip chain of a square power-of-two RGB8 image fits in the RGBA buffer.
 for(let r=0,w=0;r<rgba.length;r+=4){rgba[w++]=rgba[r];rgba[w++]=rgba[r+1];rgba[w++]=rgba[r+2]}
 let src=0,dst=n*n*3;
 while(n>1){
  const line=n*3,from=dst;
  for(let y=0;y<n;y+=2){
   let off=src+line*y;
   for(let x=0;x<n;x+=2,off+=6){
    for(let t=off;t<off+3;t++)rgba[dst++]=(rgba[t]+rgba[t+3]+rgba[t+line]+rgba[t+line+3]+2)>>2
   }
  }
  n>>=1;src=from
 }
 return rgba.subarray(0,dst)
}