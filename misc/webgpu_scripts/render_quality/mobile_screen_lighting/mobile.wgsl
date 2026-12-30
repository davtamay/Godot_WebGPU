// Pre-tonemap, resolved Mobile color and simultaneous reverse-Z MSAA depth.
// View axes are right, down, forward. Coordinates and lengths are in metres.
struct View {
 origin: vec4f, right: vec4f, down: vec4f, forward: vec4f,
}
struct Frame {
 now: View, prev: View,
 lens: vec4f,           // tan half angles, near, far
 strength: vec4f,       // contact, temporal, reflection, signal
 receiver: vec4f,       // authored horizontal rectangle min/max x,z
 material: vec4f,       // height, tolerance, roughness, trace reach
 actors: array<vec4f,5>, // centre.xyz and conservative exclusion radius
}
@group(0) @binding(0) var<uniform> cfg:Frame;
@group(0) @binding(1) var color:texture_2d<f32>;
@group(0) @binding(2) var depth:texture_depth_multisampled_2d;
@group(0) @binding(3) var hist:texture_2d<f32>;
struct Output { @location(0) color:vec4f, @location(1) history:vec4f }
@vertex fn vs(@builtin(vertex_index) id:u32) -> @builtin(position) vec4f{
 let p=vec2f(f32((id<<1u)&2u),f32(id&2u));
 return vec4f(2.*p-1.,0.,1.);
}
fn linear_z(d:f32)->f32{return cfg.lens.z*cfg.lens.w/(cfg.lens.z+d*(cfg.lens.w-cfg.lens.z));}
fn view_pos(p:vec2i,z:f32,sz:vec2f)->vec3f{
 let xy=(2.*(vec2f(p)+.5)/sz-1.)*cfg.lens.xy;
 return vec3f(xy,1.)*z;
}
fn world(v:vec3f)->vec3f{return cfg.now.origin.xyz+v.x*cfg.now.right.xyz+v.y*cfg.now.down.xyz+v.z*cfg.now.forward.xyz;}
fn project(v:vec3f)->vec2f{return .5+.5*v.xy/(cfg.lens.xy*v.z);}
fn into(v:vec3f,b:View)->vec3f{return vec3f(dot(v,b.right.xyz),dot(v,b.down.xyz),dot(v,b.forward.xyz));}
fn inside(p:vec2i,sz:vec2f)->bool{return all(p>=vec2i(0))&&all(p<vec2i(sz));}
fn z_at(p:vec2i)->f32{return linear_z(textureLoad(depth,p,0));}
fn protected_actor(w:vec3f)->bool{
 for(var i=0;i<5;i++){
  let a=cfg.actors[i];
  if(a.w>0. && distance(a.xyz,w)<a.w){return true;}
 }
 return false;
}
const dirs=array<vec2i,8>(vec2i(1,0),vec2i(-1,0),vec2i(0,1),vec2i(0,-1),
 vec2i(-1,1),vec2i(1,1),vec2i(-1,-1),vec2i(1,-1));
