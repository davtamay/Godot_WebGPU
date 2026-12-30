extends RefCounted
## Transactional, overlapping anchored-field pages. One immutable local space.
## All calls belong on the scene thread, outside draw submission and signals.
## Consume only digest-verified AnchoredField instances with static, unshadowed
## geometry that stays inside its mesh AABB. Schema identifies geometry,
## materials and LOD data. The page must be complete before begin().
var _host: Node3D
var _schema := ""
var _epoch := 0
var _live := {}
var _pending := {}
var _retired: Array = []

func _init(host: Node3D):
 _host = host

func reserve() -> int:
 # Late reads cannot replace the newer transaction.
 _epoch += 1
 _abandon()
 return _epoch

func _abandon():
 if _pending.is_empty():
  return
 var fresh: Array = _pending.fresh
 for key in fresh:
  if _pending.next.has(key):
   _retired.append(_pending.next[key].part)
 _pending.clear()

func begin(ticket: int, page, schema: String) -> bool:
 if ticket != _epoch or ticket <= 0 or not _pending.is_empty() or not is_instance_valid(_host):
  return false
 if schema.is_empty() or (not _live.is_empty() and _schema != schema):
  return false
 if not page or page.cursor != 0 or page.shadow_mode != GeometryInstance3D.SHADOW_CASTING_SETTING_OFF:
  return false
 if page.batches.is_empty() or page.records.size() != page.batches.size():
  return false
 var next := {}
 var fresh := []
 var removed := []
 var out_bounds := AABB()
 var total := 0
 for key in page.batches:
  if not key is Vector3i or not page.variants.get(key.x) is Mesh:
   return false
  var rows = page.batches[key]
  if not rows is PackedFloat32Array or rows.is_empty() or rows.size() % 12:
   return false
  total += rows.size() / 12
  if _live.has(key):
   var same = _live[key]
   if same.rows != rows or not is_instance_valid(same.part) or same.part.get_parent() != _host:
    return false
   next[key] = same
  else:
   fresh.append(key)
 if total != page.positions:
  return false
 for key in _live:
  if not next.has(key):
   out_bounds = _live[key].bounds if removed.is_empty() else out_bounds.merge(_live[key].bounds)
   removed.append(key)
 _pending = {"next": next, "page": page, "fresh": fresh, "removed": removed, "cursor": 0, "schema": schema, "out_bounds": out_bounds, "in_bounds": AABB()}
 return true

func _make_part(key: Vector3i) -> bool:
 var rows: PackedFloat32Array = _pending.page.batches[key]
 var model: Mesh = _pending.page.variants[key.x]
 var box := model.get_aabb()
 if not box.is_finite() or not box.has_surface():
  return false
 var bounds := AABB()
 for off in range(0, rows.size(), 12):
  var pose := Transform3D(
   Vector3(rows[off], rows[off+4], rows[off+8]),
   Vector3(rows[off+1], rows[off+5], rows[off+9]),
   Vector3(rows[off+2], rows[off+6], rows[off+10]),
   Vector3(rows[off+3], rows[off+7], rows[off+11]))
  if not pose.is_finite():
   return false
  var item := pose * box
  if not item.is_finite():
   return false
  bounds = item if off == 0 else bounds.merge(item)
 var mm := MultiMesh.new()
 mm.transform_format = MultiMesh.TRANSFORM_3D
 mm.mesh = model
 mm.instance_count = rows.size() / 12
 mm.buffer = rows
 var part := MultiMeshInstance3D.new()
 part.multimesh = mm
 part.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
 part.hide()
 _host.add_child(part)
 _pending.in_bounds = bounds if _pending.cursor == 0 else _pending.in_bounds.merge(bounds)
 _pending.next[key] = {"rows": rows, "part": part, "bounds": bounds}
 return true

