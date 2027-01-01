import sys
sys.dont_write_bytecode=True

from heads import *
import cv2
cv2.setNumThreads(1)
cv2.ocl.setUseOpenCL(False)

roles={
'Nessa':('S_UpdoBuns',1,(.255,.118,.077)),
'Hale':('S_SlickBack',2,(.181,.086,.049)),
'Aster':('L_AfroCurly',2,(.104,.063,.045)),
'Galen':('S_RecedeMessy',2,(.594,.572,.543)),
'Iris':('M_BobBangs',1,(.088,.078,.129)),
'Ellis':('S_AfroFade',2,(.137,.084,.065)),
'Maris':('M_BobCurly',1,(.592,.401,.215)),
'Fenn':('M_Layered',2,(.379,.19,.097))}

legacy=Path.home()/'Documents/CoolGuyExport'

def knn(cloud,query,k):
    cv2.setRNGSeed(77)
    tree=cv2.flann_Index(np.ascontiguousarray(cloud,dtype='f4'),dict(algorithm=1,trees=3))
    return tree.knnSearch(np.ascontiguousarray(query,dtype='f4'),k,params={'checks':80})

def fit(name,style,head,color,glb,raw_dir,work):
    out=work/'hair';temp=work/'streams'
    src=Glb(legacy/f'SKM_Groom_Head_Legacy0{head}.glb')
    dst,where=Glb(glb),str(glb)
    mesh=Glb(raw_dir/f'Hair_{style}.glb')
    p=mesh.face()[0]
    skin=src.face()[0];ref=dst.meshes()['Skin']
    raw=mesh.attr(p,'POSITION');v=src.attr(skin,'POSITION');w=dst.attr(ref,'POSITION')
    # UV anchor correspondences on the original UE grooming scalp. Retain strand
    # depth, length and silhouette instead of projecting the entire style onto skin.
    ids,dist=knn(src.attr(skin,'TEXCOORD_0'),dst.attr(ref,'TEXCOORD_0'),1)
    ids=ids.ravel();dist=dist.ravel()
    delta=w-v[ids]
    keep=(dist<.001**2)&(w[:,1]>1.647)
    center=np.median(delta[keep],axis=0)
    keep&=(np.linalg.norm(delta-center,axis=1)<.060)
    assert keep.sum()>3000,(name,keep.sum())
    anchors=v[ids][keep]; shifts=delta[keep]
    ids,d=knn(anchors,raw,24)
    weights=1/(d+.00010)
    weights/=weights.sum(axis=1,keepdims=True)
    shift=(shifts[ids]*weights[:,:,None]).sum(1)
    # Damp extrapolation on loose ends. Preserve the gross translation even
    # on long hair where the nearest facial landmark may be far away.
    fade=np.clip((np.sqrt(d[:,0:1])-.028)/.10,0,1)
    xyz=raw+shift*(1-fade)+center*fade
    if name in ('Iris','Fenn'):
        # Recover crown volume on the two heads that project past the parting.
        crown=np.clip((xyz[:,1]-1.843)/.058,0,1)
        xyz[:,1]+=(.011 if name=='Fenn' else .005)*crown*crown*(3-2*crown)
    # Follow card normals but soften abrupt two-sided shading under the crown.
    n=mesh.attr(p,'NORMAL')
    radial=unit((xyz-np.array([0,1.792,-.006],dtype='f4'))*[1,.68,1]).astype('f4')
    sign=np.where((radial*n).sum(1,keepdims=True)<0,-1,1)
    normals=unit(.65*n+.35*sign*radial).astype('f4')
    t=mesh.attr(p,'TANGENT').copy()
    t[:,:3]=unit(t[:,:3]-(normals*t[:,:3]).sum(1,keepdims=True)*normals)
    uv=mesh.attr(p,'TEXCOORD_0')
    tri=mesh.arr(p['indices']).reshape(-1,3)[:,[0,2,1]]
    if name in ('Iris','Fenn'):
        # A thin root layer follows just the upper scalp, inside the visible
        # part line. Sample an opaque strand at every root-layer vertex.
        skinidx=dst.arr(ref['indices']).reshape(-1,3)[:,[0,2,1]]
        mask=(w[:,1] > (1.864 if name=='Fenn' else 1.873) + np.maximum(w[:,2]-.043,0)*.30)
        root=skinidx[mask[skinidx].all(1)]
        used,rootinv=np.unique(root,return_inverse=True)
        nn=unit(w[used]-np.array([0,1.810,0],dtype='f4'))
        tt=unit(np.cross(nn,np.array([0,0,1],dtype='f4')))
        atlas=np.asarray(Image.open(raw_dir/f'Hair_{style}.png').convert('RGB').resize((1024,1024),Image.Resampling.BOX))
        sample=cv2.blur(atlas[:,:,0],(5,5))
        y,x=np.unravel_index(sample.argmax(),sample.shape)
        tri=np.vstack([tri,rootinv.reshape(-1,3)+len(xyz)])
        xyz=np.vstack([xyz,w[used]+.0016*nn])
        normals=np.vstack([normals,nn])
        t=np.vstack([t,np.column_stack([tt,np.ones(len(used))])])
        uv=np.vstack([uv,np.tile([(x+.5)/1024,(y+.5)/1024],(len(used),1))])
    assert np.isfinite(xyz).all()and tri.max()<len(xyz)and 1.886<xyz[:,1].max()<2.13
    with (temp/(name+'.dat')).open('wb')as f:
        f.write(struct.pack('<II',len(xyz),tri.size))
        for x in (xyz,normals,t,uv):f.write(np.ascontiguousarray(x,dtype='<f4').tobytes())
        f.write(np.ascontiguousarray(tri,dtype='<i4').tobytes())
    return dict(style=style,head=sha(dst.blob),anchors=int(keep.sum()),vertices=len(xyz),triangles=len(tri))
