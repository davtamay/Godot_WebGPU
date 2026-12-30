// Private host bridge for one immutable field on one Godot WebGPU device.
// resolve() is the engine's WebGPU.getJsObject, kept inside this closure.
// Only the diagnostics host supplies observe(). Rendering never waits on a map.
function godotAnchoredIndirect(device, resolve, code, observe) {
    if (!device || !device.queue || typeof resolve!=='function' || !code ||
        !(device.limits.maxStorageBuffersPerShaderStage>=3))return null;
    const U=GPUBufferUsage;
    const buffers=[], batches=[], destinations=new Set();
    const stats={phase:'compile',groups:0,instances:0,frames:0,views:0,dispatches:0,skips:0,fault:''};
    let pipeline, planes, status='compile';
    function fail(e){
        if(status==='closed')return;
        status=stats.phase='failed';
        stats.fault=String(e?.message||e).slice(0,260);
    }
    function mapped(bytes,usage){
        const b=device.createBuffer({size:bytes.byteLength,usage,mappedAtCreation:true});
        buffers.push(b);
        new Uint8Array(b.getMappedRange()).set(new Uint8Array(bytes.buffer));
        b.unmap();
        return b;
    }
    device.lost.then(e=>fail(e));
    try{
        const module=device.createShaderModule({label:'Anchored instance selection',code});
        device.createComputePipelineAsync({label:'Anchored instance selection',layout:'auto',
            compute:{module,entryPoint:'compact'}}).then(p=>{
            if(status!=='compile')return;
            pipeline=p;
            planes=mapped(new Float32Array(52),U.COPY_DST|U.UNIFORM);
            status=stats.phase='register';
        }).catch(fail);
    }catch(e){fail(e);}
    function add(src,out,cmd,n,a,b,x,y,z,w,h,d,cx,cy,cz,ex,ey,ez){
        if(status!=='register'||batches.length>=1024 || ![src,out,cmd,n,a,b].every(Number.isSafeInteger)||
            ![x,y,z,w,h,d].every(k=>Number.isFinite(k)&&Math.abs(k)<1e6)||
            w<0||h<0||d<0||n<2||n>2048||a<3||b<0||a%3||b%3||
            a>0xffffffff||b>0xffffffff||!src||!out||!cmd)return false;
        try{
            const input=resolve(src), output=resolve(out), indirect=resolve(cmd);
            if(!input||!output||!indirect||input===output||destinations.has(output)||destinations.has(indirect)||
                input.size!==n*48||output.size!==n*48||indirect.size!==(b?40:20)||
                !(input.usage&U.STORAGE)||!(output.usage&U.STORAGE)||!(indirect.usage&U.STORAGE)||
                !(indirect.usage&U.INDIRECT))return false;
            const meta=new Float32Array(12);
            meta.set([x,y,z,1,w,h,d,0]);
            new Uint32Array(meta.buffer).set([n,b?2:1,a,b],8);
            const info=mapped(meta,U.UNIFORM);
            device.pushErrorScope('validation');
            let group;
            try{
                group=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
                    entries:[planes,info,input,output,indirect].map((buffer,binding)=>({binding,resource:{buffer}}))});
            }finally{
                device.popErrorScope().then(e=>{if(e)fail(e);},fail);
            }
            const bounded=[cx,cy,cz,ex,ey,ez].every(k=>Number.isFinite(k)&&Math.abs(k)<1e6)&&ex>=0&&ey>=0&&ez>=0;
            batches.push({group,input,output,indirect,meta,bounded,cx,cy,cz,ex,ey,ez,last:0});
            destinations.add(output);destinations.add(indirect);
            stats.groups++;stats.instances+=n;
            return true;
        }catch(e){fail(e);return false;}
    }
    // A previously complete or empty group can keep its exact GPU output
    // while the whole conservative envelope remains in the same class.
    // Intersecting groups always dispatch. Stereo is not cached.
    function classify(b,p,absolute){
        if(!b.bounded||p[48]!==1)return 0;
        const pad=0.4+0.00004*(Math.abs(b.cx)+Math.abs(b.cy)+Math.abs(b.cz)+b.ex+b.ey+b.ez);
        let state=1;
        for(let i=0;i<24;i+=4){
            const d=b.cx*p[i]+b.cy*p[i+1]+b.cz*p[i+2]-p[i+3];
            const r=b.ex*absolute[i]+b.ey*absolute[i+1]+b.ez*absolute[i+2]+pad;
            if(d>r)return -1;
            if(d>=-r)state=0;
        }
        return state;
    }
    function run(data) {
        if(status!=='register'&&status!=='active'||!batches.length)return false;
        try{
            const raw=JSON.parse(data);
            if(!Array.isArray(raw)||![24,48].includes(raw.length)||!raw.every(Number.isFinite))return false;
            for(let i=0;i<raw.length;i+=4){
                if(Math.abs(Math.hypot(raw[i],raw[i+1],raw[i+2])-1)>0.0002||Math.abs(raw[i+3])>=1e6)return false;
            }
            const packed=new Float32Array(52);
            packed.set(raw); packed[48]=raw.length/24; packed[49]=0.15;
            const first=status==='register';
            if(first)device.pushErrorScope('validation');
            try{
                device.queue.writeBuffer(planes,0,packed);
                const encoder=device.createCommandEncoder({label:'Anchored field'});
                const pass=encoder.beginComputePass();
                pass.setPipeline(pipeline);
                const absolute=packed.map(Math.abs);
                for(const b of batches){
                    const state=classify(b,packed,absolute);
                    if(state&&state===b.last){stats.skips++;continue;}
                    b.last=state;
                    stats.dispatches++;
                    pass.setBindGroup(0,b.group);
                    pass.dispatchWorkgroups(1);
                }
                pass.end();
                if(observe)observe(encoder,batches,packed,stats.frames);
                device.queue.submit([encoder.finish()]);
                stats.views=packed[48];stats.frames++;
            }finally{
                if(first){
                    status=stats.phase='validating';
                    device.popErrorScope().then(e=>{
                        if(e)fail(e);
                        else if(status==='validating')status=stats.phase='active';
                    },fail);
                }
            }
            return !first;
        }catch(e){fail(e);return false;}
    }
    function close(){
        status=stats.phase='closed';
        for(const b of buffers)b.destroy();
        batches.length=buffers.length=0;
        destinations.clear();
    }
    return {stats,ready:()=>status==='register',failed:()=>status==='failed'||status==='closed',add,run,close};
}
