extends RefCounted
const PALETTE = [["3E5346", "61503D"], ["384157", "48424C"], ["835037", "483A37"], ["6E3448", "5B3548"], ["494079", "443357"], ["455835", "555440"], ["A49D7C", "775640"], ["345975", "473A3A"]]

static func apply(actor:Node,variant_index:int)->bool:
 var sk:Skeleton3D=actor as Skeleton3D
 if sk==null: sk=actor.get_parent() as Skeleton3D
 if sk==null: sk=actor.find_child("Skeleton3D",true,false) as Skeleton3D
 if sk==null: return false
 var shirt=sk.get_node_or_null("Shirt") as MeshInstance3D
 var shorts=sk.get_node_or_null("Shorts") as MeshInstance3D
 if not shirt or not shorts or not shirt.skin or shirt.skin.get_bind_count()!=80: return false
 if sk.has_node("Wardrobe"): return false
 if shirt.skin.get_bind_name(4)!=&"thigh_l" or shirt.skin.get_bind_name(15)!=&"neck_01":return false
 var i=posmod(variant_index,8)
 var resource=load("res://outfits730/look%d.res"%i) as ArrayMesh
 if not resource:return false
 var clothes=MeshInstance3D.new()
 clothes.name="Wardrobe"
 clothes.mesh=resource
 clothes.skin=shirt.skin
 clothes.skeleton=NodePath("..")
 clothes.cast_shadow=shirt.cast_shadow
 clothes.layers=shirt.layers
 clothes.extra_cull_margin=maxf(.25,shirt.extra_cull_margin)
 sk.add_child(clothes)
 for j in 2:
  var node:MeshInstance3D=[shirt,shorts][j]
  var old=node.get_active_material(0)
  var textile:StandardMaterial3D=old.duplicate() if old is StandardMaterial3D else StandardMaterial3D.new()
  textile.albedo_texture=null
  textile.albedo_color=Color(PALETTE[i][j])
  textile.roughness=.85
  node.material_override=null
  node.set_surface_override_material(0,textile)
 return true
