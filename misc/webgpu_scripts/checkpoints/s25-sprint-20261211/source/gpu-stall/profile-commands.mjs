// Diagnostic API counts, tied to main-realm callbacks. No game/render behavior changes.
export function installCommandProfile() {
    if(!globalThis.GPUDevice||globalThis.__commandProfile)return;
    let active=false,current=null,rows=[],outside={},events=[],dropped=0;
    const add=(key,n=1)=>{if(!active)return;const c=current?current.counts:outside;c[key]=(c[key]||0)+n;};
    const hook=(type,method,key,measure)=>{
        const proto=globalThis[type]?.prototype,original=proto?.[method];if(!original)return;
        proto[method]=function(...args){
            const result=original.apply(this,args);add(key);
            if(active&&measure)measure(args,result);
            return result;
        };
    };
    for(const name of ['createBuffer','createTexture','createBindGroup','createRenderBundleEncoder','createCommandEncoder','createRenderPipeline','createRenderPipelineAsync','createComputePipeline','createComputePipelineAsync']){
        hook('GPUDevice',name,name,(args)=>{
            if(name.includes('Pipeline')&&events.length<512)events.push({at:performance.now(),kind:name,label:args[0]?.label||''});
            if(name==='createBuffer')add('buffer_bytes_created',args[0].size);
        });
    }
    for(const name of ['GPUBuffer','GPUTexture'])hook(name,'destroy',name+'_destroy');
    hook('GPUCanvasContext','getCurrentTexture','acquire');
    hook('GPUQueue','submit','submit',args=>add('command_buffers_submitted',args[0].length));
    hook('GPUQueue','writeBuffer','writeBuffer',args=>{
        const data=args[2],unit=data.BYTES_PER_ELEMENT||1;
        add('writeBuffer_bytes',args[4]===undefined?data.byteLength-(args[3]||0)*unit:args[4]*unit);
    });
    hook('GPUQueue','writeTexture','writeTexture');
    for(const name of ['beginRenderPass','beginComputePass','copyBufferToBuffer','copyBufferToTexture','copyTextureToBuffer','copyTextureToTexture','finish'])hook('GPUCommandEncoder',name,'encoder_'+name);
    for(const type of ['GPURenderPassEncoder','GPURenderBundleEncoder']){
        for(const name of ['draw','drawIndexed','drawIndirect','drawIndexedIndirect','setBindGroup','setPipeline','executeBundles'])hook(type,name,type+'_'+name);
    }
    hook('GPURenderBundleEncoder','finish','bundle_finish');
    for(const name of ['dispatchWorkgroups','dispatchWorkgroupsIndirect'])hook('GPUComputePassEncoder',name,name);
    const raf=globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame=function(callback){return raf.call(this,function(timestamp){
        if(!active)return callback.call(this,timestamp);
        const parent=current;
        const row={start:performance.now(),counts:{}};current=row;
        try{return callback.call(this,timestamp);}finally{
            row.end=performance.now();current=parent;
            if(Object.keys(row.counts).length){if(rows.length<12000)rows.push(row);else dropped++;}
        }
    });};
    globalThis.__commandProfile={start(){rows=[];outside={};events=[];dropped=0;active=true;},stop(){active=false;return {rows,outside,events,dropped,scope:'Main-realm WebGPU API counts; includes instrumentation overhead; draw counts exclude bundle replay contents'};}};
}
