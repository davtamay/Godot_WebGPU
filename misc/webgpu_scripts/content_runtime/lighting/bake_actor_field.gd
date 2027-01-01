extends RefCounted
## Offline only. Points, occluders, grid and SH lobes share one coordinate basis.
static func ray(tree:TriangleMesh,a:Vector3,b:Vector3)->bool:
 return a.distance_squared_to(b)<0.0001 or tree.intersect_segment(a,b).is_empty()
static func bake(tree:TriangleMesh,points:PackedVector3Array,sh:PackedColorArray,origin:Vector3,size:Vector2i,cell:float,radius:float)->Dictionary:
 if not is_instance_valid(tree) or points.is_empty() or sh.size()!=9*points.size():return {}
 if not origin.is_finite() or not is_finite(radius) or radius<=0. or not is_finite(cell) or cell<.05 or cell>1.:return {}
 if size.x<2 or size.y<2 or size.x>256 or size.y>256:return {}
 for p in points:
  if not p.is_finite():return {}
 for c in sh:
  if not Vector3(c.r,c.g,c.b).is_finite():return {}
 var samples=[]
 for z in size.y:
  for x in size.x:
   var p=origin+Vector3(x,0,z)*cell
   var guard=true
   for i in [Vector3.RIGHT,Vector3.FORWARD,Vector3(1,0,1),Vector3(-1,0,1)]:
    if not ray(tree,p-cell*i,p+cell*i):
     guard=false
     break
   var total=0.
   var valid=0.
   var dc=Vector3.ZERO
   var raw=Vector3.ZERO
   var first=Vector3.ZERO
   var count=0
   for i in points.size():
    var q=points[i]
    var d2=q.distance_squared_to(p)
    if d2>radius*radius:continue
    var weight=pow(1.-d2/(radius*radius),2.)/(0.18+d2)
    var c=sh[i*9]
    var e=Vector3(c.r,c.g,c.b)*.886227
    total+=weight
    raw+=weight*e
    if not ray(tree,p,q):continue
    count+=1
    valid+=weight
    dc+=weight*e
    first+=weight*1.023327*Vector3(sh[i*9+3].get_luminance(),sh[i*9+1].get_luminance(),sh[i*9+2].get_luminance())
   if valid>0.:
    dc/=valid
    first/=valid
   if total>0.:raw/=total
   samples.append([dc.x,dc.y,dc.z,first.x,first.y,first.z,valid/maxf(total,.0001),guard,count,raw.x,raw.y,raw.z])
 return {"origin":[origin.x,origin.y,origin.z],"size":[size.x,size.y],"step":cell,"samples":samples}

static func encode(data:Dictionary)->Dictionary:
 if data.is_empty():return {}
 var bytes=PackedByteArray()
 for row in data.samples:
  for i in 3:bytes.append(roundi(clampf(row[i],0.,1.)*255.))
  for i in 3:bytes.append(128+roundi(clampf(row[i+3],-1.,1.)*127.))
  bytes.append(roundi(clampf(row[6],0.,1.)*255.) if row[7] else 0)
 return {"origin":data.origin,"size":data.size,"step":data.step,"bytes":Marshalls.raw_to_base64(bytes)}
