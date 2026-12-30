import {readFileSync as read} from 'node:fs';
import assert from 'node:assert/strict';
import {shareArmReads} from './arm_pack.mjs';
const root=process.argv[2]||'../vix/game667lodcanopy';
const base=read(root+'/index.pipelines.pack','utf8');
const xr=read(root+'/index.xr.pipelines.pack','utf8');
const gate={enabled:true,immutable:true,allViewsIdentical:true,immersive:false};
const result=shareArmReads(base,gate);
assert.notEqual(result,base);
assert.equal(shareArmReads(result,gate),result);
for(const opt of [null,undefined,{}, ...Object.keys(gate).map(k=>({...gate,[k]:!gate[k]}))]){
 for(const src of [base,xr])assert.equal(shareArmReads(src,opt),src);
}
for(const src of [null,'{}','[]\n[]\n[]',base.slice(1),base+'\nunknown',base.slice(0,-2)])assert.equal(shareArmReads(src,gate),src);
const old=base.split('\n'),after=result.split('\n');
assert.deepEqual(old.slice(0,2),after.slice(0,2));
const [h,b,t]=old.map(s=>JSON.parse(s)), out=JSON.parse(after[2]);
assert.deepEqual(out.pipelines,t.pipelines);
assert.equal(out.modules.length,t.modules.length);
const changed=[];
for(const [i,s] of t.modules.entries()){
 const q=out.modules[i];if(q===s)continue;
 changed.push(i);
 assert.equal((s.match(/textureSampleBias\(m_texture_/g)||[]).length,5);
 assert.equal((q.match(/textureSampleBias\(m_texture_/g)||[]).length,3);
 assert.equal((q.match(/gd_arm_texel/g)||[]).length,4);
 // Reconstruct the original body, including channel selections and rounding.
 const read=q.match(/  let gd_arm_texel = (textureSampleBias\(m_texture_metallic,[^;]*\));\r?\n/);
 assert(read);
 let recon=q.replace(read[0],'');
 for(const k of ['metallic','roughness','ambient_occlusion'])recon=recon.replace('gd_arm_texel',read[1].replace('metallic',k));
 assert.equal(recon,s);
}
assert.deepEqual(changed,[30,32,34,36,74,78,126,130]);
const affected=t.pipelines.filter(v=>changed.includes(v?.fragment?.m)).length;
assert.equal(affected,14);
const convert=()=>[h,b,t].map(x=>JSON.stringify(x)).join('\n');
const reduced=()=>JSON.parse(shareArmReads(convert(),gate).split('\n')[2]);
const original=t.modules[30];
for(const token of ['m_texture_metallic,','m_texture_roughness,','m_texture_ambient_occlusion,','main_loc2_Input, v_8','@binding(3u) var m_texture_roughness','discard;']){
 t.modules[30]=original.replace(token,'bad');
 assert.notEqual(t.modules[30],original);
 assert.equal(reduced().modules[30],t.modules[30]);
}
t.modules[30]=original;
const j=t.pipelines.findIndex(p=>p?.fragment?.m===30);
t.pipelines[j].vertex.m=30;
assert.equal(reduced().modules[30],original);
if(process.argv[3])assert.equal(result,read(process.argv[3]+'/index.pipelines.pack','utf8'));
console.log('PASS reviewed ARM trim only, exact inverse for every edit, unsupported layouts, denied aliases and XR fallback',changed.length,affected);
