"""Layer a new actor over one named role in an existing M730 cast. Leave the template intact."""
import argparse,json,re,subprocess,shutil
from pathlib import Path
import fit_hair
from heads import sha

ap=argparse.ArgumentParser(description=__doc__)
ap.add_argument('name')
ap.add_argument('look',choices=list(fit_hair.roles))
for key in ['job','workspace','project']:ap.add_argument('--'+key,required=True,type=Path)
a=ap.parse_args()
skill=Path(__file__).resolve().parent
name=a.name
templates=a.workspace/'mh730/overlay'
editor=a.workspace/'native722/eng/bin/godot.windows.editor.x86_64.console.exe'
if not re.fullmatch('[A-Za-z][A-Za-z0-9_]{1,42}',name) or name.casefold() in {s.casefold() for s in fit_hair.roles}:raise ValueError('Use a fresh name distinct from the template names')
if not __debug__ or not editor.is_file():raise RuntimeError('Require validation and the local editor')
project=a.project.resolve()
src=project/'actors'/name/'coolguy.glb'
report=json.loads((a.job/'game/conversion.json').read_text())
if sha(src.read_bytes())!=report['outputs']['res://actors/'+name+'/coolguy.glb']:raise ValueError('Staging actor does not match the conversion')
target=a.job/'styled'
work=a.job/'fitting'
if target.exists() or work.exists():raise ValueError('Refuse to overwrite a style')
work.mkdir()
(work/'hair').mkdir()
(work/'streams').mkdir()
(work/'project.godot').write_text('config_version=5\n')
details=fit_hair.fit(a.look,*fit_hair.roles[a.look],src,a.workspace/'hair730/raw',work)
def godot(path,operation,args):
    r=subprocess.run([editor,'--headless','--path',path,*args],capture_output=True,timeout=180,creationflags=subprocess.CREATE_NO_WINDOW)
    log=r.stdout+r.stderr
    (work/(operation+'.log')).write_bytes(log)
    if r.returncode or b'ERROR:' in log: raise RuntimeError(operation+' failed, read '+str(work))
godot(work,'hair',['--script',skill/'bake_hair.gd'])
godot(project,'import',['--editor','--import'])
faces=work/'faces'
faces.mkdir()
godot(project,'face',['--script',skill/'heads_only.gd','--',faces,name])
if not (faces/(name+'.scn')).is_file():raise ValueError('Missing compact head')
# The patched role selects a new compact head. Its reference groom keeps the
# original style, atlas and shader, with geometry refitted to the new head.
s=(templates/'mh_crowd.gd').read_text()
if s.count('"'+a.look+'"')!=1:raise ValueError('Unknown template layout')
s=s.replace('"'+a.look+'"','"'+name+'"').replace('.apply(rig.sk,name)', '.apply(rig.sk,"'+a.look+'" if name=="'+name+'" else name)')
if 'if name=="'+name+'"' not in s:raise ValueError('Unknown groom attachment API')
target.mkdir()
shutil.copytree(faces,target/'faces')
shutil.copytree(work/'hair',target/'hair')
(target/'mh_crowd.gd').write_text(s,encoding='utf8')
details.update(actor=name,look=a.look,base=str(templates),overlay=str(target))
(a.job/'style.json').write_text(json.dumps(details,indent=2))
print('Fitted overlay',target)
