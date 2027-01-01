"""Transfer a matching Unreal 5.9 MetaHuman face onto a VIX rig, CPU only."""
from pathlib import Path
import argparse, json, struct, hashlib, re, shutil
import numpy as np
from PIL import Image

def check(ok, message):
    if not ok:
        raise ValueError(message)

def sha(data):
    return hashlib.sha256(data).hexdigest()

class Glb:
    def __init__(self, path):
        self.blob=bytearray(path.read_bytes())
        magic,ver,size,n,typ=struct.unpack_from('<4sIII4s',self.blob)
        check(magic==b'glTF' and ver==2 and size==len(self.blob) and typ==b'JSON','Expected GLB v2')
        self.doc=json.loads(self.blob[20:20+n])
        length,kind=struct.unpack_from('<I4s',self.blob,20+n)
        self.base=28+n
        check(kind==b'BIN\0' and self.base+length==size and len(self.doc['buffers'])==1,'One GLB BIN required')
    def arr(self,i):
        a=self.doc['accessors'][i]
        check('sparse' not in a and 'bufferView'in a,'Sparse or missing accessor')
        v=self.doc['bufferViews'][a['bufferView']]
        t=np.dtype({5126:'<f4',5125:'<u4',5123:'<u2',5121:'u1',5120:'i1',5122:'<i2'}[a['componentType']])
        n={'VEC2':2,'VEC3':3,'VEC4':4,'SCALAR':1,'MAT4':16}[a['type']]
        off=a.get('byteOffset',0);width=t.itemsize*n;step=v.get('byteStride',width)
        check(step>=width and off>=0 and off+(a['count']-1)*step+width<=v['byteLength'],'Bad accessor range')
        return np.ndarray((a['count'],n),t,self.blob,self.base+v.get('byteOffset',0)+off,(step,t.itemsize))
    def attr(self,p,k):
        return self.arr(p['attributes'][k])
    def meshes(self):
        return {m['name']:m['primitives'][0] for m in self.doc['meshes']}
    def face(self):
        return self.doc['meshes'][0]['primitives']

    def save(self,path):
        # Keep the original BIN layout so every untouched accessor, animation channel
        # and skin remains byte-identical, even for interleaved vertex buffers.
        header=json.dumps(self.doc,ensure_ascii=False,allow_nan=False,separators=(',',':')).encode()
        header+=b' '*(-len(header)%4)
        tail=self.blob[self.base-8:]
        path.write_bytes(struct.pack('<4sIII4s',b'glTF',2,20+len(header)+len(tail),len(header),b'JSON')+header+tail)

# Slot IDs in Unreal's GLB are not semantic: the known Skin slot is labelled
# MI_Teeth_Baked. Validate actual index and UV buffers against the carrier instead.
SLOTS={'Skin':0,'Teeth':1,'EyeL':3,'EyeR':4,'EyeShell':5,'Lashes':6,'Cartilage':8}
import os
PROJECT=Path(os.environ.get('MH_WORKSPACE','.'))/'vix/project722'

def unit(v):
    length=np.linalg.norm(v,axis=1,keepdims=True)
    check(np.isfinite(length).all() and length.min()>1e-6,'Invalid directions')
    return v/length

def eye_center(attrs):
    l,r=(attrs[k]['POSITION'].mean(axis=0,dtype=np.float64)for k in ('EyeL','EyeR'))
    check(0.035<l[0]-r[0]<0.095 and abs(l[1]-r[1])<.01,'Unexpected axis, pose, scale or eyes')
    return ((l+r)*.5).astype('f4')

