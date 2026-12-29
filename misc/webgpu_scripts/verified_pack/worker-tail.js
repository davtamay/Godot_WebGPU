onmessage=async({data:{index,bytes,width}})=>{
 try{
  const rgb=await exactRGB(bytes,width);
  postMessage({index,rgb},[rgb.buffer])
 }catch(e){postMessage({index,error:true})}
}
