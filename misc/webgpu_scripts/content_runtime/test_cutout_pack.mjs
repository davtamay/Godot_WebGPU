import fs from 'node:fs';
import assert from 'node:assert/strict';
import {cutoutPack} from './cutout_pack.mjs';
import {earlyCutout} from './early_cutout.mjs';

assert(process.argv[2], 'Pass the reviewed export folder');
const root=process.argv[2];
const read=f=>fs.readFileSync(root+'/'+f,'utf8');
const raw=read('index.pipelines.pack');
const xr=read('index.xr.pipelines.pack');
const gate={enabled:true,immersive:false,reviewed:true};
const s=cutoutPack(raw,gate);
assert.notEqual(s,raw);
assert.equal(cutoutPack(raw),raw);
assert.equal(cutoutPack(s,gate),s);
for (const bad of [{enabled:false},{immersive:true},{reviewed:false},{immersive:null},{reviewed:undefined}]){
    for(const input of [raw,xr])assert.equal(cutoutPack(input,{...gate,...bad}),input);
}
for (const input of [null,raw.slice(0,-1),raw+'\n{}','{}\n{}\n{}','a\nb','',undefined])
    assert.equal(cutoutPack(input,gate),input);
const lines=raw.split('\n'),[header,base,trim]=lines.map(x=>JSON.parse(x));
const specialized=s.split('\n'),out=JSON.parse(specialized[2]);
assert.deepEqual(specialized.slice(0,2),lines.slice(0,2));
assert.deepEqual(out.pipelines,trim.pipelines);
const changes=[];
for(const [i,m] of trim.modules.entries()){
    if(m===out.modules[i])continue;
    changes.push(i);
    assert.equal(out.modules[i],earlyCutout(m,gate));
}
assert.deepEqual(changes,[30,32,34,36,74,78,126,130]);
assert.equal(cutoutPack(raw+'\n',gate),s+'\n');
assert.equal(cutoutPack(raw.replaceAll('\n','\r\n'),gate),s.replaceAll('\n','\r\n'));
const convert=()=>[header,base,trim].map(x=>JSON.stringify(x)).join('\n');
const victim=trim.pipelines.findIndex(x=>x?.fragment?.m===30);
const original=trim.pipelines[victim];
trim.pipelines[victim]={...original,fragment:{m:30,entryPoint:'other'}};
const unsuitable=JSON.parse(cutoutPack(convert(),gate).split('\n')[2]);
assert.equal(unsuitable.modules[30],trim.modules[30]);
trim.pipelines[victim]={...original,vertex:{m:30,entryPoint:'main'}};
const shared=JSON.parse(cutoutPack(convert(),gate).split('\n')[2]);
assert.equal(shared.modules[30],trim.modules[30]);
trim.pipelines[victim]={...original,fragment:{m:300000,entryPoint:'main'}};
assert.equal(cutoutPack(convert(),gate),convert());
trim.pipelines[victim]=original;
base.modules[29]='not a reviewed module';
assert.equal(cutoutPack(convert(),gate),convert());
if (process.argv[3])assert.equal(s,fs.readFileSync(process.argv[3]+'/index.pipelines.pack','utf8'));
console.log('PASS specialized-only export, lookup identity and fail-closed tests',changes);
