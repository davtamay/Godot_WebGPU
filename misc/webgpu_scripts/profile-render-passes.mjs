// Inject before engine initialization, then call __godotRenderPassProfile.capture().
// Diagnostic only: timestamps, readbacks and draw accounting add overhead. This
// measures inside actual render passes, not the gaps between native debug markers.
export function installRenderPassProfile() {
    if (globalThis.__godotRenderPassProfile) return;
    const LIMITS = { encoders: 32, inFlight: 4, passes: 256, results: 128 };
    const report = globalThis.__godotRenderPassProfile = {
        version: 1, limits: LIMITS, supported: !!globalThis.GPUDevice,
        scope: 'Sampled render-pass GPU timestamps; diagnostic overhead; not displayed frame time',
        results: [], errors: [], devices: [], inFlight: 0, remaining: 0,
        skipped: { busy: 0, existingTimestamps: 0, passLimit: 0, unsupported: 0 },
        capture(label = 'capture', encoders = 4) {
            if (!Number.isInteger(encoders) || encoders < 1 || encoders > LIMITS.encoders) throw new RangeError('Capture requires 1..32 command encoders');
            if (!report.supported || !report.devices.some(d => d.timestamps)) throw new Error('Initialize a device with timestamp-query before capturing');
            if (report.remaining || report.inFlight) throw new Error('Previous capture is still pending');
            request = { label: String(label).slice(0, 120), remaining: encoders };
            report.remaining = encoders;
        },
        cancel() { if (request) request.remaining = 0; report.remaining = 0; },
    };
    if (!report.supported) return;
    const encoders = new WeakMap(), buffers = new WeakMap(), textures = new WeakMap();
    const views = new WeakMap(), pipelines = new WeakMap(), devices = new WeakMap();
    let request, nextTexture = 0, nextView = 0, nextPipeline = 0, nextEncoder = 0;
    const error = e => { if (report.errors.length < 64) report.errors.push(String(e)); };
    function hook(proto, name, wrapper) {
        const original = proto[name];
        proto[name] = function (...args) { return wrapper.call(this, original, args); };
    }
    function deviceInfo(device) {
        if (!devices.has(device)) {
            const info = { id: report.devices.length + 1, timestamps: device.features.has('timestamp-query') };
            devices.set(device, info); report.devices.push(info);
        }
        return devices.get(device);
    }
    hook(GPUAdapter.prototype, 'requestDevice', function (original, args) {
        return original.apply(this, args).then(device => { deviceInfo(device); return device; });
    });
    function textureInfo(texture) {
        if (!textures.has(texture)) textures.set(texture, {
            id: ++nextTexture, label: texture.label, width: texture.width, height: texture.height,
            layers: texture.depthOrArrayLayers, format: texture.format, samples: texture.sampleCount,
            mipLevels: texture.mipLevelCount, usage: texture.usage,
        });
        return textures.get(texture);
    }
    hook(GPUTexture.prototype, 'createView', function (original, args) {
        const view = original.apply(this, args), d = args[0] || {};
        views.set(view, { id: ++nextView, texture: textureInfo(this), format: d.format || this.format,
            baseMipLevel: d.baseMipLevel || 0, baseArrayLayer: d.baseArrayLayer || 0,
            arrayLayerCount: d.arrayLayerCount ?? null, aspect: d.aspect || 'all' });
        return view;
    });
    function pipelineInfo(pipeline, d) {
        pipelines.set(pipeline, { id: ++nextPipeline, label: d.label || '',
            vertex: d.vertex?.entryPoint, fragment: d.fragment?.entryPoint,
            vertexConstants: { ...d.vertex?.constants }, fragmentConstants: { ...d.fragment?.constants },
            samples: d.multisample?.count || 1, primitive: { ...d.primitive },
            depthStencil: d.depthStencil ? { ...d.depthStencil } : null,
            targets: Array.from(d.fragment?.targets || [], t => t ? { ...t } : null),
        });
    }
    hook(GPUDevice.prototype, 'createRenderPipeline', function (original, args) {
        const pipeline = original.apply(this, args); pipelineInfo(pipeline, args[0]); return pipeline;
    });
    hook(GPUDevice.prototype, 'createRenderPipelineAsync', function (original, args) {
        return original.apply(this, args).then(pipeline => { pipelineInfo(pipeline, args[0]); return pipeline; });
    });
    hook(GPUDevice.prototype, 'createCommandEncoder', function (original, args) {
        const encoder = original.apply(this, args);
        encoders.set(encoder, { device: this, id: ++nextEncoder, operations: 0 });
        deviceInfo(this);
        return encoder;
    });
    // The operation ordinal distinguishes adjacent atlas passes from passes with
    // intervening compute/copy/query commands in the same command encoder.
    for (const name of ['beginComputePass', 'copyBufferToBuffer', 'copyBufferToTexture', 'copyTextureToBuffer', 'copyTextureToTexture', 'clearBuffer', 'resolveQuerySet']) {
        hook(GPUCommandEncoder.prototype, name, function (original, args) {
            const state = encoders.get(this); if (state) state.operations++;
            return original.apply(this, args);
        });
    }
    function allocate(state) {
        if (!request?.remaining) return;
        if (!deviceInfo(state.device).timestamps) { report.skipped.unsupported++; return; }
        if (report.inFlight >= LIMITS.inFlight) { report.skipped.busy++; return; }
        const sample = { label: request.label, encoder: state.id, device: deviceInfo(state.device).id,
            at: performance.now(), rows: [], status: 'encoding' };
        const count = LIMITS.passes * 2, size = count * 8;
        let queries, resolve, readback;
        try {
            queries = state.device.createQuerySet({ type: 'timestamp', count, label: 'Render pass profile' });
            resolve = state.device.createBuffer({ size, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
            readback = state.device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        } catch (e) { queries?.destroy(); resolve?.destroy(); readback?.destroy(); error(e); return; }
        report.inFlight++;
        report.remaining = --request.remaining;
        return state.sample = { sample, queries, resolve, readback, count: 0 };
    }
    const attachment = a => a ? { view: views.get(a.view) || { unknown: true },
        resolveTarget: a.resolveTarget ? views.get(a.resolveTarget) || { unknown: true } : null,
        loadOp: a.loadOp, storeOp: a.storeOp, depthLoadOp: a.depthLoadOp, depthStoreOp: a.depthStoreOp,
        depthReadOnly: a.depthReadOnly, depthClearValue: a.depthClearValue,
        stencilLoadOp: a.stencilLoadOp, stencilStoreOp: a.stencilStoreOp, stencilReadOnly: a.stencilReadOnly,
    } : null;
    hook(GPUCommandEncoder.prototype, 'beginRenderPass', function (original, args) {
        const state = encoders.get(this), descriptor = args[0];
        if (state) state.operations++;
        if (!state || descriptor.timestampWrites) {
            if (descriptor.timestampWrites && request?.remaining) report.skipped.existingTimestamps++;
            return original.apply(this, args);
        }
        const resources = state.sample || allocate(state);
        if (!resources) return original.apply(this, args);
        if (resources.count >= LIMITS.passes * 2) { report.skipped.passLimit++; return original.apply(this, args); }
        const begin = resources.count;
        // WebIDL accepts iterables: materialize once for both forwarding and census.
        const colors = Array.from(descriptor.colorAttachments);
        const pass = original.call(this, { ...descriptor, colorAttachments: colors, timestampWrites: {
            querySet: resources.queries, beginningOfPassWriteIndex: begin, endOfPassWriteIndex: begin + 1,
        } });
        resources.count += 2;
        const row = { index: resources.sample.rows.length, operation: state.operations, label: descriptor.label || '',
            colors: colors.map(attachment), depth: attachment(descriptor.depthStencilAttachment),
            draws: 0, indexed: 0, indirect: 0, bundles: 0, elements: 0, instances: 0, pipelines: [], viewports: [], scissors: [] };
        resources.sample.rows.push(row);
        let current, pipelineRows = new Map();
        hook(pass, 'setPipeline', function (fn, a) {
            const info = pipelines.get(a[0]) || { id: 0, unknown: true };
            current = pipelineRows.get(info.id);
            if (!current) { current = { pipeline: info, draws: 0, elements: 0, instances: 0 }; pipelineRows.set(info.id, current); row.pipelines.push(current); }
            return fn.apply(this, a);
        });
        for (const name of ['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect']) {
            hook(pass, name, function (fn, a) {
                row.draws++;
                if (name.includes('Indexed')) row.indexed++;
                if (name.includes('Indirect')) row.indirect++;
                else { row.elements += a[0] * (a[1] ?? 1); row.instances += a[1] ?? 1; }
                if (current) {
                    current.draws++;
                    if (!name.includes('Indirect')) { current.elements += a[0] * (a[1] ?? 1); current.instances += a[1] ?? 1; }
                }
                return fn.apply(this, a);
            });
        }
        hook(pass, 'executeBundles', function (fn, a) {
            // Materialize once: don't consume a generator before forwarding it.
            const list = Array.from(a[0]); row.bundles += list.length; current = undefined;
            return fn.call(this, list);
        });
        for (const [name, key] of [['setViewport', 'viewports'], ['setScissorRect', 'scissors']]) {
            hook(pass, name, function (fn, a) { if (row[key].length < 32) row[key].push(a); return fn.apply(this, a); });
        }
        return pass;
    });
    function release(r) {
        r.readback.destroy(); r.resolve.destroy(); r.queries.destroy(); report.inFlight--;
    }
    hook(GPUCommandEncoder.prototype, 'finish', function (original, args) {
        const r = encoders.get(this)?.sample;
        if (r?.count) {
            this.resolveQuerySet(r.queries, 0, r.count, r.resolve, 0);
            this.copyBufferToBuffer(r.resolve, 0, r.readback, 0, r.count * 8);
        }
        try {
            const buffer = original.apply(this, args);
            if (r) { r.sample.status = 'encoded'; buffers.set(buffer, r); }
            return buffer;
        } catch (e) { if (r) release(r); throw e; }
    });
    hook(GPUQueue.prototype, 'submit', function (original, args) {
        const list = Array.from(args[0]);
        const value = original.call(this, list);
        for (const buffer of list) {
            const r = buffers.get(buffer); if (!r) continue;
            buffers.delete(buffer); r.sample.status = 'submitted';
            r.readback.mapAsync(GPUMapMode.READ).then(() => {
                const times = new BigUint64Array(r.readback.getMappedRange());
                for (let i = 0; i < r.sample.rows.length; i++) {
                    const start = times[i * 2], end = times[i * 2 + 1];
                    r.sample.rows[i].gpu_ms = end >= start ? Number(end - start) / 1e6 : null;
                }
                r.readback.unmap(); r.sample.status = 'complete';
            }).catch(e => { r.sample.status = 'failed'; r.sample.error = String(e); error(e); }).finally(() => {
                release(r);
                if (report.results.length >= LIMITS.results) report.results.shift();
                report.results.push(r.sample);
            });
        }
        return value;
    });
}
