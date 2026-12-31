extends SceneTree

const Selector = preload("selector.gd")

class Bridge:
 var value='[0,2]'
 var resets=0
 var checks=0
 var late=0
 func run(planes,n):
  var p=JSON.parse_string(planes)
  assert(p.size()==24 and n==2)
  for i in range(0,24,4):
   var normal=Vector3(p[i],p[i+1],p[i+2])
   assert(abs(normal.length()-1.0)<.001)
  return value
 func reset():resets+=1
 func guard(flag):
  checks+=1
  if flag:late+=1

func _initialize():
 call_deferred("test")

func test():
 var fake=Bridge.new()
 var selector=Selector.CountSelector.new(fake)
 for n in [6,5]:
  var target=MultiMesh.new()
  target.transform_format=MultiMesh.TRANSFORM_3D
  target.mesh=BoxMesh.new()
  target.instance_count=n
  target.custom_aabb=AABB(Vector3(-2,-3,-8),Vector3(5,6,7))
  selector.list.append(target)
 var a=selector.list[0]
 var b=selector.list[1]
 var world=Node3D.new()
 root.add_child(world)
 var camera=Camera3D.new()
 world.add_child(camera)
 camera.current=true
 camera.near=.032
 camera.far=288
 camera.fov=69
 selector.update(camera)
 assert(a.visible_instance_count==2 and selector.active)
 selector.check(world)
 assert(fake.late==0 and fake.checks==1)
 camera.rotate_y(1.7)
 selector.check(world)
 assert(fake.late==1 and not selector.active and a.visible_instance_count==-1 and fake.resets==1)
 selector.update(camera)
 camera.fov=71
 selector.check(world)
 assert(fake.late==2 and not selector.active and a.visible_instance_count==-1 and fake.resets==2)
 selector.update(camera)
 selector.update(null)
 assert(a.visible_instance_count==-1 and fake.resets==3)
 selector.update(camera)
 world.position=Vector3(1,0,0)
 selector.check(world)
 assert(a.visible_instance_count==-1 and fake.late==3)
 world.position=Vector3.ZERO
 selector.update(camera)
 var second=Camera3D.new()
 world.add_child(second)
 second.current=true
 selector.check(world)
 assert(a.visible_instance_count==-1 and fake.late==4)
 camera.current=true
 var bad=['[]x','[0,2,]','[0]','[0,0]','[1,5]','[-1,1]','[2,1]',
  '[0.5,1]','[0,1.5]','[0,2,0,3]','[1,1,0,3]','[true,1]','[null,1]',
  '[0,"3"]','[{},1]','{}','[0,2,1,99]','[0,2,1,null]','[1,1e308]','[0,1e-500]',
  '["0",1]','[0,-2]','[0,1,1,2,1,3]','broken',true,[0,1]]
 for malformed in bad:
  assert(selector.apply_counts('[0,2,1,3]'))
  assert(not selector.apply_counts(malformed))
  assert(a.visible_instance_count==2 and b.visible_instance_count==3)
  assert(selector.apply_counts('[0,-1,1,-1]'))
  assert(a.visible_instance_count==-1 and b.visible_instance_count==-1)
 assert(selector.apply_counts('[]'))
 selector.update(camera)
 fake.value='[0,2,1,6]'
 selector.update(camera)
 assert(selector.disabled and not selector.active and a.visible_instance_count==-1 and b.visible_instance_count==-1)
 print("PASS late rotation, FOV, host, camera identity, null camera, direct restoration and ",bad.size()," malformed inputs")
 world.free()
 quit()
