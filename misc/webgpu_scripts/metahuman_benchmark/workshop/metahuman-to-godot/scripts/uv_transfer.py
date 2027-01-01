"""Match oriented triangle corners across the half-precision editable UE LOD and VIX."""
from collections import defaultdict
from itertools import permutations
import numpy as np

def uvtriangles(m,p):
    uv=m.attr(p,'TEXCOORD_0')
    if not np.isfinite(uv).all() or np.max(np.abs(uv))>4:
        raise ValueError('UV layout mismatch: invalid range')
    keys=np.ascontiguousarray(uv.astype('<f2')).view('<u4').ravel()
    ix=m.arr(p['indices']).reshape(-1,3)
    if ix.max()>=len(uv):raise ValueError('triangle index out of range')
    tiles=defaultdict(list)
    for verts,raw in zip(ix.tolist(),keys[ix].tolist()):
        # Canonicalize by cyclic rotation, never by reversing winding.
        k=min(range(3),key=lambda j:raw[j:]+raw[:j])
        key=tuple(raw[k:]+raw[:k])
        if len(set(key))==1:raise ValueError('One triangle has no UV identity')
        tiles[key].append(verts[k:]+verts[:k])
    return tiles

def match(base,ref,src,prim,name):
    old=base.attr(ref,'POSITION');new=src.attr(prim,'POSITION')
    if old.shape!=new.shape or not np.isfinite(new).all():
        raise ValueError(f'{name} triangle vertex count mismatch')
    ca=old-old.mean(0); cb=new-new.mean(0)
    a=uvtriangles(base,ref);b=uvtriangles(src,prim)
    if a.keys()!=b.keys():raise ValueError(f'{name} UV layout mismatch in triangle signatures')
    # Resolve tiny overlapping UV islands by topology before using spatial distance.
    # Unique triangles provide exact corner correspondences even on a reshaped jaw.
    known=defaultdict(set)
    for key,faces in a.items():
        if len(faces)==len(b[key])==1:
            for i,j in zip(faces[0],b[key][0]):known[i].add(j)
    dst=[];source=[]
    for key,faces in a.items():
        options=b[key]
        if len(options)!=len(faces)or len(options)>4:
            raise ValueError(f'{name} triangle multiplicity mismatch')
        if len(options)>1:
            # Two eye shells share the entire UV tile. Pair them by eye side.
            x=ca[faces]
            def score(perm):
                votes=sum(j in known[i] for va,vb in zip(faces,perm) for i,j in zip(va,vb))
                return (-votes,np.sum((x-cb[list(perm)])**2))
            options=min(permutations(options),key=score)
        for fa,fb in zip(faces,options):
            dst.extend(fa);source.extend(fb)
    dst=np.asarray(dst);source=np.asarray(source)
    if len(np.unique(dst))!=len(old)or len(np.unique(source))!=len(new):
        raise ValueError(f'{name} missing triangle corners')
    # Seam duplication can differ, even though the triangles coincide. Each destination
    # vertex may use several source indices only if they occupy the same physical point.
    mapping=np.zeros(len(old),dtype=np.int64)
    mapping[dst]=source
    separation=np.linalg.norm(new[mapping[dst]]-new[source],axis=1)
    worst=float(separation.max())
    if worst>0.0001:
        raise ValueError(f'{name} ambiguous triangle correspondence, {worst:.6f}m')
    return mapping,{'method':'oriented_uv16','triangles':len(dst)//3,'split_corners':int((mapping[dst]!=source).sum()),
                    'max_corner_error_m':worst,'reordered_vertices':int((mapping!=np.arange(len(old))).sum())}
