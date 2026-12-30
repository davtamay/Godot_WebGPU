// Reusable WebGPU path for static, independent, non-shadowing indexed MultiMeshes.
// Only the caller can attest that no shader reads an instance ordinal.
// Allocate one instance of this helper per in-flight view set, or submit one
// command buffer before calling encode again. No asynchronous visibility readback.
const finite = x => Number.isFinite(x) && Math.abs(x) < 1e7;
const natural = x => Number.isSafeInteger(x) && x >= 0 && x <= 0xffffffff;
function check(ok, message) { if (!ok) throw new RangeError(message); }

function prepare(groups) {
    check(Array.isArray(groups) && groups.length && groups.length <= 65535, 'Batch count');
    const batches = new ArrayBuffer(groups.length*48);
    const f = new Float32Array(batches), u = new Uint32Array(batches);
    const boxes = [], rows = [], commands = [], offsets = [];
    let maxAbs = 0;
    for (let i = 0; i < groups.length; i++) {
        const g = groups[i];
        check(g.staticIndependent === true && g.shadow === 0 && g.identity === true &&
            !g.lod && !g.dynamic && !g.colors && !g.custom && !g.overrides && !g.range &&
            g.rows.length > 0 && g.rows.length <= 2048 && g.transforms.length === 12*g.rows.length &&
            g.transforms.every(finite), 'Only reviewed, immutable, unshadowed Transform3D batches');
        const first = rows.length/12, draw = commands.length/5;
        const low=[Infinity,Infinity,Infinity], high=[-Infinity,-Infinity,-Infinity];
        for (const b of g.rows) {
            check(b.length===6 && b.every(finite) && b[3]>=0 && b[4]>=0 && b[5]>=0, 'AABB');
            for (let k = 0; k < 3; k++) {
                low[k] = Math.min(low[k],b[k]-b[k+3]);
                high[k] = Math.max(high[k],b[k]+b[k+3]);
                maxAbs = Math.max(maxAbs, Math.abs(low[k]), Math.abs(high[k]));
            }
            boxes.push(b[0],b[1],b[2],0,b[3],b[4],b[5],0);
        }
        for (const x of g.transforms) rows.push(x);
        check(Array.isArray(g.commands) && g.commands.length && g.commands.length<=1024,'Surface count');
        for (const [count,firstIndex=0,baseVertex=0] of g.commands) {
            check(natural(count) && count>0 && natural(firstIndex) && Number.isInteger(baseVertex) &&
                baseVertex>=-2147483648 && baseVertex<=2147483647,'Indexed command');
            commands.push(count,g.rows.length,firstIndex,baseVertex,0);
        }
        for (let k = 0; k < 3; k++) {
            f[12*i+k]=(low[k]+high[k])*.5;
            f[12*i+4+k]=(high[k]-low[k])*.5 + Math.max(.001, maxAbs * 2e-6);
        }
        u.set([first,g.rows.length,draw,g.commands.length],12*i+8);
        offsets.push({rowByteOffset:first*48,commandByteOffset:draw*20,surfaces:g.commands.length});
    }
    return {batches:u,boxes:Float32Array.from(boxes),rows:Float32Array.from(rows),
        commands:Uint32Array.from(commands),offsets,padding:Math.max(.02,maxAbs*4e-6)};
}

function camera(eyes,padding) {
    const out = new Float32Array(52);
    // An untrusted or partial view set submits every instance. In XR, callers
    // must supply both eyes with conservative late-pose padding or pass null.
    if (!Array.isArray(eyes) || (eyes.length!==1 && eyes.length!==2) ||
            !Number.isFinite(padding) || padding<0) return out;
    let k=0;
    for (const eye of eyes) {
        if (!Array.isArray(eye) || eye.length!==6) return out;
        for (const plane of eye) {
            if (plane?.length!==4 || !Array.from(plane).every(finite) ||
                Math.abs(Math.hypot(plane[0],plane[1],plane[2])-1)>.0001) return out;
            out.set(plane,k);k+=4;
        }
    }
    out[48]=eyes.length;
    out[49]=padding;
    return out;
}

async function create(device, source, groups) {
    const data=prepare(groups);
    const U=GPUBufferUsage;
    const owned=[];
    const destroy=()=>{ for (const b of owned.splice(0)) b.destroy(); };
    function make(label,bytes,usage) {
        check(bytes.byteLength<=device.limits.maxBufferSize &&
            (!(usage & U.STORAGE) || bytes.byteLength<=device.limits.maxStorageBufferBindingSize), 'GPU limit');
        const b=device.createBuffer({label,usage,size:bytes.byteLength,mappedAtCreation:true});
        owned.push(b);
        new Uint8Array(b.getMappedRange()).set(new Uint8Array(bytes.buffer,bytes.byteOffset,bytes.byteLength));
        b.unmap();
        return b;
    }
    try {
        check(device.limits.maxStorageBuffersPerShaderStage>=5 &&
            groups.length<=device.limits.maxComputeWorkgroupsPerDimension,'Device does not support compact pass');
        const pipeline=await device.createComputePipelineAsync({layout:'auto',compute:{
            module:device.createShaderModule({code:source}),entryPoint:'compact'}});
        const params=make('cluster views',new Float32Array(52),U.COPY_DST|U.UNIFORM);
        const batches=make('cluster hierarchy',data.batches,U.STORAGE);
        const bounds=make('cluster world bounds',data.boxes,U.STORAGE);
        const input=make('resident instances',data.rows,U.STORAGE);
        const output=make('visible instances',data.rows,U.STORAGE|U.VERTEX|U.COPY_SRC);
        const commands=make('indexed commands',data.commands,U.STORAGE|U.INDIRECT|U.COPY_SRC);
        const bind=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
            entries:[params,batches,bounds,input,output,commands].map((buffer,binding)=>({binding,resource:{buffer}}))});
        return {output,commands,offsets:data.offsets,destroy,
            encode(encoder,eyes,extra=0) {
                check(owned.length,'Released');
                device.queue.writeBuffer(params,0,camera(eyes,extra>=0?data.padding+extra:-1));
                const pass=encoder.beginComputePass({label:'Cluster visibility'});
                pass.setPipeline(pipeline);pass.setBindGroup(0,bind);
                pass.dispatchWorkgroups(groups.length);
                pass.end();
            },
            drawIndexed(pass,i,surface) {
                const o=data.offsets[i];
                check(owned.length && o && natural(surface) && surface<o.surfaces,'Batch surface');
                pass.drawIndexedIndirect(commands,o.commandByteOffset+surface*20);
            }};
    } catch (err) { destroy(); throw err; }
}

export { prepare, camera, create };
