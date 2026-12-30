"""Offline coverage proof for opaque, crack-free unit triangle heightfields."""
if not __debug__:
    raise RuntimeError("Coverage baking requires assertions")
import math
import numpy as np

def bake_grid(parts):
    parts=list(parts)
    assert parts
    for vertices,faces in parts:
        assert vertices.ndim==2 and vertices.shape[1]==3 and np.isfinite(vertices).all()
        assert faces.ndim==2 and faces.shape[1]==3 and faces.size
        assert np.issubdtype(faces.dtype,np.integer) and faces.min()>=0 and faces.max()<len(vertices)
    triangles=np.concatenate([vertices[faces] for vertices,faces in parts]).astype('f8')
    assert np.isfinite(triangles).all()
    assert (triangles[:,:,[0,2]]==np.round(triangles[:,:,[0,2]])).all()
    origin=triangles.min(axis=(0,1))[[0,2]].astype(int)
    high=triangles.max(axis=(0,1))[[0,2]].astype(int)
    grid=np.full(tuple(high-origin+1),np.nan)
    seen=set()
    for tri in triangles:
        pts=[]
        for x,y,z in tri:
            a=int(x)-origin[0];b=int(z)-origin[1]
            if np.isnan(grid[a,b]): grid[a,b]=y
            assert grid[a,b]==y
            pts.append((a,b))
        a=min(v[0] for v in pts);b=min(v[1] for v in pts)
        half=0 if (a,b) in pts else 1
        assert set(pts)=={(a+1,b),(a,b+1),(a+half,b+half)}
        assert (a,b,half) not in seen
        seen.add((a,b,half))
    assert np.isfinite(grid).all() and len(seen)==2*(grid.shape[0]-1)*(grid.shape[1]-1)
    return grid,origin

def lower(grid,x0,z0,x1,z1):
    """Minimum over clipped grid cells. Their corners and diagonal crossings suffice."""
    if not(0<=x0<=x1<grid.shape[0]-1 and 0<=z0<=z1<grid.shape[1]-1):return -math.inf
    low=math.inf
    for i in range(math.floor(x0),math.floor(x1)+1):
        l=max(0,x0-i);r=min(1,x1-i)
        for j in range(math.floor(z0),math.floor(z1)+1):
            b=max(0,z0-j);t=min(1,z1-j)
            y=grid[i,j];dx=grid[i+1,j]-y;dz=grid[i,j+1]-y;dd=grid[i+1,j+1]-y-dx-dz
            for x,z in [(l,b),(l,t),(r,b),(r,t)]:
                low=min(low,y+dx*x+dz*z+dd*max(0.,x+z-1.))
            a=max(l,1-t);e=min(r,1-b)
            if a<=e:low=min(low,y+dx*a+dz*(1-a),y+dx*e+dz*(1-e))
    return low

def covered(grid,origin,poses,vertices,margin=.075):
    """All vertices and every triangle strictly below the continuous terrain.
    For a camera approaching from below minimum Z, also require the plant's
    bottom to clear that edge in Y. The eye envelope is checked by the client.
    """
    assert np.isfinite(poses).all() and np.isfinite(vertices).all() and margin>0 and math.isfinite(margin)
    edge=grid[:,0].max()
    out=np.zeros(len(poses),dtype=bool)
    # Direct transformed vertices yield a tighter conservative world AABB
    # than transforming the corners of the mesh's local AABB.
    for start in range(0,len(poses),128):
        t=poses[start:start+128].astype('f8')
        p=np.matmul(t[:,:,:3],vertices.T)+t[:,:,3:]
        lows=p.min(axis=2)-.01;highs=p.max(axis=2)+.01
        for q,(lo,hi) in enumerate(zip(lows,highs)):
            if lo[1]<=edge+.005:continue
            x0,z0=lo[[0,2]]-origin;x1,z1=hi[[0,2]]-origin
            out[start+q]=lower(grid,x0,z0,x1,z1)>hi[1]+margin
    return out


def covered_fine(grid, origin, poses, vertices, triangles, margin=.075):
    """Certify a whole placement by components and then individual triangles.
    Keep every primitive if even one final triangle has no proof.
    """
    assert np.issubdtype(triangles.dtype,np.integer)
    assert triangles.ndim==2 and triangles.shape[1]==3 and triangles.size
    assert triangles.min()>=0 and triangles.max()<len(vertices)
    parents=list(range(len(vertices)))
    def root(i):
        while parents[i]!=i:
            parents[i]=parents[parents[i]]
            i=parents[i]
        return i
    for a,b,c in triangles:
        parents[root(b)]=root(a)
        parents[root(c)]=root(a)
    labels=np.asarray([root(i) for i in triangles[:,0]])
    whole=np.ones(len(poses),dtype=bool)
    for label in np.unique(labels):
        ids=np.unique(triangles[labels==label])
        whole &= covered(grid,origin,poses,vertices[ids],margin)
    for i in np.flatnonzero(~whole):
        tf=poses[i].astype('f8')
        p=vertices@tf[:,:3].T+tf[:,3]
        if np.min(p[:,1])<=grid[:,0].max()+.015:continue
        x,y,z=p[np.argmax(p[:,1])]
        x-=origin[0];z-=origin[1]
        if lower(grid,x-.01,z-.01,x+.01,z+.01)<=y+.01+margin:continue
        faces=p[triangles]
        for lo,hi in zip(faces.min(axis=1)-.01,faces.max(axis=1)+.01):
            m=lower(grid,lo[0]-origin[0],lo[2]-origin[1],hi[0]-origin[0],hi[2]-origin[1])
            if m<=hi[1]+margin:break
        else:whole[i]=True
    return whole
