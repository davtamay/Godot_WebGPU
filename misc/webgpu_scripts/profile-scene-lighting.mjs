// Inject before engine initialization, then call __godotSceneLighting.start().
// Diagnostic only. At sparse frames it replays the native Forward+ HDR opaque pass
// (same draws, bind groups and loaded depth) into a scratch color target with the
// original pipelines and with fragment variants that drop one lighting stage:
//   full           original pipelines (replay control)
//   spotShadowOff  spot-light shadow lookups skipped (shadow = 1)
//   spotOff        clustered spot-light loop removed
//   omniOff        clustered omni-light loop removed
//   localOff       both local-light loops removed
//   dirShadowOff   directional (sun) shadow lookups skipped
//   dirOff         directional shadow and light loops removed
//   flat           constant color: rasterization, depth test and draw submission floor
// Differences between variants attribute GPU time; variants are not additive.
// The native frame is never altered: only the scratch target receives variant pixels.
export function installSceneLightingProfile({ framesOnly = false } = {}) {
    if (globalThis.__godotSceneLighting) return;
    const ALL_VARIANTS = ['spotShadowOff', 'spotOff', 'omniOff', 'localOff', 'dirShadowOff', 'dirOff', 'flat'];
    let VARIANTS = ['spotShadowOff', 'spotOff', 'omniOff', 'localOff', 'flat'];
    let QUERIES = 2 + 2 * (VARIANTS.length + 2);
    const FRAME_QUERIES = 256, FRAME_SLOT = FRAME_QUERIES * 8, FRAME_SLOTS = 32;
    const report = globalThis.__godotSceneLighting = {
        version: 1, modes: ['full', ...VARIANTS],
        scope: 'Sparse same-frame replays of the HDR opaque pass into a scratch target; attribution, not frame time',
        state: 'idle', options: null, programs: {}, pipelinesSeen: 0, variantsReady: 0, variantsFailed: 0,
        samples: [], checks: [], errors: [], skipped: {}, extent: null, passes: 0, frames: [],
        start(options = {}) {
            if (report.state !== 'idle') throw Error('Scene lighting profile already started');
            if (framesOnly) {
                const { frames = 12, frameIntervalMs = 1000 } = options;
                if (!Number.isInteger(frames) || frames < 1 || frames > 256 || !Number.isFinite(frameIntervalMs) || frameIntervalMs < 0) {
                    throw RangeError('Invalid whole-frame sampling options');
                }
                report.options = { frames, frameIntervalMs };
                report.scope = 'Sparse timestamp pairs on native render and compute passes between canvas acquisitions';
                report.modes = [];
                report.state = 'frames';
                return;
            }
            report.options = { samples: 12, intervalMs: 1500, checks: 2, collectPasses: 30, autoSample: true,
                frames: 0, frameIntervalMs: 1000, ...options };
            if (options.variants) {
                if (!options.variants.length || options.variants.some(v => !ALL_VARIANTS.includes(v))) throw Error('Unknown variant');
                VARIANTS = [...options.variants];
                QUERIES = 2 + 2 * (VARIANTS.length + 2);
            }
            report.modes = ['full', ...VARIANTS];
            report.state = 'collect'; collectLeft = report.options.collectPasses;
        },
        status() {
            return { state: report.state, samples: report.samples.length, checks: report.checks.length,
                pipelinesSeen: report.pipelinesSeen, variantsReady: report.variantsReady,
                variantsFailed: report.variantsFailed, errors: report.errors.length, pending };
        },
        beginSampling() {
            if (report.state !== 'ready') throw Error('Variants are not ready: ' + report.state);
            report.state = 'sampling';
        },
        stop() { if (report.state !== 'done') report.state = 'stopped'; },
    };
    if (!globalThis.GPUDevice) { report.state = 'unsupported'; return; }
    const code = new WeakMap(), descs = new WeakMap(), viewTex = new WeakMap(), encDevice = new WeakMap();
    const bundles = new WeakMap(), variants = new WeakMap(), commands = new WeakMap(), modulesByCode = new Map();
    let collectLeft = 0, pending = false, lastSample = -1e9, resource = null, compileQueue = 0;
    const draws = new Set(['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect']);
    const drawState = ['setPipeline', 'setBindGroup', 'setVertexBuffer', 'setIndexBuffer', ...draws,
        'pushDebugGroup', 'popDebugGroup', 'insertDebugMarker'];
    const passState = [...drawState, 'setViewport', 'setScissorRect', 'setBlendConstant',
        'setStencilReference', 'executeBundles', 'beginOcclusionQuery', 'endOcclusionQuery'];
    const fail = e => { if (report.errors.length < 64) report.errors.push(String(e?.message ?? e)); };
    const skip = r => { report.skipped[r] = (report.skipped[r] ?? 0) + 1; };
    function hook(proto, name, wrapper) {
        const original = proto[name];
        proto[name] = function (...args) { return wrapper.call(this, original, args); };
        return original;
    }
    function record(tape, method, args) {
        const copy = [...args];
        if (method === 'setBindGroup' && copy.length > 2 && copy[2] != null) {
            // Dawn may pass a view into a reusable WASM heap with an explicit subrange.
            const src = copy[2], start = copy[3] ?? 0, count = copy[4] ?? (src.length - start);
            copy.splice(2, copy.length - 2, Uint32Array.from(src.subarray ? src.subarray(start, start + count) : src.slice(start, start + count)));
        }
        if (method === 'setBlendConstant' && typeof copy[0] === 'object') copy[0] = { ...copy[0] };
        tape.push([method, copy]);
    }
    function tapeOn(target, methods) {
        const tape = [];
        for (const key of methods) {
            const original = target[key];
            target[key] = function (...args) { record(tape, key, args); return original.apply(this, args); };
        }
        return tape;
    }
    function fnv(s) {
        let v = 2166136261;
        for (let i = 0; i < s.length; i++) v = Math.imul(v ^ s.charCodeAt(i), 16777619);
        return (v >>> 0).toString(16).padStart(8, '0');
    }
    // ---- WGSL variants. Structure checks throw; a failed program is reported, never guessed.
    function transform(source, mode) {
        let s = source.replaceAll('\r\n', '\n');
        const entry = /(@fragment\nfn main\([^\n]+\) -> @location\(0u\) vec4<f32> \{\n)(  main_inner\([^\n]+\);\n)  return frag_color;\n\}/;
        if (!entry.test(s)) throw Error('Unrecognized fragment entry');
        if (!/@id\(0\) override pso_sc_packed_0/.test(s) || !/@id\(1\) override pso_sc_packed_1/.test(s) || !/@id\(2\) override sc_emulate_point_size/.test(s)) {
            throw Error('Unrecognized pipeline overrides');
        }
        // Keep every override statically used so the native constant table stays valid.
        const zero = '  let probe_zero = f32((pso_sc_packed_0 | pso_sc_packed_1 | select(0u, 1u, sc_emulate_point_size)) & 0u);\n';
        const once = (needle) => { const i = s.indexOf(needle); if (i < 0 || s.indexOf(needle, i + 1) >= 0) throw Error('Expected one ' + needle.trim()); return i; };
        if (mode === 'flat') {
            return s.replace(entry, (_, head) => head + zero + '  return vec4<f32>(0.125f + probe_zero, 0.25f, 0.5f, 1.0f);\n}');
        }
        if (mode === 'spotShadowOff') {
            const start = once('  var spot_attenuation : f32;\n');
            const end = s.indexOf('\n}\n', start);
            const body = s.slice(start, end), test = /\(spot_attenuation > [\d.e+-]+f\)/g;
            const sites = [...body.matchAll(test)];
            if (end < 0 || sites.length !== 1 || !body.includes('shadow_opacity')) throw Error('Expected one gated spot shadow path');
            s = s.slice(0, start) + body.replace(test, 'false') + s.slice(end);
        } else if (mode === 'dirShadowOff') {
            const test = /if \(\(directional_lights\.data\[i_\d+\]\.shadow_opacity > [\d.e+-]+f\)\) \{\n(\s+)depth_z = -\(vertex\.z\);/g;
            if ([...s.matchAll(test)].length !== 1) throw Error('Expected one directional shadow path');
            s = s.replace(test, (_, indent) => 'if (false) {\n' + indent + 'depth_z = -(vertex.z);');
        } else if (mode === 'dirOff') {
            const head = '  shadow0 = 0u;\n  shadow1 = 0u;\n  shadowmask = 1.0f;\n';
            const start = once(head) + head.length;
            const omni = once('  cluster_omni_offset = cluster_offset;\n');
            const region = s.slice(start, omni);
            if (!(start < omni) || !region.includes('directional_light_count') || region.includes('cluster_')) throw Error('Unexpected directional region');
            s = s.slice(0, start) + s.slice(omni);
        } else {
            const omni = once('  cluster_omni_offset = cluster_offset;\n');
            const spot = once('  cluster_spot_offset = (cluster_offset + implementation_data_block.data.cluster_type_size);\n');
            const area = /\n  if \(v_\d+\(\)\) \{\n    cluster_area_offset = /.exec(s);
            if (!area || !(omni < spot && spot < area.index)) throw Error('Unexpected clustered loop order');
            const cut = mode === 'spotOff' ? [spot, area.index + 1] : mode === 'omniOff' ? [omni, spot] : [omni, area.index + 1];
            s = s.slice(0, cut[0]) + s.slice(cut[1]);
        }
        return s.replace(entry, (_, head, call) => head + zero + call + '  return frag_color + vec4<f32>(probe_zero);\n}');
    }
    function variantsFor(device, pipeline) {
        if (variants.has(pipeline)) return variants.get(pipeline);
        const desc = descs.get(pipeline);
        const entry = { ready: 0, failed: 0, pipelines: {}, sky: false, key: null };
        variants.set(pipeline, entry);
        if (!desc) { entry.failed = VARIANTS.length; fail('Opaque pipeline without a recorded descriptor'); return entry; }
        report.pipelinesSeen++;
        const src = code.get(desc.fragment?.module) ?? '';
        if (!src.includes('cluster_omni_offset')) { entry.sky = true; entry.ready = VARIANTS.length; return entry; }
        const ds = desc.depthStencil;
        if (!ds || ds.depthWriteEnabled || [ds.stencilFront, ds.stencilBack].some(f => f && ((f.passOp ?? 'keep') !== 'keep' ||
                (f.depthFailOp ?? 'keep') !== 'keep' || (f.failOp ?? 'keep') !== 'keep')) && (ds.stencilWriteMask ?? 0xffffffff) !== 0) {
            entry.failed = VARIANTS.length; fail('Opaque pipeline writes depth or stencil'); return entry;
        }
        const hash = fnv(src);
        entry.key = hash + '/' + JSON.stringify(desc.fragment.constants ?? {});
        report.programs[hash] ??= { length: src.length, constants: [], variantErrors: {} };
        const constKey = JSON.stringify(desc.fragment.constants ?? {});
        if (!report.programs[hash].constants.includes(constKey)) report.programs[hash].constants.push(constKey);
        for (const mode of VARIANTS) {
            let module = modulesByCode.get(hash + mode);
            if (module === undefined) {
                try { module = nativeShader.call(device, { label: 'SceneLighting ' + mode, code: transform(src, mode) }); }
                catch (e) { module = null; report.programs[hash].variantErrors[mode] = String(e.message ?? e); }
                modulesByCode.set(hash + mode, module);
            }
            if (!module) { entry.failed++; report.variantsFailed++; continue; }
            compileQueue++;
            nativeAsync.call(device, { ...desc, label: 'SceneLighting ' + mode, fragment: { ...desc.fragment, module } }).then(p => {
                entry.pipelines[mode] = p; entry.ready++; report.variantsReady++;
            }, e => { entry.failed++; report.variantsFailed++; fail(e); }).finally(() => { compileQueue--; });
        }
        return entry;
    }
    const nativeShader = !framesOnly && hook(GPUDevice.prototype, 'createShaderModule', function (raw, args) {
        const m = raw.apply(this, args); code.set(m, args[0]?.code); return m;
    });
    let nativeAsync;
    for (const name of framesOnly ? [] : ['createRenderPipeline', 'createRenderPipelineAsync']) {
        const original = hook(GPUDevice.prototype, name, function (raw, args) {
            const r = raw.apply(this, args), remember = p => descs.set(p, args[0]);
            if (name.endsWith('Async')) r.then(remember, () => {}); else remember(r);
            return r;
        });
        if (name.endsWith('Async')) nativeAsync = original;
    }
    hook(GPUTexture.prototype, 'createView', function (raw, args) {
        const v = raw.apply(this, args); viewTex.set(v, this); return v;
    });
    hook(GPUDevice.prototype, 'createCommandEncoder', function (raw, args) {
        const e = raw.apply(this, args); encDevice.set(e, this); return e;
    });
    const nativeBundle = !framesOnly && hook(GPUDevice.prototype, 'createRenderBundleEncoder', function (raw, args) {
        const b = raw.apply(this, args), d = args[0];
        if (d?.colorFormats?.length !== 1 || d.colorFormats[0] !== 'rgba16float' || d.sampleCount !== 4) return b;
        const tape = tapeOn(b, drawState), finish = b.finish;
        b.finish = function (...a) { const bundle = finish.apply(this, a); bundles.set(bundle, { d, tape, cache: new Map() }); return bundle; };
        return b;
    });
    function isOpaquePass(d) {
        const c = d?.colorAttachments?.[0], tex = viewTex.get(c?.view), z = d?.depthStencilAttachment;
        const canvas = document.querySelector('canvas');
        return !!(tex && d.colorAttachments.length === 1 && tex.format === 'rgba16float' && tex.sampleCount === 4 &&
            c.loadOp === 'clear' && c.storeOp === 'store' && !c.resolveTarget && z && z.depthLoadOp === 'load' &&
            z.depthStoreOp === 'store' && canvas && tex.width === canvas.width && tex.height === canvas.height) && tex;
    }
    function pipelinesIn(tape, out = new Set()) {
        for (const [k, a] of tape) {
            if (k === 'setPipeline') out.add(a[0]);
            if (k === 'executeBundles') for (const b of a[0]) { const info = bundles.get(b); if (!info) throw Error('Uncaptured render bundle'); pipelinesIn(info.tape, out); }
        }
        return out;
    }
    function emit(target, tape, mode, device) {
        for (const [k, a] of tape) {
            if (k === 'setPipeline' && mode !== 'full') {
                const v = variants.get(a[0]);
                if (!v) throw Error('Pipeline without variants');
                if (!v.sky) {
                    const p = v.pipelines[mode];
                    if (!p) throw Error('Variant not ready: ' + mode);
                    target.setPipeline(p); continue;
                }
            }
            if (k === 'executeBundles' && mode !== 'full') {
                target.executeBundles(a[0].map(b => {
                    const info = bundles.get(b);
                    if (!info.cache.has(mode)) {
                        const builder = nativeBundle.call(device, info.d);
                        emit(builder, info.tape, mode, device);
                        info.cache.set(mode, builder.finish());
                    }
                    return info.cache.get(mode);
                }));
                continue;
            }
            target[k](...a);
        }
    }
    async function makeResource(device, tex) {
        const scratch = device.createTexture({ size: [tex.width, tex.height], sampleCount: 4, format: 'rgba16float',
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
        const module = nativeShader.call(device, { label: 'SceneLighting compare', code: `
            @group(0) @binding(0) var a : texture_multisampled_2d<f32>;
            @group(0) @binding(1) var b : texture_multisampled_2d<f32>;
            @group(0) @binding(2) var<storage, read_write> out : array<atomic<u32>, 2>;
            @compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) p : vec3u) {
                if (any(p.xy >= textureDimensions(a))) { return; }
                for (var i = 0; i < 4; i++) {
                    let x = bitcast<vec4u>(textureLoad(a, vec2i(p.xy), i));
                    let y = bitcast<vec4u>(textureLoad(b, vec2i(p.xy), i));
                    atomicAdd(&out[1], 1u);
                    if (any(x != y)) { atomicAdd(&out[0], 1u); }
                }
            }` });
        const compare = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
        const slots = VARIANTS.length + 1;
        resource = { device, scratch, view: scratch.createView(), compare, slots,
            query: device.createQuerySet({ type: 'timestamp', count: QUERIES }),
            resolve: device.createBuffer({ size: QUERIES * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
            stats: device.createBuffer({ size: slots * 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST }),
            read: device.createBuffer({ size: QUERIES * 8 + slots * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }) };
        report.extent = [tex.width, tex.height];
        if (report.options.frames) frameRes = makeFrameResources(device);
        device.addEventListener('uncapturederror', e => fail(e.error?.message ?? e.error));
    }
    function makeFrameResources(device) {
        return { query: device.createQuerySet({ type: 'timestamp', count: FRAME_QUERIES }),
            resolve: device.createBuffer({ size: FRAME_SLOT * FRAME_SLOTS, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
            read: device.createBuffer({ size: FRAME_SLOT, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }) };
    }
    function orderFor(k) {
        const rot = VARIANTS.map((_, i) => VARIANTS[(i + k) % VARIANTS.length]);
        return ['full', ...(k % 2 ? rot.reverse() : rot), 'full'];
    }
    function measure(encoder, device, d, tex, tape, at) {
        const r = resource, k = report.samples.length + report.skippedSamples, order = orderFor(k);
        const check = report.checks.length < report.options.checks && (tex.usage & GPUTextureUsage.TEXTURE_BINDING);
        const used = pipelinesIn(tape);
        let opaqueDraws = 0;
        for (const p of used) { const v = variants.get(p); if (!v || v.ready < VARIANTS.length) throw Error('Variants missing for a drawn pipeline'); }
        const countDraws = t => { for (const [m, a] of t) { if (draws.has(m)) opaqueDraws++; if (m === 'executeBundles') a[0].forEach(b => countDraws(bundles.get(b).tape)); } };
        countDraws(tape);
        const replay = (mode, writes) => {
            const pass = nativeBegin.call(encoder, { ...d, colorAttachments: [{ ...d.colorAttachments[0], view: r.view }], timestampWrites: writes });
            emit(pass, tape, mode, device); pass.end();
        };
        order.forEach((mode, i) => replay(mode, { querySet: r.query, beginningOfPassWriteIndex: 2 + 2 * i, endOfPassWriteIndex: 3 + 2 * i }));
        let group = null;
        if (check) {
            group = device.createBindGroup({ layout: r.compare.getBindGroupLayout(0), entries: [
                { binding: 0, resource: d.colorAttachments[0].view }, { binding: 1, resource: r.view }, { binding: 2, resource: { buffer: r.stats } }] });
            encoder.clearBuffer(r.stats);
            ['full', ...VARIANTS].forEach((mode, i) => {
                replay(mode);
                // Counters are per mode: compare writes slot 0, then the result is copied to slot i.
                const p = encoder.beginComputePass(); p.setPipeline(r.compare); p.setBindGroup(0, group);
                p.dispatchWorkgroups(Math.ceil(tex.width / 8), Math.ceil(tex.height / 8)); p.end();
                encoder.copyBufferToBuffer(r.stats, 0, r.read, QUERIES * 8 + i * 8, 8);
                encoder.clearBuffer(r.stats);
            });
        }
        encoder.resolveQuerySet(r.query, 0, QUERIES, r.resolve, 0);
        encoder.copyBufferToBuffer(r.resolve, 0, r.read, 0, QUERIES * 8);
        pending = true;
        return async () => {
            try {
                await r.read.mapAsync(GPUMapMode.READ);
                let stamps, counts;
                try {
                    const m = r.read.getMappedRange();
                    stamps = [...new BigUint64Array(m, 0, QUERIES)];
                    if (check) counts = Object.fromEntries(['full', ...VARIANTS].map((mode, i) => [mode, [...new Uint32Array(m, QUERIES * 8 + i * 8, 2)]]));
                } finally { r.read.unmap(); }
                if (!stamps[0] || stamps.some((v, i) => i && v < stamps[i - 1]) ||
                    Number(stamps.at(-1) - stamps[0]) / 1e6 > performance.now() - at + 1) throw Error('Invalid or stale GPU timestamps');
                const ms = order.map((_, i) => Number(stamps[3 + 2 * i] - stamps[2 + 2 * i]) / 1e6);
                report.samples.push({ at, order, ms, nativeMs: Number(stamps[1] - stamps[0]) / 1e6,
                    opaqueDraws, pipelines: used.size, spanMs: Number(stamps.at(-1) - stamps[0]) / 1e6 });
                if (check) {
                    report.checks.push({ at, counts });
                    if (counts.full[0] !== 0 || !counts.full[1]) fail('Full replay differs from the native pass: ' + JSON.stringify(counts.full));
                }
                if (report.samples.length >= report.options.samples) report.state = report.options.frames ? 'frames' : 'done';
            } catch (e) { fail(e); report.state = 'failed'; }
            finally { pending = false; }
        };
    }
    report.skippedSamples = 0;
    const nativeBegin = hook(GPUCommandEncoder.prototype, 'beginRenderPass', function (raw, args) {
        const d = args[0];
        if (report.state === 'frames') return frameBegin(this, raw, args, 'render');
        if (report.state !== 'collect' && report.state !== 'compiling' && report.state !== 'sampling') return raw.apply(this, args);
        const tex = isOpaquePass(d);
        if (!tex) return raw.apply(this, args);
        report.passes++;
        const device = encDevice.get(this);
        if (report.state === 'collect' || report.state === 'compiling') {
            const pass = raw.apply(this, args), tape = tapeOn(pass, ['setPipeline', 'executeBundles']), end = pass.end;
            pass.end = function (...a) {
                const ret = end.apply(this, a);
                try {
                    for (const p of pipelinesIn(tape)) variantsFor(device, p);
                    if (report.state === 'collect' && --collectLeft <= 0) report.state = 'compiling';
                    if (report.state === 'compiling' && compileQueue === 0) {
                        if (report.variantsFailed) { report.state = 'failed'; fail('Variant compilation failed'); }
                        else report.state = report.options.autoSample ? 'sampling' : 'ready';
                    }
                } catch (e) { fail(e); report.state = 'failed'; }
                return ret;
            };
            return pass;
        }
        const now = performance.now();
        if (pending || now - lastSample < report.options.intervalMs || d.timestampWrites || !device.features.has('timestamp-query')) {
            if (d.timestampWrites) skip('existingTimestamps');
            return raw.apply(this, args);
        }
        if (!resource) {
            if (!report.preparing) report.preparing = makeResource(device, tex).catch(e => { fail(e); report.state = 'failed'; });
            return raw.apply(this, args);
        }
        if (resource.scratch.width !== tex.width || resource.scratch.height !== tex.height) { skip('extentChanged'); return raw.apply(this, args); }
        lastSample = now;
        const pass = raw.call(this, { ...d, timestampWrites: { querySet: resource.query, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } });
        const tape = tapeOn(pass, passState), end = pass.end, encoder = this;
        pass.end = function (...a) {
            const ret = end.apply(this, a);
            try {
                const unknown = [...pipelinesIn(tape)].filter(p => { const v = variantsFor(device, p); return v.ready < VARIANTS.length; });
                if (unknown.length) { skip('newPipelineCompiling'); report.skippedSamples++; }
                else commands.set(encoder, measure(encoder, device, d, tex, tape, now));
            } catch (e) { fail(e); }
            return ret;
        };
        return pass;
    });
    // ---- Whole-frame capture: every render and compute pass begun between two canvas
    // acquisitions gets timestamps. Spans include gaps between passes and submissions.
    let frameRes = null, frame = null, lastFrame = -1e9, frameNo = 0;
    const frameCmds = new WeakMap();
    const canvasDevices = new WeakMap(), computeIds = new WeakMap(), bundleIds = new WeakMap();
    let frameDevice, nextComputeId = 0, nextBundleId = 0;
    if (framesOnly) hook(GPUCanvasContext.prototype, 'configure', function (raw, args) {
        const value = raw.apply(this, args);
        canvasDevices.set(this, args[0].device);
        return value;
    });
    hook(GPUCanvasContext.prototype, 'getCurrentTexture', function (raw, args) {
        const t = raw.apply(this, args);
        try {
            if (framesOnly && report.state === 'frames') {
                const device = canvasDevices.get(this);
                if (!device || (frameDevice && frameDevice !== device)) return t;
                if (!device.features.has('timestamp-query')) {
                    report.state = 'unsupported'; fail('Device lacks timestamp-query'); return t;
                }
                if (!frameRes) {
                    frameDevice = device;
                    frameRes = makeFrameResources(device);
                }
            }
            frameNo++;
            if (report.state === 'frames' && frameRes) {
                if (frame?.active) { frame.active = false; maybeReadFrame(); }
                else if (!frame && performance.now() - lastFrame >= report.options.frameIntervalMs) {
                    frame = { active: true, passes: [], encoders: new Map(), next: 0, slots: 0, at: performance.now(), frameNo, skippedPasses: 0 };
                    lastFrame = frame.at;
                }
            }
        } catch (e) { fail(e); }
        return t;
    });
    function frameBegin(encoder, raw, args, kind) {
        const d = args[0] ?? {};
        if (!frame?.active || (framesOnly && encDevice.get(encoder) !== frameDevice)) return raw.apply(encoder, args);
        if (d.timestampWrites || frame.next + 2 > FRAME_QUERIES || (!frame.encoders.has(encoder) && frame.slots >= FRAME_SLOTS)) {
            frame.skippedPasses++; return raw.apply(encoder, args);
        }
        const q = frame.next; frame.next += 2;
        const info = { kind, q };
        const tex = viewTex.get(d.colorAttachments?.[0]?.view) ?? viewTex.get(d.depthStencilAttachment?.view);
        if (tex) { info.format = tex.format; info.size = [tex.width, tex.height]; info.samples = tex.sampleCount; }
        if (framesOnly && kind === 'render') {
            info.colorLoad = d.colorAttachments?.[0]?.loadOp;
            info.colorResolve = Boolean(d.colorAttachments?.[0]?.resolveTarget);
            info.depthLoad = d.depthStencilAttachment?.depthLoadOp;
        }
        frame.passes.push(info);
        let e = frame.encoders.get(encoder);
        if (!e) { e = { first: q, last: q + 1, slot: frame.slots++, qs: [] }; frame.encoders.set(encoder, e); }
        e.last = q + 1; e.qs.push(q);
        const pass = raw.call(encoder, { ...d, timestampWrites: { querySet: frameRes.query, beginningOfPassWriteIndex: q, endOfPassWriteIndex: q + 1 } });
        if (framesOnly && kind === 'render') {
            info.directDraws = 0; info.directElements = 0; info.indirectDraws = 0; info.bundleIds = [];
            for (const name of draws) hook(pass, name, function (fn, a) {
                if (name.endsWith('Indirect')) info.indirectDraws++;
                else { info.directDraws++; info.directElements += a[0] * (a[1] ?? 1); }
                return fn.apply(this, a);
            });
            hook(pass, 'executeBundles', function (fn, a) {
                const list = Array.from(a[0]);
                for (const bundle of list) {
                    if (!bundleIds.has(bundle)) bundleIds.set(bundle, ++nextBundleId);
                    info.bundleIds.push(bundleIds.get(bundle));
                }
                return fn.call(this, list);
            });
        }
        if (framesOnly && kind === 'compute') {
            info.dispatches = [];
            let id = 0;
            hook(pass, 'setPipeline', function (fn, a) {
                if (!computeIds.has(a[0])) computeIds.set(a[0], ++nextComputeId);
                id = computeIds.get(a[0]);
                return fn.apply(this, a);
            });
            hook(pass, 'dispatchWorkgroups', function (fn, a) {
                info.dispatches.push([id, a[0], a[1] ?? 1, a[2] ?? 1]);
                return fn.apply(this, a);
            });
            hook(pass, 'dispatchWorkgroupsIndirect', function (fn, a) {
                info.dispatches.push([id, 'indirect']);
                return fn.apply(this, a);
            });
        }
        return pass;
    }
    hook(GPUCommandEncoder.prototype, 'beginComputePass', function (raw, args) {
        return report.state === 'frames' ? frameBegin(this, raw, args, 'compute') : raw.apply(this, args);
    });
    function maybeReadFrame() {
        if (!frame || frame.active || frame.reading) return;
        for (const e of frame.encoders.values()) if (!e.submitted) return;
        const f = frame;
        if (!f.next) { frame = null; return; }
        f.reading = true;
        frameRes.read.mapAsync(GPUMapMode.READ).then(() => {
            let st;
            try { st = [...new BigUint64Array(frameRes.read.getMappedRange(), 0, f.next)]; } finally { frameRes.read.unmap(); }
            const passes = f.passes.map(p => ({ ...p, b: st[p.q], e: st[p.q + 1] }));
            if (passes.some(p => !p.b || p.e < p.b)) throw Error('Invalid frame timestamps');
            let lo = passes[0].b, hi = passes[0].e;
            for (const p of passes) { if (p.b < lo) lo = p.b; if (p.e > hi) hi = p.e; }
            const out = passes.map(({ b, e, q, ...p }) => ({ ...p, startMs: Number(b - lo) / 1e6, ms: Number(e - b) / 1e6 }));
            const sum = k => out.filter(p => !k || p.kind === k).reduce((a, p) => a + p.ms, 0);
            report.frames.push({ frameNo: f.frameNo, at: f.at, passCount: out.length, skippedPasses: f.skippedPasses,
                renderMs: sum('render'), computeMs: sum('compute'), sumMs: sum(), spanMs: Number(hi - lo) / 1e6, passes: out });
            if (report.frames.length >= report.options.frames) report.state = 'done';
        }).catch(fail).finally(() => { frame = null; });
    }
    const finishes = new WeakMap();
    hook(GPUCommandEncoder.prototype, 'finish', function (raw, args) {
        const e = frame?.encoders.get(this);
        if (e) {
            const count = e.last - e.first + 1, offset = e.slot * FRAME_SLOT;
            this.resolveQuerySet(frameRes.query, e.first, count, frameRes.resolve, offset);
            // Copy only this encoder's pairs; another encoder may own indices inside the range.
            for (const q of e.qs) this.copyBufferToBuffer(frameRes.resolve, offset + (q - e.first) * 8, frameRes.read, q * 8, 16);
        }
        const cmd = raw.apply(this, args), read = commands.get(this);
        if (e) frameCmds.set(cmd, e);
        if (read) { commands.delete(this); finishes.set(cmd, read); }
        return cmd;
    });
    hook(GPUQueue.prototype, 'submit', function (raw, args) {
        const ret = raw.apply(this, args);
        let framed = false;
        for (const cmd of args[0] ?? []) {
            const read = finishes.get(cmd); if (read) { finishes.delete(cmd); void read(); }
            const e = frameCmds.get(cmd); if (e) { e.submitted = true; framed = true; }
        }
        if (framed) maybeReadFrame();
        return ret;
    });
}
