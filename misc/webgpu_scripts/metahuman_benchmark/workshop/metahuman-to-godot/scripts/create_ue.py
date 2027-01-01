"""Execute inside a dedicated UE 5.9 editor. Only new local assets under /Game/Workshop."""
import unreal as u
import json,os,re,pathlib,math,hashlib
root=pathlib.Path(os.environ['MH_JOB']).resolve()
jobs=json.loads((root/'characters.json').read_text('utf8'))
if not isinstance(jobs,list) or not 1<=len(jobs)<=8: raise ValueError("Use 1 to 8 characters")
a=u.EditorAssetLibrary
s=u.get_editor_subsystem(u.MetaHumanCharacterEditorSubsystem)
def guided_edits(pts,preset,ratios):
 # UE 5.9 preview control indices vary by template. Refuse untested layouts.
 profiles={'Victor':(93,(22,18),(33,19),(48,32),(67,45),(1,28),62,64,50),
           'Isaiah':(90,(22,18),(33,19),(48,32),(67,45),(1,28),62,64,50),
           'Ada':(79,(22,18),(33,19),(48,32),(67,45),(1,28),62,64,50),
           'Zuri':(79,(22,18),(33,19),(48,32),(67,45),(1,28),62,64,50),
           'Aoi':(81,(22,18),(33,19),(48,32),(67,45),(1,28),62,64,50),
           'Walter':(91,(22,18),(33,19),(48,32),(67,45),(1,28),62,64,50),
           'Etta':(101,(22,18),(33,19),(47,32),(66,45),(1,28),61,63,49),
           'Mateo':(85,(22,18),(33,19),(48,32),(67,45),(1,28),62,64,50),
           'Bruce':(103,(20,16),(31,17),(46,30),(65,43),(1,26),60,62,48)}
 size,outer,eye,mouth,nose,jaw,chin,tip,lip=profiles[preset]
 if size!=len(pts):raise ValueError('Recalibrate the landmark map for this template')
 def width(pair):return pts[pair[1]].x-pts[pair[0]].x
 scale=width(outer)
 z=(pts[outer[0]].z+pts[outer[1]].z)/2
 if not (7.5<scale<12 and pts[chin].z<pts[lip].z<pts[tip].z<z and
         2<width(eye)<4.8 and 2<width(nose)<6 and 4<width(mouth)<8 and 10<width(jaw)<18):
  raise ValueError('Unrecognized landmarks')
 def delta(key,baseline,gain=.32):
  ratio=ratios[key]
  if not .05<ratio<2.8:raise ValueError('Invalid proportion')
  # Convert image ratios to centimeters. Dampen changes to tolerate perspective.
  return round(max(-.28,min(.28,(ratio*scale-baseline)*gain)),5)
 shifts={}
 for key,pair in [('mouth',mouth),('eye_gap',eye),('nose',nose),('jaw',jaw)]:
  dx=delta(key,width(pair),.22)
  for i,sign in zip(pair,[-1,1]):shifts[str(i)]=[sign*dx,0,0]
 for key,idx,ids in [('lip_height',lip,[lip,*mouth]),('chin',chin,[chin]),('nose_height',tip,[tip,*nose])]:
  dz=-delta(key,z-pts[idx].z,.25)
  for i in ids:shifts.setdefault(str(i),[0,0,0])[2]=dz
 return shifts
def run(recipe):
 name=recipe['name']
 preset=recipe['preset']
 if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{1,42}',name) or not re.fullmatch(r'[A-Za-z][A-Za-z-]{1,25}',preset):raise ValueError("Invalid asset name")
 dst='/Game/Workshop/'+name
 out=root/name
 src='/MetaHumanCharacter/Optional/Presets/'+preset
 if not a.does_asset_exist(src) or a.does_asset_exist(dst) or out.exists():raise ValueError("Missing preset or destination exists: "+name)
 out.mkdir()
 c=a.duplicate_asset(src,dst)
 previous={m.get_path_name() for m in u.ObjectIterator(u.SkeletalMesh)}
 if not c or not s.try_add_object_to_edit(c):raise RuntimeError("Could not open "+name)
 try:
  vals=guided_edits(list(s.get_face_landmarks(c)),preset,recipe['proportions']) if 'proportions' in recipe else {}
  if vals:
   points=list(s.get_face_landmarks(c))
   (out/'adjustments.json').write_text(json.dumps(vals))
   indices=[];deltas=[]
   for idx,xyz in vals.items():
    if not str(idx).isdigit() or not 0<=int(idx)<len(points) or len(xyz)!=3 or any(not math.isfinite(v) or abs(v)>.35 for v in xyz):raise ValueError("Unexpected landmark")
    indices.append(int(idx));deltas.append(u.Vector(*xyz))
   s.translate_face_landmarks(character=c,landmark_indices=indices,deltas=deltas)
   s.commit_face_state(character=c)
   actual=list(s.get_face_landmarks(c))
   if not any(abs(v.x-w.x)+abs(v.z-w.z)>1e-4 for v,w in zip(points,actual)):raise RuntimeError('No measurable movement')
  s.assemble_for_preview(character=c)
  faces=[m for m in u.ObjectIterator(u.SkeletalMesh) if ':MetaHumanCharacterEditorSubsystem_' in m.get_path_name() and '.FaceMesh_' in m.get_path_name() and m.get_path_name() not in previous]
  if len(faces)!=1:raise RuntimeError('Require exactly one fresh face mesh '+str(faces))
  f=faces[0]
  opt=u.GLTFExportOptions()
  opt.bake_material_inputs=u.GLTFMaterialBakeMode.DISABLED
  opt.texture_image_format=u.GLTFTextureImageFormat.NONE
  opt.export_vertex_colors=True
  opt.export_vertex_skin_weights=True
  opt.export_morph_targets=False
  opt.default_level_of_detail=1
  target=out/'head.glb'
  u.GLTFExporter.export_to_gltf(f,str(target),opt,set())
  raw=target.read_bytes()
  if raw[:4]!=b'glTF' or len(raw)<500000:raise RuntimeError("Incomplete GLB")
  pts=[[p.x,p.y,p.z] for p in s.get_face_landmarks(c)]
  (out/'landmarks.json').write_text(json.dumps(pts))
  u.log('MH730 exported '+str(target)+' '+str(len(raw)))
 finally:
  if s.is_object_added_for_editing(c):s.remove_object_to_edit(c)
 if not a.save_loaded_asset(c,only_if_is_dirty=False):raise RuntimeError('Save failed')
 (out/'receipt.json').write_text(json.dumps(dict(asset=dst,preset=src,sha256=hashlib.sha256(raw).hexdigest(),engine=u.SystemLibrary.get_engine_version(),kind="local edit mesh",landmarksAdjusted=len(vals)),indent=2))
for job in jobs:run(job)
u.log('MH730 complete')
