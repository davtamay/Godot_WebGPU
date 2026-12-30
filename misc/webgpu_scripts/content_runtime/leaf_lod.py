"""Offline LOD indices for a static triangular UV surface. Never move a UV boundary."""
from collections import Counter
import argparse
import json
from pathlib import Path
import numpy as np

def cross(a,b):
    return a[...,0]*b[...,1]-a[...,1]*b[...,0]

def edges(tris):
    return np.vstack([tris[:,[0,1]],tris[:,[1,2]],tris[:,[2,0]]])

def boundary(tris):
    e=edges(tris)
    counts=Counter(map(tuple,e))
    if max(counts.values())!=1:raise ValueError('Non-manifold oriented edges')
    return {(a,b) for a,b in counts if (b,a) not in counts}

def fan_error(old,new,v):
    # Each map from UV to position or normal is affine on each triangle.
    # Extremes of the difference norm occur at original vertices, new vertices
    # or edge intersections. The only removed vertex is the center of this fan.
    uv=v[:,3:5]
    pt=uv[old[0,0]]
    a,b,c=uv[new].transpose(1,0,2)
    det=cross(b-a,c-a)
    if np.any(det<1e-10):return None
    u=cross(pt-a,c-a)/det
    w=cross(b-a,pt-a)/det
    hits=np.where((u>=-1e-8)&(w>=-1e-8)&(u+w<=1+1e-8))[0]
    if not len(hits):return None
    # Keep all original faces front-facing in object space.
    p,q,r=v[new,:3].transpose(1,0,2)
    normal=np.cross(q-p,r-p)
    x,y,z=v[old,:3].transpose(1,0,2)
    before=np.cross(y-x,z-x).sum(axis=0)
    if np.any(normal@before<=0):return None
    delta=v[new[:,0]]*(1-u-w)[:,None]+v[new[:,1]]*u[:,None]+v[new[:,2]]*w[:,None]-v[old[0,0]]
    # Only interior fan spokes can intersect in the interior.
    radial=uv[old[:,1]]-pt
    target=uv[new[0,0]]
    out=uv[new[:,1:]].reshape(-1,2)-target
    area=cross(radial[:,None],out[None,:])
    valid=np.abs(area)>1e-14
    denom=np.where(valid,area,1)
    t=cross(target-pt,out)[None,:]/denom
    h=cross(target-pt,radial)[:,None]/denom
    i,j=np.where(valid&(t>=0)&(t<=1)&(h>=0)&(h<=1))
    old_v=v[old[0,0]]
    new_v=v[new[0,0]]
    left=old_v+(v[old[i,1]]-old_v)*t[i,j,None]
    right=new_v+(v[new[:,1:].ravel()[j]]-new_v)*h[i,j,None]
    deviations=np.vstack([delta[hits],left-right])
    return np.array([np.linalg.norm(deviations[:,sl],axis=1).max() for sl in (slice(0,3),slice(5,8))])

def simplify(vertices,indices,error,normal_error):
    v=np.array(vertices,dtype=float)
    tris=np.array(indices,dtype=int).reshape(-1,3)
    if not np.isfinite(v).all() or v.shape[1]!=8 or tris.min()<0 or tris.max()>=len(v):
        raise ValueError('Invalid mesh')
    start=boundary(tris)
    locked=set(k for edge in start for k in edge)
    # Never collapse coincident vertices at hard normal splits or UV seams.
    counts=Counter(map(tuple,v[:,:3]))
    locked.update(i for i,x in enumerate(v) if counts[tuple(x[:3])]>1)
    uv=v[tris,3:5]
    locked.update(tris[cross(uv[:,1]-uv[:,0],uv[:,2]-uv[:,0])<=1e-10].ravel())
    alive=np.ones(len(tris),bool)
    bounds=np.zeros((len(tris),2))
    limit=np.array([error,normal_error])
    if not np.all(np.isfinite(limit)&(limit>0)): raise ValueError('Invalid limits')
    def candidate(i):
        rows=np.where(alive & np.any(tris==i,axis=1))[0]
        if len(rows)<3:return
        fan=tris[rows]
        shift=np.argmax(fan==i,axis=1)
        old=np.take_along_axis(fan,(np.arange(3)[None,:]+shift[:,None])%3,axis=1)
        loop=dict(old[:,1:])
        if len(loop)!=len(rows) or set(loop)!=set(loop.values()):return
        ptr=next(iter(loop))
        for k in range(len(rows)):
            if ptr not in loop:return
            ptr=loop.pop(ptr)
        # Exact triangulation of the same UV disk needs a single-turn fan.
        spokes=v[old[:,1:],3:5]-v[i,3:5]
        rad=np.arctan2(cross(spokes[:,0],spokes[:,1]),(spokes[:,0]*spokes[:,1]).sum(axis=1))
        if np.any(rad<=0) or abs(rad.sum()-2*np.pi)>1e-7:return
        base=bounds[rows].max(axis=0)
        best=None
        for target in old[:,1]:
            keep=np.where((old[:,1]!=target)&(old[:,2]!=target))[0]
            new=old[keep].copy()
            new[:,0]=target
            estimated=fan_error(old,new,v)
            if estimated is None:continue
            total=base+estimated
            score=max(total/limit)
            if score<=1 and (best is None or score<best[0]):
                best=(score,rows,rows[keep],new,total)
        return best
    ids=sorted(set(tris.ravel())-locked)
    ranking=[]
    for i in ids:
        item=candidate(i)
        if item is not None:ranking.append((item[0],i))
    for _,i in sorted(ranking):
        item=candidate(i)
        if item is None:continue
        _,rows,keep,new,total=item
        alive[rows]=False
        alive[keep]=True
        tris[keep]=new
        bounds[keep]=total
    if boundary(tris[alive])!=start:raise ValueError('Boundary changed')
    return dict(indices=tris[alive].ravel().tolist(),bound=bounds[alive].max(axis=0).tolist(),boundary=len(start))

if __name__=="__main__":
    import hashlib
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('input',type=Path)
    parser.add_argument('output',type=Path)
    parser.add_argument('--threshold',type=float,required=True,help='Godot edge length in model units')
    parser.add_argument('--max-error-ratio',type=float,default=.226)
    parser.add_argument('--normal-error',type=float,default=.35)
    parser.add_argument('--min-savings',type=float,default=.1)
    args=parser.parse_args()
    raw=args.input.read_bytes()
    data=json.loads(raw)
    if not 0<args.max_error_ratio<=1 or not 0<args.min_savings<1:
        parser.error("Invalid error or saving policy")
    plan=simplify(data['vertices'],data['indices'],args.threshold*args.max_error_ratio,args.normal_error)
    plan.update(source=hashlib.sha256(raw).hexdigest(),threshold=args.threshold)
    if len(plan['indices'])>len(data['indices'])*(1-args.min_savings):
        parser.error("Insufficient eligible simplification. Keep original surface.")
    with args.output.open('x') as f:
        json.dump(plan,f)
    print(len(data['indices'])//3,'to',len(plan['indices'])//3,'triangles',plan['bound'],'position and normal limits')
