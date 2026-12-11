import assert from 'node:assert/strict';
import vm from 'node:vm';
import {installKeyboardRoute} from './keyboard-route.mjs';

function fixture() {
    const events=[], marks=[], listeners=new Map();
    const canvas={focus(){},dispatchEvent(event){events.push(event);return true;}};
    const document={hidden:false,querySelector:()=>canvas,
        addEventListener:(type,fn)=>listeners.set(type,fn),removeEventListener:type=>listeners.delete(type)};
    const context=vm.createContext({document,performance:{now:()=>performance.now(),mark:name=>marks.push(name)},
        KeyboardEvent:class {constructor(type,options){Object.assign(this,{type},options);}},setTimeout,clearTimeout});
    vm.runInContext(`(${installKeyboardRoute.toString()})()`,context);
    return {api:context.__godotKeyboardRoute,document,canvas,events,marks,listeners};
}
const action=(type,code,key)=>({at_ms:0,action:{type,code,key}});
const route=steps=>({duration_ms:0,mark_prefix:'test',steps});
const f=fixture();
const result=await f.api.run(route([action('keydown','ShiftLeft','Shift'),action('keydown','KeyW','W'),
    action('keyup','KeyW','W'),action('keyup','ShiftLeft','Shift')]));
assert.equal(f.events.length,4);assert.equal(f.events[1].shiftKey,true);assert.equal(f.events[3].shiftKey,false);
assert.equal(f.events[1].code,'KeyW');assert.equal(f.events[1].bubbles,true);assert.equal(f.events[1].repeat,false);
assert.deepEqual(f.marks,['test_begin','test_end']);assert.equal(result.events.length,6);assert.equal(f.listeners.size,0);
for(const steps of [[action('keyup','KeyW','w')],[action('keydown','KeyW','w'),action('keydown','KeyW','w')],
    [{at_ms:2,mark:'later'},{at_ms:1,mark:'earlier'}]]) {
    await assert.rejects(f.api.run(route(steps)));assert.equal(f.events.length,4);
}
await f.api.run(route([action('keydown','KeyW','w')]));
assert.equal(f.events.at(-1).type,'keyup');
const pending=f.api.run({duration_ms:10000,mark_prefix:'cancel',steps:[action('keydown','KeyW','w')]});
await new Promise(r=>setTimeout(r,5));
await assert.rejects(f.api.run(route([])),/already running/);
f.api.cancel();await assert.rejects(pending,/interrupted/);
assert.equal(f.events.at(-1).type,'keyup');assert.equal(f.listeners.size,0);
const hidden=f.api.run({duration_ms:10000,mark_prefix:'hidden',steps:[action('keydown','KeyS','s')]});
await new Promise(r=>setTimeout(r,5));f.document.hidden=true;f.listeners.get('visibilitychange')();
await assert.rejects(hidden,/interrupted/);assert.equal(f.events.at(-1).type,'keyup');
f.document.hidden=false;
await f.api.run(route([])); // A cancelled run cannot poison later runs.
console.log(JSON.stringify({passed:true,checks:['modifier state','actual input timestamps','invalid route isolation','balanced cleanup','cancellation','visibility interruption','later reuse']}));
