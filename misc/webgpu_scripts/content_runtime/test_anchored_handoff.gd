extends SceneTree
const Field = preload("anchored_field.gd")
const Baker = preload("anchored_baker.gd")
const Handoff = preload("anchored_handoff.gd")
var mesh = BoxMesh.new()
func page(items: Array):
 var bake := Baker.new()
 for x in items:
  assert(bake.add(1, Transform3D(Basis.IDENTITY, Vector3(x, 0, 0))))
 var f := Field.new()
 assert(f.prepare(bake.encode(), {1:mesh}, {}))
 return f

func visible(host):
 var rows := []
 for c in host.get_children():
  if c.visible:
   rows.append(c.multimesh.instance_count)
 return rows

func _initialize():
 var host := Node3D.new()
 var h = Handoff.new(host)
 var ticket = h.reserve()
 var schema := "one trusted geometry and material set"
 assert(h.begin(ticket,page([-32,0,4,12]),schema))
 assert(not h.install_covered(ticket))
 assert(h.step(ticket,1,10000)==0)
 assert(visible(host).is_empty())
 while h.step(ticket,1,10000)==0:pass
 assert(h.install_covered(ticket))
 assert(not h.install_covered(ticket))
 assert(h.count()==3 and visible(host)==[1,2,1])
 var keep = host.get_child(1)
 ticket = h.reserve()
 assert(not h.begin(ticket,page([0,4,12,36]),"changed LOD"))
 assert(not h.begin(ticket,page([0,5,12,36]),schema))
 var bad = page([0,4,12,36])
 bad.shadow_mode = GeometryInstance3D.SHADOW_CASTING_SETTING_ON
 assert(not h.begin(ticket,bad,schema))
 assert(h.begin(ticket,page([0,4,12,36]),schema))
 assert(h.step(ticket,16,10000)==1)
 assert(not h.promote(ticket,[Vector3.ZERO],[40.0],false))
 assert(not h.promote(ticket,[Vector3.ZERO],[20.0],true))
 assert(not h.promote(ticket,[Vector3.ZERO],[INF],false))
 assert(not h.promote(ticket,[Vector3.ZERO],[0.0],false))
 assert(not h.promote(ticket,[Vector3.ZERO,Vector3(-20,0,0)],[20.0,20.0],true))
 assert(not h.promote(ticket,[Vector3.ZERO,Vector3(18,0,0)],[20.0,20.0],true))
 assert(visible(host)==[1,2,1])
 assert(h.promote(ticket,[Vector3.ZERO,Vector3(0.07,0,0)],[20.0,20.0],true))
 assert(visible(host)==[2,1,1] and keep.visible)
 assert(h.drain(4,10000)==0)
 assert(host.get_child_count()==3 and host.get_child(0)==keep)
 ticket=h.reserve()
 assert(h.begin(ticket,page([-36,-32,0,4,12]),schema))
 assert(h.step(ticket,1,10000)==0)
 var stale=ticket
 ticket=h.reserve()
 assert(h.step(stale,10,10000)==-1 and not h.install_covered(stale))
 assert(not h.begin(stale,page([36]),schema))
 assert(h.drain(1,10000)==0)
 bad=page([0,4,12,36,48])
 var last: Vector3i=bad.records[-1]
 bad.batches[last][3]=NAN
 assert(h.begin(ticket,bad,schema))
 assert(h.step(ticket,5,10000)==-1)
 assert(visible(host)==[2,1,1])
 ticket=h.reserve()
 assert(h.begin(ticket,page([0,4,12,36]),schema))
 assert(h.step(ticket,5,10000)==1)
 assert(h.promote(ticket,[Vector3.ZERO],[300.0],false))
 assert(host.get_child(0)==keep and h.count()==3)
 host.free()
 print("PASS anchored handoff, shared identities, invalid rows, no partial publication, stale reads, one-eye and stereo bounds")
 quit()
