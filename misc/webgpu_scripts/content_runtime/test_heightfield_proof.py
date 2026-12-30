import numpy as np
from heightfield_proof import bake_grid,lower,covered_fine
v=np.array([[x,2 if z else 0,z] for x in range(3) for z in range(3)],dtype=float)
f=np.array([[a,b,c] for i in [0,1,3,4] for a,b,c in [(i,i+3,i+1),(i+3,i+4,i+1)]])
grid,origin=bake_grid([(v,f)])
for bad in [f-len(v),f.astype(float),f[1:],np.vstack((f,f[1])),np.array([[0,1,8]])]:
    try:bake_grid([(v,bad)])
    except AssertionError:pass
    else:raise AssertionError("accepted malformed terrain")
assert lower(grid,.1,.3,.6,.8)==.6
assert lower(grid,-.01,.1,.5,.5)==-np.inf
mesh=np.array([[.5,.7,1.2],[.8,.8,1.5],[.6,.9,1.3]])
poses=np.stack([np.eye(3,4)]*4)
poses[1,1,3]=1.1
poses[2,0,3]=-1.1
poses[3,1,3]=-1.
mask=covered_fine(grid,origin,poses,mesh,np.array([[0,1,2]]))
assert mask.tolist()==[True,False,False,False]
print("PASS coverage, holes, duplicates, partial emergence, open edge and outside bounds")
