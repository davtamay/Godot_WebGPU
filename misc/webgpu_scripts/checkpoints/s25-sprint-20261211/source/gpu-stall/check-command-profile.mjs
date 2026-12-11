import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {installCommandProfile} from './profile-commands.mjs';
const {chromium}=createRequire('C:/ws/xr/testbed/package.json')('playwright');
const browser=await chromium.launch({channel:'chrome',headless:true});
let report;
try {
    const page=await browser.newPage();
    // A secure HTTPS page enables the actual GPU API. This tab is ours.
    await page.goto('https://ws-01.tail95ea1d.ts.net:48005/stormbreak-pacing-20261211/native/game.offline.html');
    await page.evaluate(installCommandProfile);
    report=await page.evaluate(async()=>{
        const adapter=await navigator.gpu.requestAdapter(),device=await adapter.requestDevice();
        const errors=[];device.addEventListener('uncapturederror',e=>errors.push(e.error.message));
        const canvas=document.createElement('canvas');canvas.width=16;canvas.height=16;document.body.append(canvas);
        const context=canvas.getContext('webgpu');context.configure({device,format:navigator.gpu.getPreferredCanvasFormat()});
        __commandProfile.start();
        await new Promise(resolve=>requestAnimationFrame(()=>{
            const buffer=device.createBuffer({size:16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});
            device.queue.writeBuffer(buffer,0,new Uint32Array([1,2,3,4]),1,2);
            const encoder=device.createCommandEncoder();
            const pass=encoder.beginRenderPass({colorAttachments:[{view:context.getCurrentTexture().createView(),loadOp:'clear',storeOp:'store',clearValue:[1,0,0,1]}]});pass.end();
            device.queue.submit([encoder.finish()]);buffer.destroy();resolve();
        }));
        await device.queue.onSubmittedWorkDone();const data=__commandProfile.stop();device.destroy();return {data,errors};
    });
    assert.deepEqual(report.errors,[]);assert.equal(report.data.dropped,0);assert.equal(report.data.rows.length,1);
    const c=report.data.rows[0].counts;
    assert.equal(c.writeBuffer,1);assert.equal(c.writeBuffer_bytes,8);assert.equal(c.submit,1);assert.equal(c.command_buffers_submitted,1);assert.equal(c.encoder_beginRenderPass,1);assert.equal(c.acquire,1);assert.equal(c.GPUBuffer_destroy,1);
    report.passed=true;console.log(JSON.stringify({passed:true,counts:c}));
}finally{await browser.close();if(report)fs.writeFileSync('C:/Users/davta/work/s25-sprint-20261211/gpu-stall/counter-validation.json',JSON.stringify(report,null,2));}
