import {installCommandProfile} from './profile-commands.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {gunzipSync} from 'node:zlib';
import {AndroidBrowserSession, bounded} from './android-browser-session.mjs';
import {installFramePacingProfile} from 'file:///C:/ws/xr/engine/Godot_WebGPU/misc/webgpu_scripts/profile-frame-pacing.mjs';
import {installKeyboardRoute} from 'file:///C:/ws/xr/engine/Godot_WebGPU/misc/webgpu_scripts/keyboard-route.mjs';
import {installRenderPassProfile} from 'file:///C:/ws/xr/engine/Godot_WebGPU/misc/webgpu_scripts/profile-render-passes.mjs';

import {summarizeFramePacing} from 'file:///C:/ws/xr/engine/Godot_WebGPU/misc/webgpu_scripts/summarize-frame-pacing.mjs';
const config=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
if(config.close_before_download)assert.equal(config.runs.length,1,'Early tab closure uses one capture per process');
assert.ok(!fs.existsSync(config.output));fs.mkdirSync(config.output,{recursive:true});
const output=config.output, report={config,passed:false,runs:[],cleanup_errors:[]};
const save=()=>fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(report,null,2));
const device=new AndroidBrowserSession(config.device,save);report.device=device.report;
import {chromium,configureOwnedAndroidTab} from './owned-tab-cdp.mjs';
configureOwnedAndroidTab(config.device);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const quote=v=>"'"+String(v).replaceAll("'","'\\''")+"'";
const adb=(args,options={})=>execFileSync(device.ssh,[...device.sshArgs,config.device.host,['adb','-s',config.device.serial,...args].map(quote).join(' ')],{windowsHide:true,encoding:'utf8',timeout:45000,maxBuffer:128*1024*1024,...options});
const health=()=>{const state=device.adb('shell','dumpsys battery; dumpsys thermalservice');return {at:Date.now(),battery_c:Number(state.match(/temperature: (\d+)/)?.[1])/10,thermal_status:Number(state.match(/Thermal Status: (\d+)/)?.[1]),charging:/^\s*(AC|USB|Wireless|Dock) powered: true/m.test(state)};};
let page,current,trace,fixed=false,stop=false;
process.on('SIGINT',()=>{stop=true;});process.on('SIGTERM',()=>{stop=true;});
const check=()=>{assert.ok(!stop&&!fs.existsSync(path.join(output,'STOP')),'Stopped by request');assert.deepEqual(current?.errors||[],[]);};
async function cool(maximum,minimum=30000){
    const started=Date.now();
    do{check();const state=health();current.cooldown.push(state);save();console.log(JSON.stringify({stage:'cooldown',label:current.label,...state}));
        if(Date.now()-started>=minimum&&(!config.require_unplugged||!state.charging)&&state.battery_c<=maximum&&state.thermal_status<=(config.max_thermal_status??1))return;
        assert.ok(Date.now()-started<600000,'Device did not meet predeclared cooling gate');await sleep(15000);
    }while(true);
}
async function stopTrace(run){
    if(!trace)return;
    const name=trace;
    adb(['shell','perfetto','--attach='+name,'--stop']);trace=null;
    run.trace=name+'.pftrace';run.trace_stopped=true;save();
    if(config.close_before_download&&page){
        await bounded(page.close(),10000,'Close owned capture tab before download');
        page=null;device.page=null;run.tab_closed_before_download=true;save();
    }
    await new Promise((resolve,reject)=>{
        const child=spawn('python',[path.join(import.meta.dirname,'retrieve-trace.py'),output],{windowsHide:true,stdio:'inherit'});
        child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(new Error('Trace retrieval failed: '+code)));
    });
    run.trace_bytes=fs.statSync(path.join(output,run.trace)).size;
}
try{
    page=await device.open(chromium);page.setDefaultTimeout(180000);
    report.gpu_trace_categories=(await page.connection.send('Tracing.getCategories')).categories.filter(c=>/dawn|webgpu/.test(c));save();
    page.on('pageerror',e=>current?.errors.push(String(e)));
    page.on('console',m=>{
        if(!current)return;const text=m.text();
        fs.appendFileSync(path.join(output,'console-'+current.index+'.jsonl'),JSON.stringify({at:Date.now(),text})+'\n');
        if(m.type()==='error'||/GPUValidationError|Invalid CommandBuffer|device was lost|SCRIPT ERROR|^ERROR:/.test(text))current.errors.push(text);
        if(text.startsWith('STORMBREAK_STATUS '))current.status.push(JSON.parse(text.slice(18)));
        if(text.startsWith('STORMBREAK_EVENT '))current.events.push(JSON.parse(text.slice(17)));
        if(text.startsWith('STORMBREAK_READY '))current.metadata=JSON.parse(text.slice(17));
        if(text.startsWith('ENGINE_STREAM_WORLD '))current.world=JSON.parse(text.slice(20));
        if(text.startsWith('ENGINE_RESIDENCY ')){const event=JSON.parse(text.slice(17));if(event.event==='released')(current.retired??=[]).push({at:Date.now(),id:event.id});}
        if(text.startsWith('WGPUBUNDLE_EPOCH ')){(current.bundle_epochs??=[]).push(text);if(text.includes('diagnostic=references-v2'))current.native_identity='references-v2';}
    });
    await page.addInitScript({content:`if (typeof GPUCanvasContext !== 'undefined' && typeof GPUQueue !== 'undefined') (${installFramePacingProfile.toString()})({track_queue:true,capacity:12000,mark_prefixes:['INPUT_ROUTE_'],console_prefixes:['ENGINE_BENCHMARK_PHASE ','STORMBREAK_EVENT ']});`});
    await page.addInitScript(installKeyboardRoute);
    await page.addInitScript(installCommandProfile);
    if(config.pass_samples)await page.addInitScript(installRenderPassProfile);
    await page.addInitScript(()=>{
        if(!globalThis.GPUDevice)return;
        window.__routeMetadata={targets:[],visibility:[]};
        const original=GPUDevice.prototype.createTexture;
        GPUDevice.prototype.createTexture=function(d){const t=original.call(this,d);if(t.format==='rgba16float'&&t.width>250&&t.height>250){const key=[t.width,t.height,t.sampleCount,t.format].join(':');if(!window.__routeMetadata.targets.includes(key))window.__routeMetadata.targets.push(key);}return t;};
        document.addEventListener('visibilitychange',()=>window.__routeMetadata.visibility.push({at:performance.now(),hidden:document.hidden}));
    });
    for(const [index,entry] of config.runs.entries()){
        current={scope:'Diagnostic with thermal status recorded; not an uninstrumented performance acceptance run',index,label:entry.label,url:entry.url,errors:[],events:[],status:[],cooldown:[]};report.runs.push(current);save();
        await cool(config.max_start_c,0);
        console.log(JSON.stringify({stage:'loading',url:entry.url,endpoint:device.endpoint,target:page.targetId}));
        await page.goto(entry.url,{waitUntil:'domcontentloaded'});
        await page.bringToFront();
        fs.writeFileSync(path.join(output,'native-loading.png'),adb(['exec-out','screencap','-p'],{encoding:null}));
        await page.waitForFunction(()=>!!document.querySelector('canvas')&&window.__godotWebGPUCompilesPending===0&&!document.getElementById('status')&&!document.getElementById('godot-webgpu-preparing')&&window.__godotWebGPUPackPending===0);
        current.layout=await page.evaluate(()=>({width:innerWidth,height:innerHeight,screen:[screen.width,screen.height],dpr:devicePixelRatio,canvas:[document.querySelector('canvas').width,document.querySelector('canvas').height],hidden:document.hidden}));
        assert.ok(!current.layout.hidden&&current.layout.width>0&&current.layout.height>0);
        assert.equal(current.metadata.msaa,4);assert.equal(current.metadata.profile.multiplier,4);assert.equal(current.metadata.quality,'high');
        await page.bringToFront();
        await page.locator('canvas').focus();
        await page.evaluate(()=>{
            const canvas=document.querySelector('canvas');
            canvas.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true,cancelable:true}));
        });
        await sleep(150);
        await page.evaluate(()=>document.querySelector('canvas').dispatchEvent(new KeyboardEvent('keyup',{key:'Enter',code:'Enter',bubbles:true,cancelable:true})));
        let deadline=Date.now()+120000;
        while(!current.events.some(e=>e.event==='mission_start')||!current.world?.view?.ready||current.world.preparing!==0){check();assert.ok(Date.now()<deadline,'Manual mission/world preparation deadline');await sleep(250);}
        if(config.required_native_identity)assert.equal(current.native_identity,config.required_native_identity,'Loaded native build identity must match');
        await cool(config.max_loaded_c,0);
        if(config.fixed_performance){fixed=true;device.adb('shell','cmd','power','set-fixed-performance-mode-enabled','true');}
        trace='sprint-'+Date.now()+'-'+index;
        current.trace=trace+'.pftrace';save();
        current.before=current.cooldown.at(-1);
        adb(['shell','-T','perfetto --txt -c - --detach='+trace+' -o /data/misc/perfetto-traces/'+trace+'.pftrace'],{input:fs.readFileSync(config.perfetto_config,'utf8')});
        await sleep(500);assert.ok(current.before.thermal_status<=1);if(config.require_unplugged)assert.equal(current.before.charging,false);
        console.log(JSON.stringify({stage:'route',label:current.label,health:current.before}));
        current.route=await bounded(page.evaluate(async ({route,pass_samples})=>{
            window.__routeMetadata.visibility=[];window.__routeMetadata.trusted_inputs=[];
            const observe=e=>{if(e.isTrusted)window.__routeMetadata.trusted_inputs.push({type:e.type,at:performance.now()});};
            window.addEventListener('pointerdown',observe,{capture:true});window.addEventListener('keydown',observe,{capture:true});
            window.__godotFramePacingProfile.start();window.__commandProfile.start();
            const sampleTimers=(pass_samples||[]).map(at=>setTimeout(()=>window.__godotRenderPassProfile.capture('route-'+at,4),at));
            let input,profile;
            try{input=await window.__godotKeyboardRoute.run(route);}
            finally{sampleTimers.forEach(clearTimeout);profile=await window.__godotFramePacingProfile.finish(2000);}
            return {input,profile,commands:window.__commandProfile.stop(),metadata:window.__routeMetadata,driver:window.__godotWebGPUPerf,hidden:document.hidden,...(pass_samples?{passes:window.__godotRenderPassProfile}:{})};
        },{route:config.input_route,pass_samples:config.pass_samples}),45000,'Input route');
        fs.writeFileSync(path.join(output,'command-trace.json'),JSON.stringify(current.route.commands));
        fs.writeFileSync(path.join(output,'frame-trace.json'),JSON.stringify(current.route.profile));
        fs.writeFileSync(path.join(output,'frame-summary.json'),JSON.stringify(summarizeFramePacing(current.route.profile),null,2));
        save();
        current.after=health();
        if(fixed){device.adb('shell','cmd','power','set-fixed-performance-mode-enabled','false');fixed=false;}
        check();
        current.after_layout=await page.evaluate(()=>({width:innerWidth,height:innerHeight,canvas:[document.querySelector('canvas').width,document.querySelector('canvas').height]}));
        await page.screenshot({path:path.join(output,'route-'+index+'.jpg'),type:'jpeg',quality:70});
        assert.deepEqual(current.route.metadata.trusted_inputs,[],'Manual input invalidates controlled route');
        assert.ok(current.status.some(s=>s.position[2]<-30),'Forward sprint did not reach the laboratory');
        if(config.route_kind==='extraction'){
            assert.ok(current.events.some(e=>e.event==='crew_rallied'),'Crew interaction must succeed');
            assert.ok(current.status.some(s=>s.stage===2&&Math.abs(s.position[2]+88)<5),'Must reach extraction');
            assert.ok(current.retired?.some(r=>r.id.startsWith('lab_')),'Must exercise laboratory retirement');
        }else if(config.route_kind==='laboratory')assert.ok(current.events.some(e=>e.event==='crew_rallied'),'Laboratory interactions must succeed');
        else assert.ok(Math.abs(current.status.at(-1).position[2]-7)<3,'Return route did not reach its starting position');
        if(config.pass_samples){assert.deepEqual(current.route.passes.errors,[]);assert.equal(current.route.passes.inFlight,0);assert.equal(current.route.passes.results.length,config.pass_samples.length*4);}
        assert.ok(current.status.every(s=>s.content_wait_seconds===0),'Content stalled during controlled rendering route');
        current.thermal_warning=current.after.thermal_status!==0?'Thermal throttling observed; diagnostic only':null;
        assert.equal(current.route.hidden,false);
        assert.ok(current.route.profile.rows.length>0,'Frame profiler must contain evidence');assert.deepEqual(current.route.metadata.visibility,[]);
        current.maximum_input_lateness_ms=Math.max(...current.route.input.events.filter(e=>e.requested_at_ms!==undefined).map(e=>e.at_ms-e.requested_at_ms));
        current.input_timing_warning=current.maximum_input_lateness_ms>50?'Input scheduling delayed by long tasks; not a fixed-tick replay':null;
        assert.deepEqual(current.after_layout.canvas,current.layout.canvas);
        await stopTrace(current);
        current.passed=true;save();console.log(JSON.stringify({stage:'complete',label:current.label,trace:current.trace,before:current.before,after:current.after}));
    }
    report.passed=true;
}catch(e){report.failure=String(e);console.error(e);process.exitCode=1;}
finally{
    if(trace)try{await stopTrace(current);}catch(e){report.cleanup_errors.push('trace: '+e);}
    if(fixed)try{device.adb('shell','cmd','power','set-fixed-performance-mode-enabled','false');}catch(e){report.cleanup_errors.push('fixed mode: '+e);}
    save();await device.close();
    if(device.report.cleanup_errors.length||report.cleanup_errors.length){report.passed=false;process.exitCode=1;}
    save();console.log(JSON.stringify({passed:report.passed,failure:report.failure,display_settings_policy:device.report.display_settings_policy}));
}
