// Run on localhost from probe.html. All textures and buffers are owned by this probe.
export async function probe(gpu) {
    if (!gpu) return {status:'unavailable', reason:'WebGPU missing'};
    const adapter = await gpu.requestAdapter();
    if (!adapter) return {status:'unavailable', reason:'No adapter'};
    const features = ['shader-f16', 'timestamp-query'].filter(f => adapter.features.has(f));
    const device = await adapter.requestDevice({requiredFeatures:features});
    const result = {status:'complete', features, immediateBytes:device.limits.maxImmediateSize ?? null,
        unalignedCompressionAdvertised:adapter.features.has('texture-compression-unaligned')};
    const work = async (name, fn) => {
        device.pushErrorScope('validation');
        try { result[name] = await fn(); }
        catch (err) { result[name] = {error:String(err)}; }
        const error = await device.popErrorScope();
        if (error) result[name] = {error:error.message};
        if (result[name]?.error) result.status = 'failed';
    };
    try {
        if (gpu.wgslLanguageFeatures?.has('immediate_address_space') && result.immediateBytes >= 16) {
            await work('immediates', () => immediateTest(device));
        } else result.immediates = 'unsupported';
        if (features.includes('shader-f16')) {
            await work('precision', () => comparePrecision(device));
        } else result.precision = 'unsupported';
    } finally { device.destroy(); }
    return result;
}
async function immediateTest(device) {
    const format = 'rgba8unorm';
    const shader = device.createShaderModule({code:`
        requires immediate_address_space;
        var<immediate> value: vec4f;
        @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
            let p = array(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));
            return vec4f(p[i],0,1);
        }
        @fragment fn fs() -> @location(0) vec4f { return value; }`});
    const pipeline = await device.createRenderPipelineAsync({
        layout:device.createPipelineLayout({bindGroupLayouts:[],immediateSize:16}),
        vertex:{module:shader},fragment:{module:shader,targets:[{format}]}});
    const tex = device.createTexture({size:[1,1],format,usage:GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC});
    const dst = device.createBuffer({size:16,usage:GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
    try {
        const rgb = new Float32Array([1,0,0,1]);
        const b = device.createRenderBundleEncoder({colorFormats:[format]});
        b.setPipeline(pipeline);
        b.setImmediates(0, rgb);
        b.draw(3);
        const bundle = b.finish();
        rgb.set([0,1,0,1]);
        const enc = device.createCommandEncoder();
        for (let i=0;i<4;i++) {
            const p = enc.beginRenderPass({colorAttachments:[{view:tex.createView(),loadOp:'clear',storeOp:'store',clearValue:[0,0,1,1]}]});
            if (i === 0 || i === 3) p.executeBundles([bundle]);
            else {
                p.setPipeline(pipeline);
                p.setImmediates(0,rgb);
                if (i === 2) {
                    p.executeBundles([bundle]);
                    p.setPipeline(pipeline);
                    p.setImmediates(0, new Float32Array([0,0,1,1]));
                }
                p.draw(3);
            }
            p.end();
            enc.copyTextureToBuffer({texture:tex},{buffer:dst,offset:i*4},[1,1]);
        }
        device.queue.submit([enc.finish()]);
        await dst.mapAsync(GPUMapMode.READ);
        const values = Array.from(new Uint8Array(dst.getMappedRange()));
        const expected = [255,0,0,255,0,255,0,255,0,0,255,255,255,0,0,255];
        if (values.some((x,i)=>x!==expected[i])) throw Error('Bundle replay or reset mismatch: '+values);
        return {values, directAndReplay:'pass'};
    } finally { dst.destroy();tex.destroy(); }
}
async function comparePrecision(device) {
    // A synthetic ramp and subpixel-width gauge. Position and indexing stay in f32.
    const runs = [];
    for (const type of ['f32','f16']) {
        const module = device.createShaderModule({code:`
            ${type === 'f16' ? 'enable f16;' : ''}
            @group(0) @binding(0) var<storage,read_write> pixels: array<f32>;
            @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u) {
                let x = f32(id.x) / 4095.0;
                let light = ${type}(x) * ${type}(8.0);
                pixels[id.x] = f32(light / (${type}(1.0) + light));
                pixels[4096u+id.x] = select(0.0, 1.0, abs(${type}(x)-${type}(0.6)) < ${type}(0.0003));
            }`});
        const pipe = await device.createComputePipelineAsync({layout:'auto',compute:{module}});
        const size = 8192*4;
        const buf = device.createBuffer({size,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
        const out = device.createBuffer({size,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
        try {
            const group = device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:buf}}]});
            const enc = device.createCommandEncoder();
            const pass = enc.beginComputePass();
            pass.setPipeline(pipe);
            pass.setBindGroup(0,group);
            pass.dispatchWorkgroups(64);
            pass.end();
            enc.copyBufferToBuffer(buf,0,out,0,size);
            device.queue.submit([enc.finish()]);
            await out.mapAsync(GPUMapMode.READ);
            runs.push(new Float32Array(out.getMappedRange().slice(0)));
        } finally {out.destroy();buf.destroy();}
    }
    const diff = runs[0].map((x,i)=>Math.abs(x-runs[1][i]));
    if (!diff.every(Number.isFinite) || runs[0][4095] < 0.88) throw Error('Invalid reference or precision output');
    return {maxRampError:Math.max(...diff.slice(0,4096)), gaugePixelsChanged:diff.slice(4096).filter(x=>x!==0).length, samples:4096};
}