fn visibility(p:vec2i,v:vec3f,n:vec3f,sz:vec2f)->f32{
 // A bounded horizon estimator. Do not cross large gaps or touch the sky.
 var sum=0.;
 let radius=clamp(.12*sz.y/(cfg.lens.y*v.z),1.,24.);
 for(var i=0;i<8;i++){
  let q=p+dirs[i]*max(1,i32(radius*select(.55,.2,i>=4)));
  if(!inside(q,sz)){continue;}
  let t=z_at(q);
  let d=view_pos(q,t,sz)-v;
  let length_m=length(d);
  if(length_m<.001||length_m>.25){continue;}
  sum+=max(0.,dot(n,d)/length_m-.13)*max(0.,1.-length_m*4.);
 }
 return min(.075,sum*.125*cfg.strength.x)*(1.-smoothstep(4.,10.,v.z));
}
fn reflect_hit(v:vec3f,sz:vec2f)->vec4f{
 let n=into(vec3f(0,1,0),cfg.now);
 let dir=reflect(normalize(v),n);
 if(dir.z<.06){return vec4f(0);}
 let start=v+n*.01;
 var prior=false;
 for(var i=1;i<=24;i++){
  var u=f32(i)/24.;
  let point=start+dir*(cfg.material.w*u*u+.02);
  let uv=project(point);
  let edge=min(min(uv.x,uv.y),min(1.-uv.x,1.-uv.y));
  if(edge<.006){break;}
  var q=vec2i(uv*sz);
  var t=z_at(q);
  if(t>=cfg.lens.w*.998){prior=false;continue;}
  var gap=point.z-t;
  if(prior&&gap>=0.){
   var low=f32(i-1)/24.;
   for(var j=0;j<6;j++){
    let mid=.5*(low+u);
    let trial=start+dir*(cfg.material.w*mid*mid+.02);
    let k=vec2i(project(trial)*sz);
    let d=z_at(k);
    if(trial.z>=d){u=mid;q=k;t=d;gap=trial.z-d;}else{low=mid;}
   }
   if(gap>min(.10,.01*t+.02)||t>=cfg.lens.w*.998){break;}
   let hit=world(view_pos(q,t,sz));
   if(hit.y<=cfg.material.x+cfg.material.y||protected_actor(hit)){break;}
   let fade=smoothstep(.006,.10,edge)*(1.-u*u)*(1.-smoothstep(.06,.48,cfg.material.z));
   let f=.04+.96*pow(1.-clamp(dot(n,-normalize(v)),0.,1.),5.);
   return vec4f(textureLoad(color,q,0).rgb,min(.24,fade*f*cfg.strength.z));
  }
  prior=gap<0.;
 }
 return vec4f(0);
}
@fragment fn fs(@builtin(position) xy:vec4f)->Output{
 let p=vec2i(xy.xy);
 let sz=vec2f(textureDimensions(color));
 let src=textureLoad(color,p,0);
 let skip=Output(select(src,vec4f(0.,0.,0.,src.w),cfg.strength.w>.5),vec4f(src.rgb,0.));
 let z=z_at(p);
 if(z<.45||z>=cfg.lens.w*.998||any(p<=vec2i(0))||any(p>=vec2i(sz)-1)){return skip;}
 let v=view_pos(p,z,sz);
 let w=world(v);
 if(protected_actor(w)){return skip;}
 let zs=vec3f(linear_z(textureLoad(depth,p,1)),linear_z(textureLoad(depth,p,2)),linear_z(textureLoad(depth,p,3)));
 let spread=max(max(abs(zs.x-z),abs(zs.y-z)),abs(zs.z-z));
 if(spread>max(.012,.007*z)){return skip;}
 var lo=src.rgb;
 var hi=src.rgb;
 var dx=vec3f(0.,0.,1e6);
 var dy=dx;
 var neighbours=0;
 for(var i=0;i<4;i++){
  let q=p+dirs[i];
  let t=z_at(q);
  if(abs(t-z)>max(.024,.02*z)){continue;}
  let sample=textureLoad(color,q,0).rgb;
  lo=min(lo,sample);hi=max(hi,sample);
  let diff=view_pos(q,t,sz)-v;
  if(i<2&&abs(diff.z)<abs(dx.z)){dx=diff*f32(dirs[i].x);}
  if(i>=2&&abs(diff.z)<abs(dy.z)){dy=diff*f32(dirs[i].y);}
  neighbours++;
 }
 if(neighbours<2||dx.z>1e5||dy.z>1e5){return skip;}
 let n=normalize(cross(dy,dx));
 if(!(dot(n,-normalize(v))>.025)){return skip;}
 var occ=0.;
 if(cfg.strength.x>0.&&z<10.&&max(src.x,max(src.y,src.z))>.04){occ=visibility(p,v,n,sz);}
 var hit=vec4f(0.);
 if(cfg.strength.z>0.&&abs(w.y-cfg.material.x)<cfg.material.y&&
  all(w.xz>=cfg.receiver.xy)&&all(w.xz<=cfg.receiver.zw)&&
  dot(n,into(vec3f(0,1,0),cfg.now))>.97){hit=reflect_hit(v,sz);}
 let lit=mix(src.rgb*(1.-occ),hit.rgb,hit.w);
 var out=lit;
 var weight=0.;
 if(cfg.strength.y>0.&&hit.w==0.){
  let old=into(w-cfg.prev.origin.xyz,cfg.prev);
  let uv=project(old);
  let speed=length(uv*sz-xy.xy);
  if(old.z>.05&&all(uv>=vec2f(0))&&all(uv<vec2f(1))&&speed<40.){
   let history=textureLoad(hist,vec2i(uv*sz),0);
   if(history.w>0.&&abs(history.w-old.z)<max(.003,.005*old.z)){
    let safe=clamp(history.rgb,min(lo,lit),max(hi,lit));
    let span=length(hi-lo);
    let similarity=1.-smoothstep(.025,.17,length(history.rgb-lit));
    weight=cfg.strength.y*similarity*smoothstep(.01,.10,span)*(1.-smoothstep(5.,40.,speed));
    out=mix(lit,safe,weight);
   }
  }
 }
 let signal=vec3f(occ,weight,hit.w);
 return Output(vec4f(select(out,signal,cfg.strength.w>.5),src.w),vec4f(out,select(z,0.,hit.w>0.)));
}
