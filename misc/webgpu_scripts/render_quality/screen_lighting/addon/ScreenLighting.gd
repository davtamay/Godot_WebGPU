extends CompositorEffect
## Native Forward+ material-aware screen lighting. Attach to ONE camera via
## activate(). Assign a fresh nonzero scene_revision per camera or on cuts.
## Excludes XR, orthographic, MSAA, jittered, and unsupported renderer targets.
const GLSL = """
#version 450
layout(local_size_x=8,local_size_y=8) in;
layout(push_constant,std430) uniform Params {
 vec4 lens; vec4 gain; mat4 now_to_old; vec4 mode;
} pc;
layout(set=0,binding=0,rgba16f) uniform image2D color;
layout(set=0,binding=1) uniform sampler2D zbuf;
layout(set=0,binding=2) uniform sampler2D normal_buf;
layout(set=0,binding=3) uniform sampler2D velocity;
layout(set=0,binding=4,rgba16f) uniform readonly image2D hist;
layout(set=0,binding=5,rgba16f) uniform readonly image2D geom;
layout(set=0,binding=6,rgba16f) uniform image2D result;
layout(set=0,binding=7,rgba16f) uniform writeonly image2D meta;
const ivec2 DIR[8]=ivec2[8](ivec2(1,0),ivec2(0,1),ivec2(-1,0),ivec2(0,-1),ivec2(1,1),ivec2(1,-1),ivec2(-1,1),ivec2(-1,-1));
const vec3 flip=vec3(1,-1,-1);
bool inside(ivec2 p,ivec2 sz){return all(greaterThanEqual(p,ivec2(0)))&&all(lessThan(p,sz));}
float depth(ivec2 p){
 float d=texelFetch(zbuf,p,0).r;
 return d>0.?pc.lens.w/(d+pc.lens.z):0.;
}
vec3 pos(ivec2 p,float z,ivec2 sz){return vec3(((vec2(p)+.5)/vec2(sz)-.5)*2./pc.lens.xy,1.)*z;}
vec2 project(vec3 v){return v.xy*.5*pc.lens.xy/v.z+.5;}
vec3 normal_at(ivec2 p){return normalize(texelFetch(normal_buf,p,0).xyz*2.-1.)*flip;}
bool finite3(vec3 v){return all(lessThan(abs(v),vec3(65504.)));}
void main(){
 ivec2 p=ivec2(gl_GlobalInvocationID.xy),sz=imageSize(color);
 if(!inside(p,sz))return;
 if(pc.mode.x>.5){imageStore(color,p,imageLoad(result,p));return;}
 vec4 src=imageLoad(color,p);
 float z=depth(p);
 vec3 v=pos(p,z,sz),n=normal_at(p);
 float raw=texelFetch(normal_buf,p,0).w;
 float rough=clamp(min(raw,1.-raw)*255./127.,0.,1.);
 if(!(z>.001&&z<10000.&&dot(n,-v)>0.&&finite3(n)&&finite3(src.rgb))){
  imageStore(result,p,pc.gain.w>.5?vec4(0,0,0,1):src);imageStore(meta,p,vec4(0));return;
 }
 float ao=0.,reflection=0.,history=0.;
 float radius=pc.mode.y;
 float radius_px=clamp(.5*float(sz.y)*radius*pc.lens.y/z,2.,32.);
 if(pc.gain.x>0.)for(int i=0;i<8;i++){
  ivec2 q=p+DIR[i]*max(1,int(radius_px*(i>=4?.23:.5)));
  if(!inside(q,sz))continue;
  float t=depth(q);if(t<=.001)continue;
  vec3 delta=pos(q,t,sz)-v;
  float len=length(delta);
  ao+=max(0.,dot(n,delta)/max(.0001,len)-.08)*max(0.,1.-len/radius);
 }
 ao=clamp(ao*.125*pc.gain.x,0.,.2);
 vec3 lit=src.rgb*(1.-ao);
 vec3 ray=reflect(normalize(v),n);
 if(rough<.5&&ray.z>.04&&pc.gain.y>0.){
  bool prior=false;
  for(int i=1;i<=24;i++){
   float u=float(i)/24.;
   vec3 x=v+n*.01+ray*(pc.mode.z*u*u+.02);
   vec2 uv=project(x);
   float edge=min(min(uv.x,uv.y),min(1.-uv.x,1.-uv.y));
   if(edge<=.005)break;
   ivec2 q=ivec2(uv*vec2(sz));
   float t=depth(q);
   if(t<=.001){prior=false;continue;}
   float gap=x.z-t;
   if(prior&&gap>=0.){
    // Refine the crossing before testing thickness. Testing a coarse endpoint
    // creates periodic missing bands even on an uninterrupted planar reflector.
    float low=float(i-1)/24.,high=u;
    for(int j=0;j<6;j++){
     float mid=(low+high)*.5;
     vec3 at=v+n*.01+ray*(pc.mode.z*mid*mid+.02);
     ivec2 cell=ivec2(project(at)*vec2(sz));
     float dz=depth(cell);
     if(dz>.001&&at.z>=dz){high=mid;q=cell;t=dz;gap=at.z-dz;}else low=mid;
    }
    u=high;
    if(gap>min(.12,.012*t+.025)||!(dot(normal_at(q),-ray)>.1))break;
    float fresnel=.04+.96*pow(1.-clamp(dot(-normalize(v),n),0.,1.),5.);
    float fade=smoothstep(.005,.09,edge)*(1.-u*u)*(1.-smoothstep(.08,.5,rough));
    vec3 hit=imageLoad(color,q).rgb;
    if(finite3(hit)){reflection=min(.35,fresnel*fade*pc.gain.y);lit=mix(lit,hit,reflection);}
    break;
   }
   prior=gap<0.;
  }
 }
 vec3 out_color=lit;
 // Motion must agree with a static surface under the measured camera change.
 vec3 prev=(pc.now_to_old*vec4(v*flip,1.)).xyz*flip;
 vec2 motion=texelFetch(velocity,p,0).xy;
 vec2 uv=(vec2(p)+.5)/vec2(sz)+motion;
 if(pc.gain.z>0.&&prev.z>.001&&length(motion)<.25&&all(greaterThanEqual(uv,vec2(0)))&&
    all(lessThan(uv,vec2(1)))&&length((uv-project(prev))*vec2(sz))<.75){
  ivec2 q=ivec2(uv*vec2(sz));
  vec4 old=imageLoad(geom,q);
  vec3 projected_normal=(mat3(pc.now_to_old)*(n*flip))*flip;
  if(old.w>0.&&abs(old.w-prev.z)<max(.001,.01*prev.z)&&dot(old.xyz,projected_normal)>.96){
   vec3 lo=lit,hi=lit;
   for(int i=0;i<8;i++){
    ivec2 j=p+DIR[i];
    if(!inside(j,sz)||abs(depth(j)-z)>=.01*z||dot(n,normal_at(j))<=.96)continue;
    vec3 adj=imageLoad(color,j).rgb;
    if(finite3(adj)){lo=min(lo,adj);hi=max(hi,adj);}
   }
   vec3 prior=imageLoad(hist,q).rgb;
   if(finite3(prior)){history=pc.gain.z*(1.-length(motion)*4.);out_color=mix(lit,clamp(prior,lo,hi),history);}
  }
 }
 imageStore(result,p,pc.gain.w>.5?vec4(ao,reflection,history,1.):vec4(out_color,src.a));
 imageStore(meta,p,vec4(n,z));
}
"""
@export var scene_revision: int = 0
@export var budget_bytes: int = 64 * 1024 * 1024
@export var occlusion_strength: float = .30
@export var reflection_strength: float = .65
@export var history_weight: float = .68
@export var diagnostics: bool = false
var status := "inactive"
var accepted := 0
var eligible_history := 0
var _rd: RenderingDevice
var _shader := RID()
var _pipeline := RID()
var _sampler := RID()
var _buffers: Array[RID] = []
var _size := Vector2i.ZERO
var _index := 0
var _prev := Transform3D.IDENTITY
var _signature := []
var _frame := -1