def faces(base,src,audit=None):
    check(len(src.doc['meshes'])==1 and len(src.face())==9,'Expected UE 5.9 nine-section CoolGuy-compatible LOD')
    check(len(base.doc['skins'])==1 and len(base.doc['skins'][0]['joints'])==80,'Expected VIX 80-bone rig')
    check('Idle-loop'in [a['name']for a in base.doc['animations']],'Missing VIX Idle-loop')
    result={};orig={}
    for name,idx in SLOTS.items():
        p=src.face()[idx]; ref=base.meshes()[name]
        check(p.get('mode',4)==4 and 'indices'in p, f'{name} triangle type mismatch')
        check(p.get('targets') is None,'Export with morph targets off')
        uv=src.attr(p,'TEXCOORD_0'); uvref=base.attr(ref,'TEXCOORD_0')
        same=uv.shape==uvref.shape and np.max(np.abs(uv-uvref))<1e-5 and np.array_equal(src.arr(p['indices']),base.arr(ref['indices']))
        indices=None
        if same:info={'method':'identity','triangles':len(base.arr(ref['indices']))//3}
        else:
            from uv_transfer import match
            indices,info=match(base,ref,src,p,name)
        if audit is not None:audit[name]=info
        result[name]={};orig[name]={}
        for k in ['POSITION','NORMAL','TANGENT']:
            a=src.attr(p,k); b=base.attr(ref,k)
            check(a.dtype==b.dtype==np.dtype('f4') and a.shape==b.shape and np.isfinite(a).all(),f'{name} invalid {k}')
            result[name][k]=a if indices is None else a[indices]
            orig[name][k]=b.copy()
    return orig,result

def groom_delta(points,surface,delta):
    import cv2
    cv2.setNumThreads(1)
    cv2.setRNGSeed(0)
    tree=cv2.flann_Index(np.ascontiguousarray(surface),dict(algorithm=1,trees=3))
    idx,dist=tree.knnSearch(np.ascontiguousarray(points),12,params={'checks':96})
    w=1/(dist+0.000016)
    return (delta[idx]*w[:,:,None]).sum(axis=1)/w.sum(axis=1,keepdims=True)

def transfer(base,src):
    audit={}
    old,new=faces(base,src,audit)
    offset=eye_center(old)-eye_center(new)
    same=all(np.array_equal(new[n]['POSITION'],old[n]['POSITION'])and
             all(np.allclose(new[n][k],old[n][k],rtol=0,atol=1e-6)for k in ('NORMAL','TANGENT')) for n in SLOTS)
    report={'source_sections':SLOTS,'correspondence':audit,'eye_offset_m':offset.tolist(),'identity_geometry':same,
            'bones':80,'animation':'Idle-loop','changed':{}}
    if same:return report
    def assign(name,k,v):
        p=base.meshes()[name];dest=base.attr(p,k)
        check(np.isfinite(v).all(),'Nonfinite result')
        dest[:]=v
        if k=='POSITION':
            a=base.doc['accessors'][p['attributes'][k]]
            a.update(min=dest.min(axis=0).tolist(),max=dest.max(axis=0).tolist())
    for name in SLOTS:
        a=old[name];b=new[name]
        y=a['POSITION'][:,1:2]
        # Protect the neckline and lower seam under the original shirt.
        w=np.clip((y-1.604)/.071,0,1)
        w=w*w*(3-2*w)
        delta=(b['POSITION']+offset-a['POSITION'])*w
        peak=float(np.linalg.norm(delta,axis=1).max())
        check(peak<.105,f'{name}: implausible {peak:.3f}m displacement; check pose, scale or topology')
        normal=unit((1-w)*a['NORMAL']+w*b['NORMAL'])
        tangent=a['TANGENT'].copy()
        t=(1-w)*tangent[:,:3]+w*b['TANGENT'][:,:3]
        tangent[:,:3]=unit(t-(normal*t).sum(axis=1,keepdims=True)*normal)
        tangent[:,3]=np.where(w[:,0]<.5,a['TANGENT'][:,3],b['TANGENT'][:,3])
        keep=w[:,0]==0
        normal[keep]=a['NORMAL'][keep];tangent[keep]=a['TANGENT'][keep]
        assign(name,'POSITION',a['POSITION']+delta)
        assign(name,'NORMAL',normal)
        assign(name,'TANGENT',tangent)
        report['changed'][name]=peak
    skin=old['Skin']['POSITION']
    select=skin[:,1]>=1.635
    displacements=base.attr(base.meshes()['Skin'],'POSITION')-skin
    for name in ['Hair','Eyebrows','Mustache']:
        p=base.attr(base.meshes()[name],'POSITION')
        shift=groom_delta(p,skin[select],displacements[select])
        assign(name,'POSITION',p+shift)
        report['changed'][name]=float(np.linalg.norm(shift,axis=1).max())
    return report

def settings(source,target,prefix):
    # Retain the template import settings. Never reuse the old resource UID.
    # Godot names its private import cache by the MD5 of the exact res:// path.
    text=source.read_text()
    old=re.search(r'^source_file="(res://[^"]+)"',text,re.M).group(1)
    new='res://'+prefix+'/'+target.name.removesuffix('.import')
    cache=lambda path:hashlib.md5(path.encode(),usedforsecurity=False).hexdigest()
    check(cache(old) in text,'Unexpected Godot import naming')
    text=re.sub(r'^uid="[^"]*"\n','',text,flags=re.M)
    text=text.replace(cache(old),cache(new)).replace(old,new)
    target.write_text(text,encoding='utf-8')

def texture(name,src,dst):
    with Image.open(src)as img:
        check(max(img.size)<=8192 and img.width==img.height and img.mode in ['RGB','RGBA'],f'Invalid texture {src.name}')
        if name=='rough':
            mapped=img.getchannel('G').resize((1024,1024),Image.Resampling.BOX)
        elif name=='color':
            mapped=img.convert('RGB').resize((2048,2048),Image.Resampling.LANCZOS)
        else:
            v=np.asarray(img.convert('RGB').resize((2048,2048),Image.Resampling.BOX),dtype='f4')/127.5-1
            v[:,:,1]*=-1
            v[:,:,2]=np.sqrt(np.clip(1-(v[:,:,:2]**2).sum(axis=2),0,1))
            v/=np.maximum(np.linalg.norm(v,axis=2,keepdims=True),1e-6)
            mapped=Image.fromarray(np.rint(np.clip((v+1)*127.5,0,255)).astype('u1'))
        mapped.save(dst,compress_level=2)

def convert(project,source,textures,out,name):
    check(re.fullmatch(r'[a-zA-Z][a-zA-Z0-9_-]{0,47}',name),'Unsafe actor folder name')
    check(not out.exists(),'Output must be a new directory')
    project=project.resolve()
    check(not out.resolve().is_relative_to(project),'Create a separate overlay, outside the source project')
    original=project/'coolguy.glb'
    base=Glb(original);src=Glb(source)
    result=transfer(base,src)
    prefix='actors/'+name
    root=out/prefix
    scene=(project/'actor.tscn').read_text()
    material=(project/'mat/skin_fast.tres').read_text()
    check(scene.count('res://coolguy.glb')==1 and scene.count('res://mat/skin_fast.tres')==1,'VIX scene mismatch')
    maps={'color':'BC','rough':'SRMF','normal':'N'}
    inputs={}
    if textures:
        for k,field in maps.items():
            path=textures/('T_Head_LOD1_'+field+'_VT.png')
            check(path.is_file(),f'Missing {path}')
            inputs[k]=path
    root.mkdir(parents=True)
    glb=root/'coolguy.glb'
    if result['identity_geometry']:shutil.copyfile(original,glb)
    else:base.save(glb)
    settings(project/'coolguy.glb.import',root/'coolguy.glb.import',prefix)
    paths={f'res://{prefix}/coolguy.glb':sha(glb.read_bytes())}
    for k,path in inputs.items():
        dst=root/f'skin_{k}.png'
        texture(k,path,dst)
        settings(project/'tex'/(dst.name+'.import'),root/(dst.name+'.import'),prefix)
        material=material.replace('res://tex/'+dst.name,'res://'+prefix+'/'+dst.name)
        paths['res://'+prefix+'/'+dst.name]=sha(dst.read_bytes())
    scene=scene.replace('res://coolguy.glb','res://'+prefix+'/coolguy.glb').replace('res://mat/skin_fast.tres','res://'+prefix+'/skin_fast.tres')
    (root/'actor.tscn').write_text(scene,encoding='utf-8')
    (root/'skin_fast.tres').write_text(material,encoding='utf-8')
    result.update(actor='res://'+prefix+'/actor.tscn',original=sha(original.read_bytes()),source=sha(source.read_bytes()),
        textures={k:sha(v.read_bytes())for k,v in inputs.items()},outputs=paths)
    (out/'conversion.json').write_text(json.dumps(result,indent=2)+'\n')
    return result

if __name__=='__main__':
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('source',type=Path,help='UE SKM_*_FaceMesh.glb')
    ap.add_argument('name',help='Unique actor name')
    ap.add_argument('out',type=Path,help='New overlay directory')
    ap.add_argument('--project',type=Path,default=PROJECT)
    ap.add_argument('--textures',type=Path,help='Directory of baked T_Head_LOD1_*_VT.png maps. Omit for unchanged VIX skin.')
    a=ap.parse_args()
    print(json.dumps(convert(a.project,a.source,a.textures,a.out,a.name),indent=2))
