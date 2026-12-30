extends RefCounted
## Decode trusted baked cluster data once. 3x4 transforms are never scaled
## from age, camera distance or the time since a network request completed.
var batches: Dictionary={}
var positions:=0
var records: Array=[]
var cursor:=0
var variants: Dictionary={}
var shadow_mode:=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF

func prepare(page:PackedByteArray,meshes:Dictionary,edges:Dictionary)->bool:
 var table=bytes_to_var(page)
 if not table is Array or table.size()!=3 or not table[0] is Dictionary or not table[1] is Dictionary:return false
 var total=0
 for tile in table[0]:
  if not tile is Vector3i or not meshes.has(tile.x):return false
  var data=table[0][tile]
  if not data is PackedFloat32Array or not data.size() or data.size()%12:return false
  total+=data.size()/12
 if not total or total!=table[2] or total>1000000:return false
 var result:Dictionary={}
 for id in meshes:
  var original=meshes[id]
  if not original is Mesh:return false
  if not table[1].has(id) or not edges.has(id):
   result[id]=original
   continue
  if not original is ArrayMesh or not table[1][id] is Array or not edges[id] is Array:return false
  var surfaces=original._get_surfaces()
  if surfaces.size()!=table[1][id].size():return false
  for i in surfaces.size():
   var surf=surfaces[i]
   var lods:Array=[]
   var levels=table[1][id][i]
   if not levels is Array:return false
   var stride=2 if original.surface_get_array_len(i)<=65536 else 4
   for j in mini(levels.size(),edges[id].size()):
    var indices=levels[j]
    if not indices is PackedByteArray or indices.is_empty() or indices.size()%(3*stride) or indices.size()>=surf.index_data.size():return false
    if not is_finite(edges[id][j]) or edges[id][j]<=0 or (j and edges[id][j]<=edges[id][j-1]):return false
    lods.append(float(edges[id][j]))
    lods.append(indices)
   if lods.size():surf.lods=lods
  var model:=ArrayMesh.new()
  model._set_surfaces(surfaces)
  if model.get_surface_count()!=original.get_surface_count():return false
  for i in surfaces.size():model.surface_set_material(i,original.surface_get_material(i))
  result[id]=model
 variants=result
 batches=table[0]
 records=batches.keys()
 cursor=0
 positions=total
 return true

func add_slice(host:Node3D,limit:int,usec:int)->bool:
 var stop=Time.get_ticks_usec()+usec
 var first=cursor
 while cursor<records.size() and cursor-first<limit:
  var key=records[cursor]
  var data:PackedFloat32Array=batches[key]
  var mm:=MultiMesh.new()
  mm.transform_format=MultiMesh.TRANSFORM_3D
  mm.mesh=variants[key.x]
  mm.instance_count=data.size()/12
  mm.buffer=data
  var part:=MultiMeshInstance3D.new()
  part.multimesh=mm
  part.cast_shadow=shadow_mode
  host.add_child(part)
  cursor+=1
  if Time.get_ticks_usec()>=stop:break
 if cursor==records.size():
  batches.clear()
  return true
 return false

## Only for a set mapped one-to-one at bake time, in the same signed release.
## Retire all redundant drawings together, after all replacements are present.
func retire_proxies(parts:Array, expected:int) -> bool:
 if cursor == 0 or cursor != records.size() or expected <= 0 or expected > positions:
  return false
 var counted := 0
 var seen := {}
 for part in parts:
  if not is_instance_valid(part) or not part is MultiMeshInstance3D or not part.multimesh or seen.has(part):
   return false
  seen[part] = true
  counted += part.multimesh.instance_count
 if counted != expected:
  return false
 for part in parts:
  part.hide()
 return true
