extends SceneTree
const Bridge=preload("res://MobileFrame.gd")
func _initialize():
 call_deferred("run")
func run():
 root.msaa_3d=Viewport.MSAA_4X
 var c:=Camera3D.new()
 root.add_child(c)
 c.current=true
 c.position=Vector3(1,2,3)
 c.rotation=Vector3(.02,-.33,0)
 c.fov=69.0
 c.near=.032
 c.far=288.0
 var options={"active":true,"budgetBytes":48000000,"revision":"a","cut":false,"ambient":.3,"temporal":.55,"staticExceptExclusions":true}
 var spheres:Array=[Vector4(0,.9,0,1.1)]
 var ticket:=Bridge.describe(c,options,spheres)
 print("TICKET ",JSON.stringify(ticket,"",true,true))
 var ok:=not ticket.is_empty() and not Bridge.publish(c,options,spheres)
 ok=ok and Bridge.describe(c,options,[Vector4.ZERO]).is_empty()
 c.projection=Camera3D.PROJECTION_ORTHOGONAL
 ok=ok and Bridge.describe(c,options,spheres).is_empty()
 c.projection=Camera3D.PROJECTION_PERSPECTIVE
 root.msaa_3d=Viewport.MSAA_2X
 ok=ok and Bridge.describe(c,options,spheres).is_empty()
 print("PASS" if ok else "FAIL")
 quit(0 if ok else 1)
