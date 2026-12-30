"""Offline opt-in rebalancing of equal, static instance batches. Pure geometry estimates only."""
import heapq
import numpy as np
from visibility_replay import projection, fit, visible
from defer_pck import check

def observations(cameras):
    points,frusta,coeff,length=[],[],[],[]
    for c in cameras:
        origin,basis,tx,ty=projection(c)
        r,u,f=basis
        points.append(origin)
        frusta.append([f*tx+r,f*tx-r,f*ty+u,f*ty-u,f,-f])
        coeff.append([0.,0.,0.,0.,-c['near'],c['far']])
        length.append(2*tx*c['threshold']/(c['width']*c.get('scale',1.)))
    return np.array(points), np.array(frusta),np.array(coeff),np.array(length)

def cost(boxes,sizes,views,lods,drawcost=0.):
    origin,norm,offset,length=views
    d=boxes[None,:,:3]-origin[:,None,:]
    h=boxes[None,:,3:]
    planes=d@norm.transpose(0,2,1) + h@np.abs(norm.transpose(0,2,1)) + offset[:,None,:]
    active=np.all(planes>=-1e-5,axis=2)
    dist=np.linalg.norm(np.maximum(np.abs(d)-h,0),axis=2)
    level=np.searchsorted(lods[1:,0],dist*length[:,None],side='right')
    return (lods[level,1]*sizes + drawcost) * active,active

def balanced(rows,batches,views,lods,drawcost=0.,padding=.01):
    """Greedily split the highest expected cost parent. Keep existing node count."""
    check(0<batches<=len(rows) and len(views[0])>0,'Empty workload')
    check(np.isfinite(rows).all() and np.all(rows[:,3:]>=0),'Invalid bounds')
    def bounds(v):
        lo=np.minimum.accumulate(v[:,:3]-v[:,3:])
        hi=np.maximum.accumulate(v[:,:3]+v[:,3:])
        return np.c_[(lo+hi)*.5,(hi-lo)*.5+padding]
    todo=[]
    serial=0
    def offer(ids):
        nonlocal serial
        best=-np.inf
        items=None
        n=len(ids)
        if n>1:
            a=np.arange(1,n)
            a=a[::max(1,n//24)]
            for axis in [0,2]:
                order=ids[np.argsort(rows[ids,axis],kind='stable')]
                left=bounds(rows[order])[a-1]
                right=bounds(rows[order[::-1]])[n-a-1]
                box=np.concatenate((left,right,fit(rows[ids])[None,:]))
                val=cost(box,np.r_[a,n-a,n],views,lods,drawcost)[0].mean(axis=0)
                # Prefer compact partitions in areas invisible from the training cameras.
                area=np.sum(box[:,[3,3,4]]*box[:,[4,5,5]],axis=1)
                val+=area*np.r_[a,n-a,n]*.1
                gains=val[-1]-val[:len(a)]-val[len(a):-1]
                index=np.argmax(gains)
                if gains[index]>best:
                    best=gains[index]
                    items=(order[:a[index]],order[a[index]:])
        heapq.heappush(todo,(-best,serial,ids,items))
        serial+=1
    offer(np.arange(len(rows)))
    while len(todo)<batches:
        _,_,_,pair=heapq.heappop(todo)
        for part in pair:offer(part)
    result=[np.sort(ids) for _,_,ids,_ in todo]
    check(np.array_equal(np.sort(np.concatenate(result)),np.arange(len(rows))),'Partition changed membership')
    return sorted(result,key=lambda x:x[0])