func _init():
 enabled=false
 effect_callback_type=EFFECT_CALLBACK_TYPE_PRE_TRANSPARENT

func activate() -> bool:
 if OS.has_feature("web") or RenderingServer.get_current_rendering_method()!="forward_plus" or not RenderingServer.get_rendering_device():
  status="unsupported renderer"
  enabled=false
  return false
 if not scene_revision>0:
  status="scene revision required"
  return false
 needs_normal_roughness=true
 needs_motion_vectors=true
 access_resolved_color=true
 access_resolved_depth=true
 enabled=true
 status="waiting for geometry"
 return true

func _release_buffers():
 if _rd:
  for t in _buffers:
   if t.is_valid():_rd.free_rid(t)
 _buffers.clear()
 _size=Vector2i.ZERO
 _signature=[]

func release():
 enabled=false
 if _rd:RenderingServer.call_on_render_thread(_cleanup)

func _cleanup():
 _release_buffers()
 if _rd:
  if _shader.is_valid():_rd.free_rid(_shader)
  if _sampler.is_valid():_rd.free_rid(_sampler)
 _pipeline=RID()
 _shader=RID()
 _sampler=RID()
 _rd=null

func _notification(what):
 if what==NOTIFICATION_PREDELETE and _rd:_cleanup()

func _prepare(sz:Vector2i) -> bool:
 if not _pipeline.is_valid():
  var source:=RDShaderSource.new()
  source.source_compute=GLSL
  var spirv:=_rd.shader_compile_spirv_from_source(source)
  if not spirv.compile_error_compute.is_empty():
   status=spirv.compile_error_compute
   return false
  _shader=_rd.shader_create_from_spirv(spirv)
  if not _shader.is_valid():return false
  _pipeline=_rd.compute_pipeline_create(_shader)
  _sampler=_rd.sampler_create(RDSamplerState.new())
  if not _pipeline.is_valid() or not _sampler.is_valid():return false
 if sz!=_size:
  _release_buffers()
  var desc:=RDTextureFormat.new()
  desc.width=sz.x
  desc.height=sz.y
  desc.format=RenderingDevice.DATA_FORMAT_R16G16B16A16_SFLOAT
  desc.usage_bits=RenderingDevice.TEXTURE_USAGE_STORAGE_BIT
  for i in 4:
   var t:=_rd.texture_create(desc,RDTextureView.new())
   if not t.is_valid():
    _release_buffers()
    return false
   _buffers.append(t)
  _size=sz
 return true

