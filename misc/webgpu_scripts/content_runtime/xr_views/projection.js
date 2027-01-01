// Opt-in, module-local WebGPU projection bridge. No process-wide prototype hooks.
function createCheckedProjection(observe) {
    'use strict';
    const checked = (ok, reason) => { if (!ok) throw new Error(reason); };
    const whole = (v) => Number.isInteger(v) && v > 0;
    const formats = new Set(['rgba8unorm', 'bgra8unorm', 'rgba8unorm-srgb', 'bgra8unorm-srgb']);
    const lost = new WeakSet();
    const watched = new WeakSet();
    const views = new WeakMap();
    const ids = new WeakMap();
    let nextId = 0;
    function identity(texture) {
        if (!ids.has(texture)) ids.set(texture, ++nextId);
        return ids.get(texture);
    }
    let active = null, owner = null, epoch = 0;
    function drop() {
        owner?.imports.clear();
        if (owner?.staging) owner.staging.destroy();
        owner = null;
        active = null;
    }
    function publish(data) {
        if (observe) {
            try { observe(data); } catch (_) { observe = null; }
        }
    }
    function read(image, format) {
        const t = image.colorTexture;
        checked(t && formats.has(format) && t.format === format && t.sampleCount === 1 &&
            t.dimension === '2d' && (t.usage & 16) && whole(t.width) && whole(t.height) &&
            whole(t.depthOrArrayLayers), 'color texture');
        const rect = image.viewport;
        checked(rect && whole(rect.width) && whole(rect.height) && Number.isInteger(rect.x) &&
            Number.isInteger(rect.y) && rect.x >= 0 && rect.y >= 0 &&
            rect.x + rect.width <= t.width && rect.y + rect.height <= t.height, 'viewport bounds');
        const d = typeof image.getViewDescriptor === 'function' ? image.getViewDescriptor() :
            { baseArrayLayer: image.imageIndex ?? (t.depthOrArrayLayers === 1 ? 0 : -1) };
        const z = d?.baseArrayLayer ?? 0;
        checked(d && (d.dimension ?? '2d') === '2d' && (d.arrayLayerCount ?? 1) === 1 &&
            (d.baseMipLevel ?? 0) === 0 && (d.mipLevelCount ?? 1) === 1 &&
            (d.aspect ?? 'all') === 'all' && (d.format ?? format) === format &&
            (!d.swizzle || d.swizzle === 'rgba') && (!d.usage || (d.usage & 16)) &&
            Number.isInteger(z) && z >= 0 && z < t.depthOrArrayLayers, 'slice descriptor');
        return { image, t, z, x:rect.x, y:rect.y, w:rect.width, h:rect.height,
            full: !rect.x && !rect.y && rect.width === t.width && rect.height === t.height };
    }
    function layout(images, format, size) {
        checked(images.length === 1 || images.length === 2, 'view count');
        const eyes = images.map(image => read(image, format));
        const [a,b] = eyes;
        if (b && a.t === b.t && a.z === b.z)
            checked(a.x+a.w <= b.x || b.x+b.w <= a.x || a.y+a.h <= b.y || b.y+b.h <= a.y, 'overlapping eyes');
        const width = size?.width ?? Math.max(...eyes.map(e=>e.w));
        const height = size?.height ?? Math.max(...eyes.map(e=>e.h));
        const shared = eyes.every(e=>e.t === a.t && e.t.depthOrArrayLayers === eyes.length &&
            e.full && e.w === width && e.h === height);
        const remap = shared && eyes.some((e,i)=>e.z!==i);
        const depth = a.image.depthStencilTexture, motion = a.image.motionVectorTexture;
        if (eyes.some(e=>e.image.depthStencilTexture || e.image.motionVectorTexture)) {
            // This renderer only consumes XR depth as a paired space-warp attachment.
            checked(shared && !remap && depth && motion && depth.format === 'depth32float' && motion.format === 'rgba16float' &&
                depth.sampleCount === 1 && motion.sampleCount === 1 && depth.width === motion.width &&
                depth.height === motion.height && whole(depth.width) && whole(depth.height) &&
                depth.depthOrArrayLayers === eyes.length && motion.depthOrArrayLayers === eyes.length &&
                eyes.every(e=>e.image.depthStencilTexture === depth && e.image.motionVectorTexture === motion),
                'unsupported depth or motion layout');
        }
        return { eyes, width, height, format, shared, remap };
    }

    // The scene has already been tonemapped by Godot. The fallback only maps
    // full, isolated eye images onto the compositor's requested subrectangles.
    function staging(device, plan) {
        const {width, height, format, eyes} = plan;
        const code = `
            @group(0) @binding(0) var image: texture_2d<f32>;
            @group(0) @binding(1) var linearSampler: sampler;
            struct V { @builtin(position) p: vec4f, @location(0) uv: vec2f }
            @vertex fn vs(@builtin(vertex_index) i: u32) -> V {
                let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
                return V(vec4f(uv * vec2f(2,-2) + vec2f(-1,1), 0, 1), uv);
            }
            @fragment fn fs(v: V) -> @location(0) vec4f {
                return textureSampleLevel(image, linearSampler, v.uv, 0);
            }`;
        const module = device.createShaderModule({code});
        const pipeline = device.createRenderPipeline({layout:'auto', vertex:{module,entryPoint:'vs'},
            fragment:{module,entryPoint:'fs',targets:[{format}]}});
        const sampler = device.createSampler({minFilter:'linear',magFilter:'linear'});
        const texture = device.createTexture({size:[width,height,eyes.length], format, usage:20});
        try {
            const bindings = eyes.map((_,i)=>device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
                entries:[{binding:0,resource:texture.createView({dimension:'2d',baseArrayLayer:i,arrayLayerCount:1})},
                    {binding:1,resource:sampler}]}));
            return { texture, pipeline, bindings, destroy:()=>texture.destroy() };
        } catch (err) {
            texture.destroy();
            throw err;
        }
    }
    function acquire(xr, layer, module) {
        const session=xr.session, device=module.preinitializedWebGPUDevice, imports=module.GodotWebGPUXR;
        if (!device || !imports || !xr.frame || !session || lost.has(device)) return null;
        if (active) return active.frame === xr.frame && active.layer === layer && active.session === session
            && active.device === device ? active.result : null;
        if (!owner || owner.session !== session || owner.device !== device || owner.binding !== xr.gpu_binding) {
            drop();
            owner={session,device,binding:xr.gpu_binding,imports,epoch:++epoch};
            if (!watched.has(device)) {
                watched.add(device);
                device.lost.then(()=>{
                    lost.add(device);
                    if (owner?.device===device) { drop(); publish({event:'device-lost'}); }
                });
            }
        }
        const f=active={frame:xr.frame, session, device, layer, imports, xr, result:null, writes:new Set(),
            passes:0, resolves:0, loadPixels:0, copyPasses:0, resolvePixels:0, samples:0, stageBytes:0};
        try {
            checked(session.renderState.layers?.includes(layer), 'inactive layer');
            const eyes=xr.pose.views;
            checked(eyes.length>0 && eyes.length<=2, 'view count');
            const images=Array.from(eyes,v=>xr.gpu_binding.getViewSubImage(layer,v));
            const plan=f.plan=layout(images,xr.gpu_color_format,owner.size);
            const {width,height,format,shared}=plan;
            // WebXRInterfaceJS caches the first render-target size for the session.
            // A runtime resize must map that extent to the new rectangle until restart.
            owner.size ??= {width,height};
            const key=[width,height,format,eyes.length,shared].join('/');
            if (key!==owner.key || owner.layer!==layer) {
                owner.staging?.destroy();
                owner.staging=null;
                owner.key=key; owner.layer=layer;
                imports.clear();
                xr.layer_generation++;
            }
            if (shared) {
                // Never carry a compositor texture import into a later XR callback.
                xr.layer_generation++;
                f.result=images[0];
            } else {
                if (!owner.staging) owner.staging=staging(device,plan);
                f.stageBytes=width*height*eyes.length*4;
                f.result={colorTexture:owner.staging.texture, viewport:{x:0,y:0,width,height}};
            }
            f.color=identity(f.result.colorTexture);
            return f.result;
        } catch (error) {
            f.error=String(error.message||error);
            return null;
        }
    }
    function view(texture, descriptor) {
        // The native bridge asks for one 2D slice per draw pass, in pose order.
        // Remap only those fresh XR views. Leave whole-array and scene views alone.
        if (active?.plan?.remap && active.result?.colorTexture===texture &&
                descriptor?.dimension==='2d' && descriptor.arrayLayerCount===1) {
            const eye=active.plan.eyes[descriptor.baseArrayLayer ?? 0];
            if (eye) descriptor={...descriptor,baseArrayLayer:eye.z};
        }
        const v=texture.createView(descriptor);
        if (active) {
            const mip=descriptor?.baseMipLevel ?? 0;
            views.set(v,{id:identity(texture), samples:texture.sampleCount, z:descriptor?.baseArrayLayer ?? 0, mip,
                pixels:Math.max(1,texture.width>>mip)*Math.max(1,texture.height>>mip)});
        }
        return v;
    }
    function begin(encoder, descriptor) {
        const pass=encoder.beginRenderPass(descriptor);
        const f=active;
        if (f?.result) {
            f.passes++;
            for (const c of descriptor.colorAttachments) {
                if (!c) continue;
                const src=views.get(c.view), dst=views.get(c.resolveTarget);
                if (src && c.loadOp==='load') f.loadPixels+=src.pixels;
                if (c.resolveTarget) {
                    f.resolves++;
                    if (dst) f.resolvePixels+=dst.pixels;
                    if (src) f.samples=Math.max(f.samples,src.samples);
                }
                const out=dst || (c.storeOp==='store' && src);
                if (out && out.id===f.color && out.mip===0) f.writes.add(out.z);
            }
        }
        return pass;
    }
    function present(f) {
        const {device,plan}=f, stage=owner.staging;
        const cmd=device.createCommandEncoder();
        plan.eyes.forEach((e,i)=>{
            const target=e.t.createView({dimension:'2d',baseArrayLayer:e.z,arrayLayerCount:1,mipLevelCount:1});
            // This known shader and triangle cover the full slice, write RGBA
            // without blending/discard and never read destination color.
            const pass=cmd.beginRenderPass({colorAttachments:[{view:target,loadOp:e.full?'clear':'load',
                clearValue:[0,0,0,0],storeOp:'store'}]});
            pass.setViewport(e.x,e.y,e.w,e.h,0,1);
            pass.setScissorRect(e.x,e.y,e.w,e.h);
            pass.setPipeline(stage.pipeline);
            pass.setBindGroup(0,stage.bindings[i]);
            pass.draw(3);
            pass.end();
        });
        device.queue.submit([cmd.finish()]);
        f.copyPasses=plan.eyes.length;
    }
    function finish(completed) {
        const f=active;
        if (!f) return;
        active=null;
        const {session,device,xr,plan}=f;
        try {
            if (!completed || !f.result || session!==xr.session || owner?.session!==session ||
                owner.device!==device || lost.has(device) || xr.layer!==f.layer ||
                !session.renderState.layers?.includes(f.layer) ||
                !plan.eyes.every((_,i)=>f.writes.has(i))) {
                f.error ||= 'incomplete eye output';
            } else if (!plan.shared) present(f);
        } catch (error) {
            f.error=String(error.message||error);
        } finally {
            if (plan?.shared) f.imports.clear();
            if (f.error) {
                xr.frame_subimage=null;
                if (owner && !owner.warned) {
                    owner.warned=true;
                    try { xr.reportDiagnostic?.({type:'projection-skipped', reason:f.error}); }
                    catch (_) { /* A diagnostic listener cannot disrupt frame teardown. */ }
                }
            }
        }
        if (observe) {
            const hz=session.frameRate, budgetMs=Number.isFinite(hz)&&hz>=24&&hz<=240?1000/hz:null;
            publish({event:'projection',epoch:owner?.epoch,error:f.error||null, budgetMs,
                shared:plan?.shared, remap:plan?.remap, format:plan?.format, width:plan?.width,height:plan?.height,
                eyes:plan?.eyes.map(({x,y,w,h,z,full})=>({x,y,w,h,z,full})),
                renderPasses:f.passes, resolves:f.resolves, samples:f.samples||null,
                resolvePixels:f.resolvePixels,loadPixels:f.loadPixels, copyPasses:f.copyPasses,
                stageBytes:f.stageBytes, projectionWrites:f.writes.size,
                clearedPixels:f.copyPasses?plan.eyes.reduce((n,e)=>n+(e.full?e.w*e.h:0),0):0});
        }
    }
    return {layout, acquire, view, begin, finish, drop};
}
