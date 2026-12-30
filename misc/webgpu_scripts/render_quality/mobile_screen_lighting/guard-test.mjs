import assert from 'node:assert/strict'
import fs from 'node:fs'
import {attachGodotLighting} from './godot-host.mjs'
const {validPose,validTarget,compatible}=MobileScreenLight
assert.equal(attachGodotLighting('none'),null)
const c={width:1600,height:900,format:'rgb10a2unorm',sampleCount:1,depthOrArrayLayers:1,mipLevelCount:1,usage:22}
const d={...c,format:'depth24plus-stencil8',sampleCount:4,usage:21}
const f={active:true,origin:[1,2,3],right:[1,0,0],down:[0,-1,0],forward:[0,0,-1],near:.032,far:288,
 tanHalf:[1,.6],width:c.width,height:c.height,revision:'1',tick:10,staticExceptExclusions:true,cut:false,
 eyes:1,xr:false,camera:'perspective',jittered:false,exclusions:[],budgetBytes:28800000,ambient:.3,temporal:.55,reflection:0}
assert(validTarget(f,c,d))
if(process.argv[2]){
 const raw=fs.readFileSync(process.argv[2],'utf8').split(/\r?\n/).find(r=>r.startsWith('TICKET '))
 const ticket=JSON.parse(raw.slice(7))
 assert(validPose(ticket))
 assert(validTarget(ticket,{...c,width:ticket.width,height:ticket.height},{...d,width:ticket.width,height:ticket.height}))
}
const bad=[
 {active:false},{tick:NaN},{tick:-1},{xr:true},{eyes:2},{camera:'orthographic'},{jittered:true},{jittered:undefined},
 {revision:''},{revision:3},{origin:[1,2,NaN]},{right:[0,0,1]},{right:[-1,0,0]},{near:0},{far:1},
 {width:100},{height:100},{tanHalf:[NaN,1]},{ambient:.61},{temporal:.85},{reflection:1},{reflection:2},
 {staticExceptExclusions:false},{exclusions:null},{exclusions:[[]]},{exclusions:Array(6).fill([0,0,0,1])},
 {exclusions:[[0,0,0,-1]]},{ambient:NaN},{budgetBytes:28799999},{cut:undefined},
 {reflection:.8,receiver:{materialId:'a',bounds:[0,0,1,1],height:0,tolerance:.04,roughness:.04,reach:4}},
 {reflection:.8,receiver:{materialId:'a',bounds:[0,0,1,1],height:0,tolerance:.01,roughness:.81,reach:4}}
]
for(const override of bad)assert(!validTarget({...f,...override},c,d))
for(const override of [{sampleCount:4},{format:'rgba8unorm'},{depthOrArrayLayers:2},{usage:4},{mipLevelCount:3}])assert(!validTarget(f,{...c,...override},d))
for(const override of [{sampleCount:1},{format:'depth32float'},{depthOrArrayLayers:2},{usage:16},{width:768}])assert(!validTarget(f,c,{...d,...override}))
const prev={...f,tick:9,texture:c}
assert(compatible(prev,f,c))
for(const override of [{tick:9},{tick:11},{cut:true},{revision:'2'},{origin:[2,2,3]},{forward:[1,0,0]},{near:.05},{tanHalf:[1.3,.6]},{diagnostic:true},{ambient:.2}])assert(!compatible(prev,{...f,...override},c))
assert(!compatible(prev,f,{...c}))
console.log('PASS',bad.length,'invalid settings, 10 target and 11 history rejections, missing WebGPU and valid camera')