## Return -1 for rejected, 0 for unfinished, 1 for ready.
func step(ticket: int, count: int, usec: int) -> int:
 if ticket != _epoch or _pending.is_empty() or count < 1 or usec < 1:
  return -1
 if not is_instance_valid(_host):
  _abandon()
  return -1
 var stop := Time.get_ticks_usec() + usec
 for _i in count:
  if _pending.cursor >= _pending.fresh.size():
   break
  if not _make_part(_pending.fresh[_pending.cursor]):
   _abandon()
   return -1
  _pending.cursor += 1
  if Time.get_ticks_usec() >= stop:
   break
 return 1 if _pending.cursor == _pending.fresh.size() else 0

## Install only behind a cover (initial page or deliberate teleport).
func install_covered(ticket: int) -> bool:
 if not _ready(ticket):
  return false
 return _commit()

func _ready(ticket: int) -> bool:
 return ticket == _epoch and not _pending.is_empty() and is_instance_valid(_host) and _pending.cursor == _pending.fresh.size()

## Each sphere encloses every possible visible point for one eye, including
## near/far corners and late-pose allowance. Clip far alone is insufficient.
## Centers are world-space. Turning the camera cannot invalidate this test.
func promote(ticket: int, centers: Array, radii: Array, stereo: bool) -> bool:
 if not _ready(ticket) or _live.is_empty():
  return false
 if centers.size() != (2 if stereo else 1) or radii.size() != centers.size():
  return false
 for i in centers.size():
  if not centers[i] is Vector3 or not centers[i].is_finite():
   return false
  if not (radii[i] is float or radii[i] is int) or not is_finite(radii[i]) or radii[i] <= 0:
   return false
 var tf := _host.global_transform if _host.is_inside_tree() else _host.transform
 if not tf.is_finite() or (not _host.is_inside_tree() and _host.get_parent() is Node3D):
  return false
 # Most crossings leave and gain disjoint strips. When the union spans
 # both sides of an eye, fall back to exact per-tile tests.
 if not _pending.removed.is_empty() and not _safe(tf * _pending.out_bounds, centers, radii):
  for key in _pending.removed:
   if not _safe(tf * _live[key].bounds, centers, radii):
    return false
 if not _pending.fresh.is_empty() and not _safe(tf * _pending.in_bounds, centers, radii):
  for key in _pending.fresh:
   if not _safe(tf * _pending.next[key].bounds, centers, radii):
    return false
 return _commit()

func _safe(box: AABB, centers: Array, radii: Array) -> bool:
 if not box.is_finite():
  return false
 for i in centers.size():
  var center: Vector3 = centers[i]
  var nearest := center.clamp(box.position, box.end)
  var pad := 0.05 + maxf(box.position.length(), box.end.length()) * 0.000004
  if nearest.distance_to(center) <= radii[i] + pad:
   return false
 return true

func _commit() -> bool:
 # Single scene tick. An overlap keeps the same node, buffer and transforms.
 for key in _pending.removed:
  var part = _live[key].part
  if not is_instance_valid(part) or part.get_parent() != _host:
   return false
 for key in _pending.next:
  var part = _pending.next[key].part
  if not is_instance_valid(part) or part.get_parent() != _host:
   return false
 for key in _pending.removed:
  var part = _live[key].part
  part.hide()
  _retired.append(part)
 for key in _pending.fresh:
  _pending.next[key].part.show()
 _live = _pending.next
 _schema = _pending.schema
 _pending.clear()
 _epoch += 1
 return true

## Release hidden parts in small slices. Call even if no transition is queued.
func drain(count: int, usec: int) -> int:
 if count < 1 or usec < 1:
  return _retired.size()
 var stop := Time.get_ticks_usec() + usec
 for _i in count:
  if _retired.is_empty():
   break
  var part = _retired.pop_back()
  if is_instance_valid(part):
   part.free()
  if Time.get_ticks_usec() >= stop:
   break
 return _retired.size()

func count() -> int:
 return _live.size()
