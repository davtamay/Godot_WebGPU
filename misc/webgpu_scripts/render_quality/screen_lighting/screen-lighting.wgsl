// Linear scene color, positive view depth in meters, normals in right/down/forward
// view axes with perceptual roughness in w. Velocity is previous UV minus current
// UV, previous predicted depth in z and reactive/disocclusion weight in w.
struct Params {
    dimensions: vec2f, tanHalf: vec2f,
    center: vec2f, aoRadius: f32, aoStrength: f32,
    reach: f32, reflection: f32, history: f32, relativeTolerance: f32,
}
@group(0) @binding(0) var<uniform> cfg: Params;
@group(0) @binding(1) var color: texture_2d<f32>;
@group(0) @binding(2) var zbuf: texture_2d<f32>;
@group(0) @binding(3) var surface: texture_2d<f32>;
@group(0) @binding(4) var motion: texture_2d<f32>;
@group(0) @binding(5) var previous: texture_2d<f32>;
@group(0) @binding(6) var geometry: texture_2d<f32>;
@group(0) @binding(7) var result: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var gHistory: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var debug: texture_storage_2d<rgba8unorm, write>;
fn inside(p:vec2i)->bool{return all(p>=vec2i(0)) && all(p<vec2i(cfg.dimensions));}
fn pos(p:vec2i,d:f32)->vec3f{
 let uv=(vec2f(p)+.5)/cfg.dimensions;
 return vec3f((uv-cfg.center)*2.*cfg.tanHalf,1.)*d;
}
fn validDepth(z:f32)->bool{return z>.001 && z<10000.;}
const rays=array<vec2i,8>(vec2i(1,0),vec2i(-1,0),vec2i(0,-1),vec2i(0,1),
 vec2i(1,1),vec2i(-1,1),vec2i(1,-1),vec2i(-1,-1));
fn ambient(p:vec2i,v:vec3f,n:vec3f)->f32 {
 let r=clamp(cfg.aoRadius*cfg.dimensions.y/(2.*v.z*cfg.tanHalf.y),2.,32.);
 var occ=0.;
 for(var i=0;i<8;i++){
  let q=p+rays[i]*max(1,i32(r*select(.5,.23,i>=4)));
  if(!inside(q)){continue;}
  let z=textureLoad(zbuf,q,0).r;
  if(!validDepth(z)){continue;}
  let delta=pos(q,z)-v;
  let d=length(delta);
  occ+=max(0.,dot(n,delta)/max(.0001,d)-.08)*max(0.,1.-d/cfg.aoRadius);
 }
 return clamp(occ*.125*cfg.aoStrength,0.,.2);
}
fn specular(v:vec3f,n:vec3f,rough:f32)->vec4f{
 let dir=reflect(normalize(v),n);
 // Forward rays only. Missing data, edge or rough surface keeps authored lighting.
 if(dir.z<=.04 || rough>=.50 || cfg.reflection<=0.){return vec4f(0);}
 let origin=v+n*.01;
 var prior=false;
 for(var i=1;i<=24;i++){
  var u=f32(i)/24.;
  let point=origin+dir*(cfg.reach*u*u+.02);
  let uv=point.xy/(2.*point.z*cfg.tanHalf)+cfg.center;
  let border=min(min(uv.x,uv.y),min(1.-uv.x,1.-uv.y));
  if(border<=.005){break;}
  var q=vec2i(uv*cfg.dimensions);
  var scene=textureLoad(zbuf,q,0).r;
  if(!validDepth(scene)){prior=false;continue;}
  var gap=point.z-scene;
  if(prior && gap>=0.){
   // Refine the bracket before testing hit thickness on steep surfaces.
   var low=f32(i-1)/24.;
   for(var j=0;j<6;j++){
    let mid=(low+u)*.5;
    let trial=origin+dir*(cfg.reach*mid*mid+.02);
    let cell=vec2i((trial.xy/(2.*trial.z*cfg.tanHalf)+cfg.center)*cfg.dimensions);
    let dz=textureLoad(zbuf,cell,0).r;
    if(validDepth(dz)&&trial.z>=dz){u=mid;q=cell;scene=dz;gap=trial.z-dz;}else{low=mid;}
   }
   if(gap>min(.12,.012*scene+.025)){break;}
   let hit=textureLoad(surface,q,0).xyz;
   if(!(dot(hit,-dir)>.1)){break;}
   let fade=smoothstep(.005,.09,border)*(1.-u*u)*(1.-smoothstep(.08,.50,rough));
   let fresnel=.04+.96*pow(1.-clamp(dot(-normalize(v),n),0.,1.),5.);
   let radiance=textureLoad(color,q,0).rgb;
   if(all(abs(radiance)<vec3f(65504.))){return vec4f(radiance,min(.35,fade*fresnel*cfg.reflection));}
   break;
  }
  prior=gap<0.;
 }
 return vec4f(0.);
}
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id:vec3u){
 let p=vec2i(id.xy);
 if(!inside(p)){return;}
 let src=textureLoad(color,p,0);
 let z=textureLoad(zbuf,p,0).r;
 let raw=textureLoad(surface,p,0);
 let len=length(raw.xyz);
 let n=raw.xyz/max(.0001,len);
 let v=pos(p,z);
 if(!(validDepth(z) && len>.9 && len<1.1 && raw.w>=0. && raw.w<=1. &&
     dot(n,-v)>0. && all(abs(src)<vec4f(65504.)))){
  textureStore(result,p,src);textureStore(gHistory,p,vec4f(0));textureStore(debug,p,vec4f(0));return;
 }
 var occlusion=0.;
 if(cfg.aoStrength>0.){occlusion=ambient(p,v,n);}
 let hit=specular(v,n,raw.w);
 let lit=mix(src.rgb*(1.-occlusion),hit.rgb,hit.w);
 var filtered=lit;
 var weight=0.;
 let mv=textureLoad(motion,p,0);
 let prev=(vec2f(p)+.5)/cfg.dimensions+mv.xy;
 if(cfg.history>0. && validDepth(mv.z) && mv.w>=0. && mv.w<1. &&
    all(prev>=vec2f(0)) && all(prev<vec2f(1)) && all(abs(mv.xy)<vec2f(.25))){
  let q=vec2i(prev*cfg.dimensions);
  let old=textureLoad(geometry,q,0);
  if(validDepth(old.w) && abs(old.w-mv.z)<max(.001,cfg.relativeTolerance*mv.z) && dot(old.xyz,n)>.96){
   let hist=textureLoad(previous,q,0).rgb;
   var lo=lit;var hi=lit;
   for(var i=0;i<8;i++){
    let j=p+rays[i];
    if(!inside(j)){continue;}
    let dz=abs(textureLoad(zbuf,j,0).r-z);
    let adj=textureLoad(surface,j,0);
    if(!(dz<cfg.relativeTolerance*z && dot(adj.xyz,n)>.96 && abs(adj.w-raw.w)<.1)){continue;}
    let c=textureLoad(color,j,0).rgb;
    lo=min(lo,c);hi=max(hi,c);
   }
   if(all(abs(hist)<vec3f(65504.))){
    weight=cfg.history*(1.-mv.w)*max(0.,1.-length(mv.xy)*4.);
    filtered=mix(lit,clamp(hist,lo,hi),weight);
   }
  }
 }
 textureStore(result,p,vec4f(filtered,src.a));
 textureStore(gHistory,p,vec4f(n,z));
 textureStore(debug,p,vec4f(occlusion,hit.w,weight,1.));
}
