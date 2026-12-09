// The native shell can fail outside init() before the parent hooks console.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
const here=path.dirname(fileURLToPath(import.meta.url));
const read=spawnSync('python',['-c',"import runpy;print(runpy.run_path('stage-benchmark.py')['PAGE'])"],{cwd:here,encoding:'utf8'});
assert.equal(read.status,0,read.stderr);
const pageHTML=read.stdout.replace('__TITLE__','Fixture').replace('__CONFIG__',JSON.stringify({engine:'fixture',query:'',prefixes:[]}));
let attempt=0;
const server=http.createServer((req,res)=>{
 res.setHeader('Content-Type','text/html');
 if(req.url==='/')return res.end(pageHTML);
 if(req.url==='/native/game.html'){
  attempt++;
  return res.end(attempt===1?`<div id="status"><div id="status-notice">Failed to fetch</div></div><script>window.__godotWebGPUStartup={marks:{init_ready:1},downloads:[{file:'game.pck',error:'TypeError: Failed to fetch'}]};</script>`:`<canvas></canvas><script>window.__godotWebGPUCompilesPending=0;</script>`);
 }
 res.writeHead(204).end();
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const {chromium}=createRequire(path.join(path.resolve(process.argv[2]),'package.json'))('playwright');
let browser;
try {
 browser=await chromium.launch({channel:'chrome',headless:true});
 const page=await browser.newPage();
 const records=[];page.on('console',m=>{if(m.text().startsWith('BENCHMARK_LOAD_ERROR '))records.push(m.text());});
 await page.goto(`http://127.0.0.1:${server.address().port}/`);
 await page.waitForFunction(()=>window.__benchmarkError);
 const failure=await page.evaluate(()=>window.__benchmarkError);
 assert.equal(failure.notice,'Failed to fetch');assert.equal(failure.startup.error,undefined);
 assert.equal(records.length,1);assert.match(await page.locator('#load-retry').innerText(),/game.pck/);
 await page.getByRole('button',{name:'Retry loading'}).click();
 await page.waitForFunction(()=>window.__benchmarkReady);
 assert.equal(await page.evaluate(()=>window.__benchmarkError),undefined);
 assert.equal(await page.locator('#load-retry').count(),0);
 assert.equal(attempt,2);
 console.log('BENCHMARK_OBSERVER_TEST passed: early project failure captured, one report, retry recovers');
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
