// Check an actual Mobile WebGPU template in Chrome, including mask and GI transitions.
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
const {chromium}=createRequire(resolve('package.json'))('playwright');
const [label, build, template]=process.argv.slice(2);
assert(['control','patched','forced'].includes(label) && build && template,
 'Pass control, patched or forced, then the export root and unpacked web template directory.');
const path=resolve(template)+'/';
process.chdir(build);
const folder='export';
fs.mkdirSync('logs',{recursive:true});
const files=new Map(fs.readdirSync(folder).map(k=>['/'+k,fs.readFileSync(folder+'/'+k)]));
const wasmSize=files.get('/game.wasm').length;
if(label!=='control')assert(files.get('/game.wasm').equals(fs.readFileSync(path+'godot.wasm')));
for(const ext of ['js','wasm','audio.position.worklet.js','audio.worklet.js']){
 files.set('/game.'+ext,fs.readFileSync(path+'godot.'+ext));
}
files.set('/game.html',Buffer.from(files.get('/game.html').toString().replace('"game.wasm":'+wasmSize,'"game.wasm":'+files.get('/game.wasm').length)));
const types={js:'application/javascript',wasm:'application/wasm',html:'text/html'};
const host=createServer((req,res)=>{
 const name=req.url.split('?')[0],data=files.get(name);
 if(!data){res.writeHead(404);res.end();return;}
 res.writeHead(200,{'Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Opener-Policy':'same-origin','Content-Type':types[name.split('.').pop()]||'application/octet-stream'});
 res.end(data);
});
host.listen(0,'127.0.0.1');await once(host,'listening');
const browser=await chromium.launch({channel:'chrome',args:['--force_high_performance_gpu','--enable-gpu','--mute-audio']});
try{
 const page=await browser.newPage({viewport:{width:960,height:540}});
 const errors=[],log=[],samples=[];
 page.on('console',m=>{
  const s=m.text();
  if(/LIGHT703|Godot Engine|WebGPU .*Device/.test(s)){console.log(s);log.push(s)}
  if(/LIGHT703 STEP/.test(s))samples.push(s.trim().split(' ').slice(-2).map(Number));
  if(/SCRIPT ERROR|ERROR:|FATAL|unhandled|validation error|unrecognized|Uncaptured|[Dd]evice lost/i.test(s))errors.push(s.slice(0,270));
 });
 page.on('pageerror',e=>errors.push(e.message.slice(0,270)));
 await page.addInitScript(()=>{
  window.proof={used:0,error:[],depth:0};
  const request=GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice=async function(...args){
    const d=await request.apply(this,args);
    d.addEventListener('uncapturederror',e=>proof.error.push(e.error.message.slice(0,180)));
    proof.used++;
    return d;
  };
  const start=GPUCommandEncoder.prototype.beginRenderPass;
  GPUCommandEncoder.prototype.beginRenderPass=function(d){
    if(d.depthStencilAttachment&&!d.colorAttachments?.length) proof.depth++;
    return start.call(this,d);
  };
 });
 await page.addInitScript(x=>{window.force703=x},label==='forced');
 await page.goto('http://127.0.0.1:'+host.address().port+'/game.html');
 for(const [i,n] of [48,91,134,166,197,239,268,299,324,360,400,435].entries()){
   const until=Date.now()+25000;
   while(samples.length<=i&&!errors.length&&Date.now()<until)await page.waitForTimeout(60);
   if(errors.length||samples.length<=i)break;
   assert.equal(samples[i][0],n);
   await page.waitForTimeout(475);
   await page.screenshot({path:'logs/'+label+'-'+n+'.png'});
   await page.evaluate(n=>window.release703=n,n);
 }
 const proof=await page.evaluate(()=>window.proof);
 await page.screenshot({path:'logs/'+label+'.png'});
 console.log(JSON.stringify({proof,errors:errors.slice(0,3),samples}));
 fs.writeFileSync('logs/'+label+'-proof.json',JSON.stringify({pck:createHash('sha256').update(files.get('/game.pck')).digest('hex'),wasm:createHash('sha256').update(files.get('/game.wasm')).digest('hex'),log,errors,proof,samples},null,2));
 assert(!errors.length && !proof.error.length && proof.used>0 && proof.depth>0);
 assert(log.some(s=>s.includes('LIGHT703 INIT mobile 36')));
 assert.deepEqual(samples.map(x=>x[0]),[48,91,134,166,197,239,268,299,324,360,400,435]);
 assert(samples.every(x=>x[1]>0));
} finally {await browser.close();host.closeAllConnections();host.close();}
