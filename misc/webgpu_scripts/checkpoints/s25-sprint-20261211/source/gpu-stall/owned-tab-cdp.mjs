import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
let androidConfig;
export function configureOwnedAndroidTab(config){androidConfig=config;}
const quote=value=>"'"+String(value).replaceAll("'","'\\''")+"'";

// Attach only to the target this capture creates. Do not auto-attach to or
// initialize existing Android tabs, whose suspended renderers may not respond.
class OwnedConnection {
    constructor(ws) { this.ws=ws; this.next=0; this.pending=new Map(); this.pages=new Map();
        ws.addEventListener('message',event=>{
            const message=JSON.parse(event.data);
            if(message.id){const pending=this.pending.get(message.id);if(!pending)return;
                this.pending.delete(message.id);clearTimeout(pending.timer);
                if(message.error)pending.reject(new Error(JSON.stringify(message.error)));else pending.resolve(message.result);
            }else this.pages.get(message.sessionId)?.event(message);
        });
        ws.addEventListener('close',()=>{for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new Error('CDP closed'));}this.pending.clear();});
    }
    send(method,params={},sessionId){return new Promise((resolve,reject)=>{
        const id=++this.next;const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error('CDP timeout: '+method));},45000);
        this.pending.set(id,{resolve,reject,timer});this.ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));
    });}
    contexts(){return [{newPage:async()=>{
        if(!androidConfig)throw new Error('Android foreground-tab config required');
        const marker='codex-s25-capture-'+Date.now();
        const filename='__'+marker+'.html';
        const localPath='C:/ws/xr/testbed/lightcost_scene/'+filename;
        fs.writeFileSync(localPath,'<!doctype html><title>S25 diagnostic capture</title><body style="background:#111;color:white">Preparing S25 capture</body>');
        const url='https://ws-01.tail95ea1d.ts.net:48005/'+filename;
        let targetId;
        try{
            const args=['adb','-s',androidConfig.serial,'shell','am','start','-a','android.intent.action.VIEW','-d',url,'-p','com.android.chrome','--ez','create_new_tab','true'];
            execFileSync(androidConfig.ssh,['-F',androidConfig.ssh_config,androidConfig.host,args.map(quote).join(' ')],{encoding:'utf8',windowsHide:true,timeout:20000});
            for(let i=0;i<30;i++){
                const {targetInfos}=await this.send('Target.getTargets');
                const target=targetInfos.find(t=>t.type==='page'&&t.url===url);
                if(target){targetId=target.targetId;break;}
                await new Promise(resolve=>setTimeout(resolve,250));
            }
            if(!targetId)throw new Error('Native Android capture tab not found');
        }finally{fs.unlinkSync(localPath);}
        this.ownedTarget=targetId;
        const {sessionId}=await this.send('Target.attachToTarget',{targetId,flatten:true});
        const page=new OwnedPage(this,targetId,sessionId);this.pages.set(sessionId,page);
        await page.send('Page.enable');await page.send('Runtime.enable');
        return page;
    }}];}
    async close(){this.ws.close();}
}
class OwnedPage extends EventEmitter {
    constructor(connection,targetId,sessionId){super();Object.assign(this,{connection,targetId,sessionId,timeout:180000});
        this.keyboard={press:async key=>{if(key!=='Enter')throw new Error('Unsupported capture key');
            await this.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13});
            await this.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13});
        }};
    }
    send(method,params){return this.connection.send(method,params,this.sessionId);}
    event(message){const p=message.params;
        if(message.method==='Runtime.consoleAPICalled')this.emit('console',{type:()=>p.type,text:()=>p.args.map(a=>a.value===undefined?a.description??'':typeof a.value==='string'?a.value:JSON.stringify(a.value)).join(' ')});
        if(message.method==='Runtime.exceptionThrown')this.emit('pageerror',p.exceptionDetails.exception?.description||p.exceptionDetails.text);
    }
    setDefaultTimeout(ms){this.timeout=ms;}
    async bringToFront(){await this.connection.send('Target.activateTarget',{targetId:this.targetId});await this.send('Page.bringToFront');}
    async addInitScript(script){await this.send('Page.addScriptToEvaluateOnNewDocument',{source:typeof script==='function'?`(${script.toString()})()`:script.content});}
    async evaluate(fn,arg){const expression=typeof fn==='function'?`(${fn.toString()})(${arg===undefined?'undefined':JSON.stringify(arg)})`:fn;
        const result=await this.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,userGesture:false});
        if(result.exceptionDetails)throw new Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);
        return result.result.value;
    }
    async waitForFunction(fn){const deadline=Date.now()+this.timeout;while(Date.now()<deadline){
        if(await this.evaluate(fn))return;await new Promise(resolve=>setTimeout(resolve,250));
    }throw new Error('Page wait condition timed out');}
    async goto(url){const result=await this.send('Page.navigate',{url});if(result.errorText)throw new Error(result.errorText);
        await this.waitForFunction(`location.href===${JSON.stringify(url)} && ['interactive','complete'].includes(document.readyState)`);}
    locator(selector){return {focus:()=>this.evaluate(s=>document.querySelector(s).focus(),selector)};}
    async screenshot(options){const result=await this.send('Page.captureScreenshot',{format:options.type,quality:options.quality});fs.writeFileSync(options.path,Buffer.from(result.data,'base64'));}
    async close(){await this.connection.send('Target.closeTarget',{targetId:this.targetId});}
}
export const chromium={connectOverCDP:async endpoint=>{
    const ws=new WebSocket(endpoint);await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{ws.close();reject(new Error('CDP connection timeout'));},15000);
        ws.addEventListener('open',()=>{clearTimeout(timer);resolve();},{once:true});
        ws.addEventListener('error',()=>{clearTimeout(timer);reject(new Error('CDP socket failed'));},{once:true});
    });return new OwnedConnection(ws);
}};
