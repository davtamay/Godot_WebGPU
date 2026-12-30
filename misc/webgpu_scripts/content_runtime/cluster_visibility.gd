class ClusterVisibility:
 # The endpoints enclose every intermediate affine basis at weights in [0,1].
 # For mixed layers the union covers both axial and uniform growth.
 static func envelope(mesh_bounds:AABB,pose:Transform3D)->AABB:
  var full:=pose*mesh_bounds
  var axial:=pose.scaled_local(Vector3(0,1,0))*mesh_bounds
  return full.merge(axial).expand(pose.origin)

 static func overlaps(center:Vector3,half_extent:Vector3,planes:Array)->bool:
  for plane:Plane in planes:
   # Godot's outward-facing planes reject only a strictly exterior box.
   if plane.distance_to(center)>plane.normal.abs().dot(half_extent):
    return false
  return true

 static func views(view:Viewport,cam:Camera3D)->Array:
  # An XR rig has independently posed eyes and late latching. Fall back
  # to the normal Godot culler. Likewise for an invalid projection.
  if view.use_xr or cam is XRCamera3D or not cam.is_inside_tree():
   return []
  return cam.get_frustum()
