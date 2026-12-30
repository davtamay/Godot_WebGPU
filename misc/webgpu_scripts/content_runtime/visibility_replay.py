"""Offline color-pass geometry estimates for static plain MultiMesh batches. No occlusion or LOD."""
import argparse
import itertools
import json
from pathlib import Path
import numpy as np

def fit(rows):
    lo=(rows[:,:3]-rows[:,3:]).min(axis=0)
    hi=(rows[:,:3]+rows[:,3:]).max(axis=0)
    return np.r_[(lo+hi)*.5,(hi-lo)*.5 + .01]

def split(rows, indices, cap):
    if len(indices)<=cap:
        yield indices
        return
    points=rows[indices,:3]
    axis=np.argmax(np.ptp(points[:,[0,2]],axis=0))*2
    ids=indices[np.argsort(points[:,axis],kind='stable')]
    middle=len(ids)//2
    yield from split(rows,ids[:middle],cap)
    yield from split(rows,ids[middle:],cap)

def projection(camera):
    yaw,pitch=camera['yaw'],camera['pitch']
    cy,sy=np.cos(yaw),np.sin(yaw)
    cp,sp=np.cos(pitch),np.sin(pitch)
    forward=np.array([sy*cp,sp,-cy*cp])
    right=np.array([cy,0.,sy])
    up=np.cross(right,forward)
    ty=np.tan(np.radians(camera['fov'])*.5)
    tx=ty*camera['aspect']
    return np.array(camera['position']),np.array([right,up,forward]),tx,ty

def visible(rows, camera, check=False):
    origin,basis,tx,ty=projection(camera)
    right,up,f=basis
    planes=np.array([f*tx+right,f*tx-right,f*ty+up,f*ty-up,f,-f])
    offset=np.array([0.,0.,0.,0.,-camera['near'],camera['far']])
    centers=rows[:,:3]-origin
    extent=rows[:,3:]
    margins=centers@planes.T+extent@np.abs(planes.T)+offset
    keep=np.all(margins>=-1e-5,axis=1)
    if check:
        corners=np.array(list(itertools.product([-1,1],repeat=3)))
        p=(centers[:,None,:]+extent[:,None,:]*corners)@basis.T
        x,y,z=p[:,:,0],p[:,:,1],p[:,:,2]
        oracle=np.all([a.max(axis=1)>=-1e-5 for a in [z*tx+x,z*tx-x,z*ty+y,z*ty-y,z-camera['near'],camera['far']-z]],axis=0)
        if not np.array_equal(oracle,keep):
            raise ValueError('Frustum test mismatch')
    return keep

def replay(groups,cameras):
    if not groups or not cameras: raise ValueError('Empty workload')
    boxes=np.array([g['parent'] for g in groups],dtype=float)
    rows=np.concatenate([g['rows'] for g in groups],axis=0)
    parent=np.repeat(np.arange(len(groups)),[len(g['rows'])for g in groups])
    draw=np.array([len(g['triangles']) for g in groups])
    tris=np.array([sum(g['triangles']) for g in groups])
    shadows=np.array([g['shadow']!=0 for g in groups])
    if not np.isfinite(rows).all() or not np.isfinite(boxes).all() or np.any(rows[:,3:]<0): raise ValueError('Bounds')
    if np.any(np.abs(rows[:,:3]-boxes[parent,:3])+rows[:,3:]>boxes[parent,3:]+.011):
        raise ValueError('Non-conservative authored box')
    candidates={}
    for cap in [2,4,8]:
        ids=[]
        for i,g in enumerate(groups):
            ix=np.where(parent==i)[0]
            if shadows[i] and len(ix)>cap:
                ids.extend(split(rows,ix,cap))
            else:ids.append(ix)
        if not np.array_equal(np.sort(np.concatenate(ids)),np.arange(len(rows))):raise ValueError('Partition changed membership')
        p=np.array([parent[chunk[0]]for chunk in ids])
        b=np.array([boxes[i] if len(chunk)==len(groups[i]['rows']) else fit(rows[chunk]) for i,chunk in zip(p,ids)])
        owner=np.empty(len(rows),dtype=int)
        for k,chunk in enumerate(ids):
            owner[chunk]=k
        candidates[cap]=(p,b,np.array([len(chunk)for chunk in ids]),owner)
    result=[]
    for i,cam in enumerate(cameras):
        active=visible(boxes,cam,True)
        kept=visible(rows,cam,i%8==0)
        scope=active[parent]
        if np.any(kept & ~scope):raise ValueError('Authored bounds omitted an instance')
        included=scope & kept
        entry={'draws':int(draw[active].sum()),'instances':int(scope.sum()),
               'visible':int(included.sum()),'triangles':int(tris[parent[scope]].sum()),
               'shadowed':int(tris[parent[scope & shadows[parent]]].sum()),
               'indirect':int(tris[parent[included]].sum()),
               'indirect_shadow_off':int(tris[parent[scope & (kept|shadows[parent])]].sum()),
               'compact_output':int(48*included.sum()),'command_bytes':int(20*draw[active].sum())}
        for cap,(p,b,n,owner) in candidates.items():
            a=visible(b,cam)
            if np.any(kept & ~a[owner]):raise ValueError("Split omitted instance")
            cost=int((tris[p]*n)[a].sum())
            if cost<entry['indirect']:raise ValueError('Invalid split')
            entry[f'cap{cap}']=cost
            entry[f'draw{cap}']=int(draw[p[a]].sum())
        result.append(entry)
    return result

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    for item in ['snapshot','cameras','output']:parser.add_argument(item,type=Path)
    config=parser.parse_args()
    sample=json.loads(config.snapshot.read_bytes())
    cameras=json.loads(config.cameras.read_bytes())
    results=replay(sample['groups'],cameras)
    config.output.write_text(json.dumps(results,indent=1))
    print(len(results),'views',len(sample['groups']),'groups')