func _reject(reason:String):
 status=reason
 _release_buffers()

func _render_callback(kind:int,data:RenderData):
 if not enabled or kind!=EFFECT_CALLBACK_TYPE_PRE_TRANSPARENT:return
 var b:=data.get_render_scene_buffers() as RenderSceneBuffersRD
 var camera:=data.get_render_scene_data()
 if not b or not camera or b.get_view_count()!=1 or b.get_msaa_3d()!=RenderingServer.VIEWPORT_MSAA_DISABLED:
  _reject("requires mono non-MSAA Forward+")
  return
 var sz:=b.get_internal_size()
 if sz.x<=0 or sz.y<=0 or sz.x*sz.y*32>budget_bytes or scene_revision<=0:
  _reject("budget or scene revision")
  return
 if not (occlusion_strength>=0 and occlusion_strength<=.8 and reflection_strength>=0 and reflection_strength<=1 and history_weight>=0 and history_weight<=.9):
  _reject("invalid gain")
  return
 if not b.has_texture("forward_clustered","normal_roughness"):
  _reject("missing normals")
  return
 var p:=camera.get_cam_projection()
 var lens:=Vector4(p.x.x,-p.y.y,p.z.z,p.w.z)
 if not (lens.x>0 and lens.y>0 and lens.z>=0 and lens.w>0 and is_equal_approx(p.z.w,-1.0) and p.z.x==0 and p.z.y==0):
  _reject("unsupported projection "+str(p))
  return
 var textures:Array[RID]=[b.get_color_layer(0),b.get_depth_layer(0),b.get_texture_slice("forward_clustered","normal_roughness",0,0,1,1),b.get_velocity_layer(0)]
 _rd=RenderingServer.get_rendering_device()
 for t in textures:
  if not t.is_valid() or not _rd.texture_is_valid(t):
   _reject("missing input")
   return
 var format:=_rd.texture_get_format(textures[0])
 if format.format!=RenderingDevice.DATA_FORMAT_R16G16B16A16_SFLOAT or not (format.usage_bits&RenderingDevice.TEXTURE_USAGE_STORAGE_BIT):
  _reject("unsupported color target")
  return
 if not _prepare(sz):
  enabled=false
  return
 var transform:=camera.get_cam_transform()
 var previous:=_prev.affine_inverse()*transform
 var signature:=[scene_revision,lens,diagnostics,history_weight,reflection_strength,occlusion_strength,textures[0]]
 var now:=Engine.get_frames_drawn()
 var valid:=_signature==signature and _frame+1==now and previous.origin.length()<.5 and previous.basis.z.z>.978 and previous.basis.y.y>.978
 var out:=_index^1
 textures.append_array([_buffers[_index],_buffers[2+_index],_buffers[out],_buffers[2+out]])
 var uniforms:Array[RDUniform]=[]
 for i in textures.size():
  var u:=RDUniform.new()
  u.binding=i
  if i in [1,2,3]:
   u.uniform_type=RenderingDevice.UNIFORM_TYPE_SAMPLER_WITH_TEXTURE
   u.add_id(_sampler)
  else:u.uniform_type=RenderingDevice.UNIFORM_TYPE_IMAGE
  u.add_id(textures[i])
  uniforms.append(u)
 var group:=UniformSetCacheRD.get_cache(_shader,0,uniforms)
 if not group.is_valid():
  _reject("invalid descriptors")
  return
 var mat:=Projection(previous)
 var values:=PackedFloat32Array([lens.x,lens.y,lens.z,lens.w,occlusion_strength,reflection_strength,history_weight if valid else 0.,1. if diagnostics else 0.])
 for i in 4:
  var col:Vector4=mat[i]
  values.append_array([col.x,col.y,col.z,col.w])
 values.append_array([0.,.55,4.,0.])
 var list:=_rd.compute_list_begin()
 _rd.compute_list_bind_compute_pipeline(list,_pipeline)
 _rd.compute_list_bind_uniform_set(list,group,0)
 for phase in 2:
  values[24]=phase
  _rd.compute_list_set_push_constant(list,values.to_byte_array(),112)
  _rd.compute_list_dispatch(list,ceili(sz.x/8.),ceili(sz.y/8.),1)
  if phase==0:_rd.compute_list_add_barrier(list)
 _rd.compute_list_end()
 _frame=now
 _prev=transform
 _signature=signature
 _index=out
 accepted+=1
 if valid:eligible_history+=1
 status="active"
