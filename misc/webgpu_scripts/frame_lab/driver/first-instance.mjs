// Invoked by regression.py --pixels. Each bit selects cached indirect replay
// for the changed draw (feature off/on, then non-indexed/indexed).
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';

const routes = process.argv[2];
assert.match(routes, /^[01]{4}$/);
const {chromium} = createRequire(resolve('package.json'))('playwright');
const executablePath = process.env.CHROMIUM_PATH;
const args = process.env.SWIFTSHADER === '1'
    ? ['--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader'] : [];
const browser = await chromium.launch({executablePath, args});
try {
    const page = await browser.newPage();
    await page.route('http://localhost/', route => route.fulfill({contentType: 'text/html', body: '<!doctype html>'}));
    await page.goto('http://localhost/');
    const results = await page.evaluate(async routes => {
        const feature = 'indirect-first-instance';
        const results = [];
        for (const enabled of [false, true]) {
            const adapter = await navigator.gpu.requestAdapter();
            if (!adapter) throw Error('WebGPU adapter required');
            if (enabled && !adapter.features.has(feature)) break;
            const device = await adapter.requestDevice({requiredFeatures: enabled ? [feature] : []});
            if (device.features.has(feature) !== enabled) throw Error('Unexpected device features');
            device.pushErrorScope('validation');
            const format = 'rgba8unorm';
            const module = device.createShaderModule({code: `
                struct Out { @builtin(position) pos: vec4f, @location(0) color: vec4f }
                @vertex fn vs(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> Out {
                    let p = array(vec2f(-1,-1), vec2f(3,-1), vec2f(-1,3));
                    return Out(vec4f(p[v],0,1), vec4f(f32(i == 0u), f32(i == 7u), 0, 1));
                }
                @fragment fn fs(in: Out) -> @location(0) vec4f { return in.color; }
            `});
            const pipeline = device.createRenderPipeline({layout: 'auto', vertex: {module}, fragment: {module, targets: [{format}]}});
            const buffer = (size, usage) => device.createBuffer({size, usage: usage | GPUBufferUsage.COPY_DST});
            const indices = buffer(12, GPUBufferUsage.INDEX);
            device.queue.writeBuffer(indices, 0, new Uint32Array([0, 1, 2]));
            const target = device.createTexture({size: [1, 1], format,
                usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC});
            const read = buffer(4, GPUBufferUsage.MAP_READ);
            for (const indexed of [false, true]) {
                // Isolate the second draw so an earlier draw cannot hide a no-op.
                const params = buffer(40, GPUBufferUsage.INDIRECT);
                const encoder = device.createRenderBundleEncoder({colorFormats: [format]});
                encoder.setPipeline(pipeline);
                if (indexed) {
                    encoder.setIndexBuffer(indices, 'uint32');
                    encoder.drawIndexedIndirect(params, 20);
                } else {
                    encoder.drawIndirect(params, 20);
                }
                const bundle = encoder.finish();
                const draw = async (first, indirect) => {
                    const commands = device.createCommandEncoder();
                    const pass = commands.beginRenderPass({colorAttachments: [{view: target.createView(),
                        loadOp: 'clear', clearValue: [0, 0, 0, 1], storeOp: 'store'}]});
                    if (indirect) {
                        const words = new Uint32Array([3, 1, 0, 0, 0]);
                        words[indexed ? 4 : 3] = first;
                        device.queue.writeBuffer(params, 20, words);
                        pass.executeBundles([bundle]);
                    } else {
                        pass.setPipeline(pipeline);
                        if (indexed) {
                            pass.setIndexBuffer(indices, 'uint32');
                            pass.drawIndexed(3, 1, 0, 0, first);
                        } else {
                            pass.draw(3, 1, 0, first);
                        }
                    }
                    pass.end();
                    commands.copyTextureToBuffer({texture: target}, {buffer: read}, [1, 1]);
                    device.queue.submit([commands.finish()]);
                    await read.mapAsync(GPUMapMode.READ);
                    const pixel = Array.from(new Uint8Array(read.getMappedRange()));
                    read.unmap();
                    return pixel;
                };
                const replay = routes[2 * Number(enabled) + Number(indexed)] === '1';
                results.push({adapter: adapter.info.architecture, enabled, indexed, replay,
                    zero: await draw(0, true), selected: await draw(7, replay), forced: await draw(7, true)});
            }
            const error = await device.popErrorScope();
            device.destroy();
            if (error) throw Error(error.message);
        }
        return results;
    }, routes);
    console.log(JSON.stringify(results));
    if (results.length === 2) console.log('SKIP feature-enabled control unavailable');
    for (const {enabled, zero, selected, forced} of results) {
        assert.deepEqual(zero, [255, 0, 0, 255]);
        assert.deepEqual(forced, enabled ? [0, 255, 0, 255] : [0, 0, 0, 255]);
        assert.deepEqual(selected, [0, 255, 0, 255]);
    }
} finally {
    await browser.close();
}
