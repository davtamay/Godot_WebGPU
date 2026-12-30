extends RefCounted
## Export a single mono, symmetric camera ticket immediately after updating pose.
## Invalidate by calling publish(null, {}, []) when skipping a frame.
static func _xyz(v:Vector3)->Array:
 return [v.x,v.y,v.z]

static func describe(cam:Camera3D, settings:Dictionary, exclusions:Array)->Dictionary:
 if not is_instance_valid(cam) or not cam.is_inside_tree() or not cam.current or cam.projection!=Camera3D.PROJECTION_PERSPECTIVE:
  return {}
 var viewport:=cam.get_viewport()
 if viewport.use_xr or viewport.use_taa or viewport.msaa_3d!=Viewport.MSAA_4X or viewport.scaling_3d_scale!=1.0:
  return {}
 if RenderingServer.get_current_rendering_method()!="mobile":
  return {}
 var projection:=cam.get_camera_projection()
 if projection.x.x<=0 or projection.y.y<=0 or projection.z.x!=0 or projection.z.y!=0 or exclusions.size()>5:
  return {}
 var size:=Vector2i(viewport.get_visible_rect().size)
 var pose:=cam.get_camera_transform()
 var spheres:=[]
 for sphere in exclusions:
  if not sphere is Vector4 or not sphere.is_finite() or sphere.w<=0:return {}
  spheres.append([sphere.x,sphere.y,sphere.z,sphere.w])
 var data:={
  "active":settings.get("active",false),
  "eyes":1,"xr":false,"jittered":false,"camera":"perspective",
  "tick":Engine.get_process_frames(),"revision":settings.get("revision",""),
  "cut":settings.get("cut",true),"staticExceptExclusions":settings.get("staticExceptExclusions",false),
  "origin":_xyz(pose.origin),"right":_xyz(pose.basis.x),"down":_xyz(-pose.basis.y),"forward":_xyz(-pose.basis.z),
  "tanHalf":[1.0/projection.x.x,1.0/projection.y.y],"near":cam.near,"far":cam.far,
  "width":size.x,"height":size.y,"budgetBytes":settings.get("budgetBytes",0),
  "ambient":settings.get("ambient",0.0),"temporal":settings.get("temporal",0.0),
  "reflection":settings.get("reflection",0.0),"receiver":settings.get("receiver",null),
  "exclusions":spheres,"diagnostic":settings.get("diagnostic",false)
 }
 return data

static func publish(cam:Camera3D, settings:Dictionary, exclusions:Array)->bool:
 if not OS.has_feature("web"):return false
 var host=JavaScriptBridge.get_interface("window")
 if not host or not host.godotScreenLightingAttached:return false
 host.godotScreenLightingTicket=null
 var frame:=describe(cam,settings,exclusions)
 if frame.is_empty():return false
 host.godotScreenLightingTicket=JSON.stringify(frame,"",true,true)
 return true
