extends RefCounted
## One room, one height band, premultiplied bilateral weights. A probe
## texture can be shared by multiple lights using independent actor layers.
var field:=PackedByteArray()
var start:=Vector3.ZERO
var width:=0
var depth:=0
var spacing:=0.
var lamp:OmniLight3D
var parts:Dictionary={}
var mask:=0
var peak:=0.

func prepare(data:Dictionary)->bool:
 if is_instance_valid(lamp):return false
 field=PackedByteArray()
 if not data.get("size") is Array or not data.get("origin") is Array:return false
 var size:Array=data.get("size",[])
 var origin:Array=data.get("origin",[])
 if size.size()!=2 or origin.size()!=3 or not data.get("bytes") is String:return false
 if data.bytes.length()>1000000:return false
 for n in size+origin+[data.get("step",0)]:
  if typeof(n) not in [TYPE_INT,TYPE_FLOAT] or not is_finite(float(n)):return false
 if not data.has("step"):return false
 if size[0]<2 or size[1]<2 or size[0]>256 or size[1]>256 or size[0]!=int(size[0]) or size[1]!=int(size[1]) or data.step<.05 or data.step>1.:return false
 var bytes:=Marshalls.base64_to_raw(data.bytes)
 if bytes.size()!=int(size[0])*int(size[1])*7:return false
 field=bytes
 width=int(size[0])
 depth=int(size[1])
 start=Vector3(origin[0],origin[1],origin[2])
 spacing=data.step
 return true

func sample(p:Vector3)->Array:
 if field.is_empty() or not p.is_finite():return [Vector3.ZERO,Vector3.ZERO,0.]
 var q:Vector3=(p-start)/spacing
 if not q.is_finite() or q.x<0. or q.z<0. or q.x>=width-1 or q.z>=depth-1:return [Vector3.ZERO,Vector3.ZERO,0.]
 var u:=floori(q.x)
 var v:=floori(q.z)
 if u<0 or v<0 or u+1>=width or v+1>=depth:return [Vector3.ZERO,Vector3.ZERO,0.]
 var dc:=Vector3.ZERO
 var moment:=Vector3.ZERO
 var total:=0.
 for j in 2:
  for i in 2:
   var k:=((v+j)*width+u+i)*7
   var weight:float=(1.-absf(q.x-u-i))*(1.-absf(q.z-v-j))*float(field[k+6])/255.
   dc+=Vector3(field[k],field[k+1],field[k+2])*(weight/255.)
   moment+=Vector3(field[k+3]-128,field[k+4]-128,field[k+5]-128)*(weight/127.)
   total+=weight
 var edge:=minf(minf(q.x,width-1-q.x),minf(q.z,depth-1-q.z))
 var gate:=smoothstep(0.,1.,edge)*smoothstep(.05,.8,total)*(1.-smoothstep(.18,.50,absf(p.y-start.y)))
 return [dc/maxf(total,.001),moment/maxf(total,.001),gate]

## Optional second controller uses the same immutable byte array.
func share_from(source:RefCounted)->bool:
 if is_instance_valid(lamp) or not is_instance_valid(source) or source.get_script()!=get_script() or source.field.is_empty():return false
 field=source.field
 start=source.start
 width=source.width
 depth=source.depth
 spacing=source.spacing
 return true

## The caller reserves an otherwise unused receiver bit in a flat viewport.
func attach(parent:Node3D,meshes:Array,bit:int,cap:float,enabled:=false)->bool:
 if not enabled or field.is_empty() or is_instance_valid(lamp) or meshes.is_empty():return false
 if not is_instance_valid(parent) or not parent.is_inside_tree() or parent.get_viewport().use_xr:return false
 if RenderingServer.get_current_rendering_method()!="mobile":return false
 if bit<=0 or bit>524288 or (bit&(bit-1))!=0 or not is_finite(cap) or cap<=0. or cap>1.:return false
 for receiver in parent.get_viewport().find_children("*","GeometryInstance3D",true,false):
  if receiver.get_viewport()==parent.get_viewport() and (receiver.layers&bit)!=0:return false
 for m in meshes:
  if not is_instance_valid(m) or not m is MeshInstance3D or m.get_viewport()!=parent.get_viewport() or not parent.is_ancestor_of(m) or (m.layers&bit)!=0:return false
 mask=bit
 peak=cap
 for m in meshes:
  parts[m]=m.layers
  m.layers|=mask
 lamp=OmniLight3D.new()
 lamp.light_cull_mask=mask
 lamp.shadow_enabled=false
 lamp.light_specular=0.
 lamp.light_energy=0.
 lamp.omni_range=3.25
 parent.add_child(lamp)
 return true

func tick(head:Vector3)->void:
 if not is_instance_valid(lamp):return
 if lamp.get_viewport().use_xr:
  detach()
  return
 var s:=sample(head)
 var dc:Vector3=s[0]
 var axis:Vector3=s[1]
 var high:=maxf(dc.x,maxf(dc.y,dc.z))
 var direction:=axis+Vector3.UP*.08
 if high<.005 or direction.length_squared()<.00001 or s[2]<=0.:
  lamp.light_energy=0.
  return
 lamp.global_position=head+direction.normalized()*1.10
 lamp.light_color=Color(dc.x/high,dc.y/high,dc.z/high).linear_to_srgb()
 lamp.light_energy=peak*minf(1.,high*3.5)*s[2]*smoothstep(.004,.05,direction.length())

func detach()->void:
 if is_instance_valid(lamp):lamp.free()
 lamp=null
 for m in parts.keys():
  if is_instance_valid(m):m.layers&=~mask
 parts.clear()
