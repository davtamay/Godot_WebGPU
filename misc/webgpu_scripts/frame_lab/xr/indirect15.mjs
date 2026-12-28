// Synthetic +Z, axis-aligned cameras. One fixed opaque group, one draw per eye.
// Host admission rejects a capacity below the worst-case visible count.
export const shader = `
struct Group { count:u32, capacity:u32, camera:f32, padding:u32 }
struct Args { vertices:u32, instances:atomic<u32>, first:u32, base:u32 }
@group(0) @binding(0) var<uniform> params:Group;
@group(0) @binding(1) var<storage, read> bounds:array<vec4f>;
@group(0) @binding(2) var<storage, read_write> slots:array<u32>;
@group(0) @binding(3) var<storage, read_write> args:array<Args,2>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u) {
 if (id.x >= params.count || params.count > params.capacity) {return;}
 let b = bounds[id.x];
 let z = b.z+b.w;
 if (z<0.05 || b.z-b.w>55.0 || abs(b.y)>z+b.w) {return;}
 for (var eye=0u;eye<2u;eye++) {
   let x=params.camera+select(-0.032,0.032,eye==1u);
   if (abs(b.x-x)<=z+b.w) {
     let offset=atomicAdd(&args[eye].instances,1u);
     slots[eye*params.capacity+offset]=id.x;
   }
 }
}`;
export function eligible(count,capacity,limits) {
  return Number.isSafeInteger(count)&&Number.isSafeInteger(capacity)&&count>=0&&capacity>=count&&
    capacity>0&&capacity<=0x7fffffff&&Math.max(32,capacity*16)<=limits.maxStorageBufferBindingSize&&
    Math.max(32+capacity*8,capacity*16)<=limits.maxBufferSize&&
    Math.ceil(count/64)<=limits.maxComputeWorkgroupsPerDimension&&limits.maxComputeInvocationsPerWorkgroup>=64&&
    limits.maxComputeWorkgroupSizeX>=64&&limits.maxStorageBuffersPerShaderStage>=3;
}
export function reference(boxes,camera=0) {
  const result=[[],[]];
  for(let i=0;i<boxes.length;i+=4){
    const x=boxes[i], y=boxes[i+1], z=boxes[i+2], r=boxes[i+3];
    if(z+r<.05 || z-r>55 || y-r>z+r || y+r< -z-r)continue;
    for(let j=0;j<2;j++){
      const center=camera+(j===0?-.032:.032);
      if(x-r<=center+z+r&&x+r>=center-z-r)result[j].push(i/4);
    }
  }
  return result;
}
export function cases() {
  const forest=new Float32Array(40000);
  for(let i=0;i<10000;i++)forest.set([i%99-49,0,1+i%47,.2],i*4);
  const moving=forest.slice();
  for(let i=0;i<moving.length;i+=8)moving[i]+=90;
  return [['empty',[],0],['all',[0,0,1,.01,0,0,3,.1],0],['none',[200,2,3,.1],0],
    ['switches',[-.07,0,.06,.001,.07,0,.06,.001],0],['forest',forest,0],['moving',moving,0],['cut',moving,210]];
}
export async function verify(device) {
  device.pushErrorScope('validation');
  let validation;
  let result;
  try {
    result=await runCases(device);
  } finally {
    validation=await device.popErrorScope();
  }
  if(validation)throw Error(validation.message);
  return result;
}
async function runCases(device) {
  const pipeline=await device.createComputePipelineAsync({layout:'auto',compute:{module:device.createShaderModule({code:shader}),entryPoint:'main'}});
  const result=[];
  for(const [name,data,camera] of cases()) {
    const boxes=new Float32Array(data),count=boxes.length/4,capacity=Math.max(count,1);
    if(!eligible(count,capacity,device.limits)) {result.push([name,'CPU fallback']);continue;}
    const U=GPUBufferUsage,resources=[];
    function alloc(size,usage){
      const buffer=device.createBuffer({size,usage});
      resources.push(buffer);return buffer;
    }
    try {
      const params=alloc(16,U.UNIFORM|U.COPY_DST),input=alloc(capacity*16,U.STORAGE|U.COPY_DST);
      const slots=alloc(capacity*8,U.STORAGE|U.COPY_SRC);
      const args=alloc(32,U.STORAGE|U.INDIRECT|U.COPY_SRC|U.COPY_DST);
      const output=alloc(32+capacity*8,U.MAP_READ|U.COPY_DST);
      const header=new Uint32Array([count,capacity,0,0]);
      new Float32Array(header.buffer)[2]=camera;
      device.queue.writeBuffer(params,0,header);
      if(count)device.queue.writeBuffer(input,0,boxes);
      device.queue.writeBuffer(args,0,new Uint32Array([3,0,0,0,3,0,0,0]));
      const group=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
        entries:[params,input,slots,args].map((buffer,binding)=>({binding,resource:{buffer}}))});
      const enc=device.createCommandEncoder();
      const pass=enc.beginComputePass();
      pass.setPipeline(pipeline);pass.setBindGroup(0,group);
      if(count)pass.dispatchWorkgroups(Math.ceil(count/64));
      pass.end();
      // Only the validation pass reads back. A renderer consumes args at byte offsets 0 and 16.
      enc.copyBufferToBuffer(args,0,output,0,32);
      enc.copyBufferToBuffer(slots,0,output,32,capacity*8);
      device.queue.submit([enc.finish()]);
      await output.mapAsync(GPUMapMode.READ);
      const words=new Uint32Array(output.getMappedRange());
      const expected=reference(boxes,camera);
      for(let eye=0;eye<2;eye++){
        const n=words[eye*4+1],start=8+eye*capacity;
        const ids=Array.from(words.slice(start,start+n)).sort((a,b)=>a-b);
        if(words[eye*4]!==3||words[eye*4+2]||words[eye*4+3]||n!==expected[eye].length||ids.some((v,i)=>v!==expected[eye][i]))throw Error(name+' eye '+eye+' mismatch');
      }
      output.unmap();
      result.push([name,'verified']);
    } finally {resources.forEach(b=>b.destroy());}
  }
  return result;
}
