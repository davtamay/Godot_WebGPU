// Real WebGPU conformance fixture for the optional timing recorder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {createRequire} from 'node:module';
import {installFramePacingProfile} from './profile-frame-pacing.mjs';
import {summarizeFramePacing} from './summarize-frame-pacing.mjs';

const [dependencies, output] = process.argv.slice(2);
assert.ok(dependencies && output, 'Usage: node test-frame-pacing-browser.mjs PLAYWRIGHT_ROOT NEW_OUTPUT_DIR');
assert.ok(!fs.existsSync(output), 'Preserve prior results');
fs.mkdirSync(output, {recursive:true});
const {chromium} = createRequire(path.join(path.resolve(dependencies), 'package.json'))('playwright');
const server = http.createServer((req,res) => res.writeHead(200, {'Content-Type':'text/html'}).end('<!doctype html><canvas width="64" height="64"></canvas>'));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
const report = {passed:false, runs:[], errors:[]};
try {
    browser = await chromium.launch({channel:process.env.CHROME_CHANNEL || 'chrome', headless:true});
    for (const traced of [false,true]) {
        const context = await browser.newContext();
        const page = await context.newPage();
        page.on('pageerror', e => report.errors.push(String(e)));
        if (traced) await page.addInitScript(installFramePacingProfile, {track_queue:true,mark_prefixes:['INPUT_ROUTE_']});
        await page.goto(`http://127.0.0.1:${server.address().port}/`);
        const result = await page.evaluate(async traced => {
            const adapter = await navigator.gpu.requestAdapter();
            if (!adapter) throw new Error('No WebGPU adapter');
            const device = await adapter.requestDevice();
            const errors=[];
            device.addEventListener('uncapturederror', e => errors.push(e.error.message));
            const canvas = document.querySelector('canvas'), ctx = canvas.getContext('webgpu');
            ctx.configure({device,format:'rgba8unorm',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC,alphaMode:'opaque'});
            const readback = device.createBuffer({size:256,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
            const expected=[]; let frame=0;
            if (traced) window.__godotFramePacingProfile.start();
            await new Promise((resolve,reject) => {
                function render() {
                    try {
                        const row={frame,start:performance.now()};
                        if(frame===2) performance.mark('INPUT_ROUTE_walk');
                        if(frame===35) performance.mark('INPUT_ROUTE_sprint');
                        if(frame===20) {const until=performance.now()+80;while(performance.now()<until) { /* known main-thread stall */ }}
                        row.acquireStart=performance.now();
                        const texture=ctx.getCurrentTexture();row.acquireEnd=performance.now();
                        const encoder=device.createCommandEncoder();
                        const pass=encoder.beginRenderPass({colorAttachments:[{view:texture.createView(),loadOp:'clear',storeOp:'store',clearValue:{r:1,g:0,b:1,a:1}}]});pass.end();
                        if(frame===69) encoder.copyTextureToBuffer({texture},{buffer:readback,bytesPerRow:256},{width:1,height:1});
                        const commands=encoder.finish();
                        row.submitStart=performance.now();device.queue.submit([commands]);row.submitEnd=performance.now();
                        row.end=performance.now();expected.push(row);
                        if(++frame<70)requestAnimationFrame(render);else setTimeout(resolve,0);
                    } catch(e) {reject(e);}
                }
                requestAnimationFrame(render);
            });
            const trace=traced ? await window.__godotFramePacingProfile.finish() : null;
            await readback.mapAsync(GPUMapMode.READ);
            const pixel=Array.from(new Uint8Array(readback.getMappedRange()).slice(0,4));
            readback.unmap();readback.destroy();device.destroy();
            return {traced,expected,trace,pixel,errors,adapter:adapter.info?.description};
        }, traced);
        assert.deepEqual(result.errors,[]); assert.deepEqual(result.pixel,[255,0,255,255]);
        if (traced) {
            const frames=result.trace.rows.filter(r=>r.kind==='raf'&&r.acquire.length).sort((a,b)=>a.start-b.start);
            assert.equal(frames.length,70);
            for(let i=0;i<70;i++) {
                const f=frames[i],e=result.expected[i],a=f.acquire[0],s=f.submit[0];
                assert.ok(f.start<=e.start && f.end>=e.end);
                assert.equal(f.acquire.length,1);assert.equal(f.submit.length,1);
                assert.ok(e.acquireStart<=a.start && a.end<=e.acquireEnd);
                assert.ok(e.submitStart<=s.start && s.end<=e.submitEnd);
            }
            assert.equal(result.trace.rows.filter(r=>r.kind==='done').length,70);
            assert.equal(result.trace.pending,0);assert.equal(result.trace.queueErrors,0);
            for(const key of ['dropped','droppedTasks','droppedMarks','droppedApiEvents','droppedQueueObservations'])assert.equal(result.trace[key],0);
            assert.ok(frames[20].end-frames[20].start>=79.5);
            const summary=summarizeFramePacing(result.trace);
            assert.ok(summary.long_intervals.some(r=>r.previous_frame===frames[20].id&&r.previous_callback_cpu_ms>=79.5));
            assert.deepEqual(result.trace.marks.map(m=>m.name),['INPUT_ROUTE_walk','INPUT_ROUTE_sprint']);
            assert.ok(summary.movement_windows.every(w=>w.frames>20));
            fs.writeFileSync(path.join(output,'frame-trace.json'),JSON.stringify(result.trace));
            fs.writeFileSync(path.join(output,'ground-truth.json'),JSON.stringify(result.expected));
            report.summary=summary;
        }
        report.runs.push({traced,pixel:result.pixel,frames:result.expected.length,errors:result.errors,adapter:result.adapter});
        await context.close();
    }
    assert.deepEqual(report.errors,[]);report.passed=true;
} catch(e) {report.failure=String(e);process.exitCode=1;console.error(e);}
finally {
    if(browser)await browser.close();
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(report,null,2));
    console.log(JSON.stringify({passed:report.passed,runs:report.runs,failure:report.failure}));
}
