// Usage: node test-scene-frame-profile.mjs PLAYWRIGHT_ROOT
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { installSceneLightingProfile } from './profile-scene-lighting.mjs';

const { chromium } = createRequire(path.resolve(process.argv[2] || '.', 'package.json'))('playwright');
const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<canvas width="32" height="32"></canvas>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
    browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome', headless: true });
    const page = await browser.newPage();
    await page.addInitScript(installSceneLightingProfile, { framesOnly: true });
    await page.goto('http://127.0.0.1:' + server.address().port);
    const result = await page.evaluate(async () => {
        const probe = globalThis.__godotSceneLighting;
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter?.features.has('timestamp-query')) throw Error('A timestamp-query capable adapter is required');
        const device = await adapter.requestDevice({ requiredFeatures: ['timestamp-query'] });
        const errors = [];
        device.addEventListener('uncapturederror', e => errors.push(e.error.message));
        const context = document.querySelector('canvas').getContext('webgpu');
        const format = navigator.gpu.getPreferredCanvasFormat();
        context.configure({ device, format });
        const shader = device.createShaderModule({ code: `
            @compute @workgroup_size(1) fn cs() {}
            @vertex fn vs(@builtin(vertex_index) i:u32) -> @builtin(position) vec4f {
                let p=array<vec2f,3>(vec2f(0,0),vec2f(1,0),vec2f(0,1));
                return vec4f(p[i],0,1);
            }
            @fragment fn fs() -> @location(0) vec4f { return vec4f(1,0,0,1); }` });
        const compute = device.createComputePipeline({ layout:'auto', compute:{ module:shader, entryPoint:'cs' } });
        const render = device.createRenderPipeline({ layout:'auto', vertex:{ module:shader, entryPoint:'vs' },
            fragment:{ module:shader, entryPoint:'fs', targets:[{ format }] } });
        const builder = device.createRenderBundleEncoder({ colorFormats:[format] });
        builder.setPipeline(render);
        builder.draw(3);
        const bundle = builder.finish();
        probe.start({ frames:3, frameIntervalMs:0 });
        const deadline = performance.now() + 10000;
        while (probe.state === 'frames' && performance.now() < deadline) {
            await new Promise(requestAnimationFrame);
            const view = context.getCurrentTexture().createView();
            const encoder = device.createCommandEncoder();
            const cp = encoder.beginComputePass();
            cp.setPipeline(compute);
            cp.dispatchWorkgroups(2, 3);
            cp.end();
            const rp = encoder.beginRenderPass({ colorAttachments:[{ view, loadOp:'clear', storeOp:'store', clearValue:[0,0,0,1] }] });
            rp.setPipeline(render);
            rp.draw(3);
            rp.executeBundles([bundle]);
            rp.end();
            device.queue.submit([encoder.finish()]);
        }
        await device.queue.onSubmittedWorkDone();
        return { state:probe.state, errors:[...errors,...probe.errors], modes:probe.modes, frames:probe.frames };
    });
    assert.equal(result.state, 'done');
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.modes, []);
    assert.equal(result.frames.length, 3);
    for (const frame of result.frames) {
        assert.equal(frame.skippedPasses, 0);
        assert.deepEqual(frame.passes.map(p => p.kind), ['compute','render']);
        const [compute,render] = frame.passes;
        assert.deepEqual(compute.dispatches, [[1,2,3,1]]);
        assert.equal(render.directDraws, 1);
        assert.equal(render.directElements, 3);
        assert.deepEqual(render.bundleIds, [1]);
        assert.ok(frame.spanMs >= 0 && frame.sumMs >= 0);
    }
    console.log('PASS: three real WebGPU frames, compute dispatches, direct draws, stable bundle identity and clean readback');
} finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
}
