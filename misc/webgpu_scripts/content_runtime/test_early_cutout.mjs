import fs from 'node:fs';
import assert from 'node:assert/strict';
import {earlyCutout} from './early_cutout.mjs';
// Integration fixture for the reviewed 94-row and companion XR packs.
assert(process.argv[2], 'Pass the reviewed export folder');
const base=process.argv[2]+'/';
const pack=(name,line=1)=>JSON.parse(fs.readFileSync(base+name,'utf8').split('\n')[line]);
const app=pack('index.pipelines.pack');
const xr=pack('index.xr.pipelines.pack');
const appTrim=pack('index.pipelines.pack',2), xrTrim=pack('index.xr.pipelines.pack',2);
const enable={reviewed:true,enabled:true,immersive:false};
assert.equal(earlyCutout(app.modules[29],null),app.modules[29]);
const malformed='@fragment m_texture_normal m_alpha_scissor_threshold discard;\nm_base_uv = uv_interp;';
assert.equal(earlyCutout(malformed,enable),malformed);
const counts={edited:[],xrbypass:0,pipelines:0};
for (const [i,src] of app.modules.entries()) {
 const result=earlyCutout(src,enable);
 if(result===src)continue;
 counts.edited.push(i);
 assert.equal(earlyCutout(result,enable),result);
 assert.equal((result.match(/textureSampleBias\(m_texture_/g)||[]).length,1);
 assert.equal((result.match(/textureSampleGrad\(m_texture_/g)||[]).length,4);
 assert.match(result,/f16\(alpha_highp\) < f16\(alpha_scissor_threshold_highp\)/);
 assert(result.indexOf('dpdx(m_base_uv)')<result.indexOf('discard;'));
 assert(result.indexOf('discard;')<result.indexOf('textureSampleGrad(m_texture_normal,'));
 for(const bad of [{enabled:false},{reviewed:false},{immersive:true}])assert.equal(earlyCutout(src,{...enable,...bad}),src);
 for(const token of ['m_base_uv = uv_interp;','m_albedo_tex = textureSampleBias','alpha_highp = 1.0f;','m_metallic_tex =','m_texture_normal,','alpha = f16(alpha_highp);','if ((alpha < alpha_scissor_threshold)) {','discard;']){
  const changed=src.replace(token,'modified');assert.notEqual(changed,src);
  assert.equal(earlyCutout(changed,enable),changed);
 }
 counts.pipelines+=app.pipelines.filter(p=>p.desc.fragment?.module?.m===i).length;
}
counts.trimmed=[];
for (const [i,s] of appTrim.modules.entries()){
 const t=earlyCutout(s,enable);
 if(t===s)continue;
 counts.trimmed.push(i);
 assert.equal(earlyCutout(t,enable),t);
 assert.equal((t.match(/textureSampleBias\(m_texture_/g)||[]).length,1);
 assert.equal((t.match(/textureSampleGrad\(m_texture_/g)||[]).length,4);
 assert(t.indexOf('dpdx(main_loc2_Input)')<t.indexOf('if (v_34) {'));
 assert(t.indexOf('if (v_34) {')<t.indexOf('textureSampleGrad(m_texture_normal'));
 for(const bad of [{enabled:false},{reviewed:false},{immersive:true}])assert.equal(earlyCutout(s,{...enable,...bad}),s);
 for(const token of ['let v_9 = textureSampleBias','m_texture_metallic,','if (v_34) {','if (!(v_34)) {','discard;']){
  const changed=s.replace(token,'modified');assert.notEqual(changed,s);
  assert.equal(earlyCutout(changed,enable),changed);
 }
}
assert.deepEqual(counts.trimmed,[30,32,34,36,74,78,126,130]);
counts.trimPipelines=appTrim.pipelines.filter(p=>counts.trimmed.includes(p?.fragment?.m)).length;
assert.equal(counts.trimPipelines,14);
for (const s of [...xr.modules,...xrTrim.modules]){assert.equal(earlyCutout(s,{...enable,immersive:true}),s);counts.xrbypass++;}
assert.deepEqual(counts.edited,[29]);assert.equal(counts.pipelines,20);
console.log('PASS strict standard cutout selection, disabled paths and gradients',JSON.stringify(counts));
