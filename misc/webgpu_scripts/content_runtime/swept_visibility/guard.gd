# Mount on a static identity root. Call after camera motion on every update.
var resident_provider
var resident_eye:Camera3D
var resident_pose:Transform3D
var resident_projection:Projection
func resident_direct():
 if resident_provider:resident_provider.direct()
 resident_eye=null
func resident_guard():
 if not is_instance_valid(resident_eye):
  resident_direct()
  return
 var vp=get_viewport()
 var eye=vp.get_camera_3d()
 if not eye or eye!=resident_eye or vp.use_xr or eye.get_camera_transform()!=resident_pose or eye.get_camera_projection()!=resident_projection or global_transform!=Transform3D.IDENTITY:
  resident_direct()
func resident_update(bridge):
 if not resident_provider:
  if not bridge or not bridge.ready():return
  resident_provider=ResidentField.new(bridge)
  for leaf in get_children():
   if leaf is MultiMeshInstance3D and resident_reviewed(leaf):
    resident_provider.add(leaf,true)
 if not RenderingServer.frame_pre_draw.is_connected(resident_guard):
  RenderingServer.frame_pre_draw.connect(resident_guard)
 if global_transform!=Transform3D.IDENTITY:
  resident_direct()
  return
 var eye=get_viewport().get_camera_3d()
 if not resident_provider.update(eye):
  resident_direct()
  return
 resident_eye=eye
 resident_pose=eye.get_camera_transform()
 resident_projection=eye.get_camera_projection()
func resident_exit(sleeping:bool):
 if RenderingServer.frame_pre_draw.is_connected(resident_guard):
  RenderingServer.frame_pre_draw.disconnect(resident_guard)
 resident_direct()
 if resident_provider and not sleeping:
  resident_provider.close()
  resident_provider=null
