from tailor import *
import tailor as t
import itertools
from collections import defaultdict
# Resample the stock garment's skin field at the generated rest positions.
def source(names,side=0):
 arrays=[models[k]for k in names]
 p,j,w=tuple(np.concatenate([a[k]for a in arrays])for k in ['POSITION','JOINTS_0','WEIGHTS_0'])
 if side:
  mask=(p[:,1]<.835)&(p[:,0]*side>0)
  p,j,w=p[mask],j[mask],w[mask]
 d=defaultdict(list)
 for i,v in enumerate(np.floor(p/.085).astype(int)):d[tuple(v)].append(i)
 @lru_cache(None)
 def get(x,y,z):
  res=[]
  for i,j,k in itertools.product([-1,0,1],repeat=3): res.extend(d[(x+i,y+j,z+k)])
  return np.array(res if len(res)>=6 else range(len(p)),int)
 @lru_cache(None)
 def calc(x,y,z):
  pt=np.array([x,y,z])
  sel=get(*np.floor(pt/.085).astype(int))
  dist=np.sum((p[sel]-pt)**2,axis=1)
  ix=sel[np.argpartition(dist,5)[:6]]
  weight=np.bincount(j[ix].ravel(),w[ix].ravel())
  bones=weight.argsort()[::-1][:4]
  wt=weight[bones]
  return np.pad(bones,(0,4-len(bones))),np.pad(wt/wt.sum(),(0,4-len(wt)))
 return calc
legs=[source(['Body'],side)for side in [-1,1]]
stock=source(['Shorts','Shirt'])
for style in range(8):
 t.pts=[]; t.tri=[]; t.colors=[]
 make(style)
 p=np.array(t.pts); ix=np.array(t.tri)
 a,b,c=p[ix].transpose(1,0,2)
 face=np.cross(b-a,c-a)
 norms=np.zeros_like(p)
 for i in range(3): np.add.at(norms,ix[:,i],face)
 length=np.linalg.norm(norms,axis=1)
 assert length.min()>0
 norms/=length[:,None]
 # Legs only up to start of thigh, use garment weight field for panels.
 skin=[(legs[i//(t.leg_end//2)] if i<t.leg_end else stock)(x,y,z) for i,(x,y,z) in enumerate(p)]
 joints,weights=map(np.array,zip(*skin))
 for idx,allowed in enumerate([{3,6,9,12},{4,7,10,13}]):
  sl=slice(idx*t.leg_end//2,(idx+1)*t.leg_end//2)
  assert set(joints[sl][weights[sl]>.0001]).issubset(allowed)
 joints[t.rigid:]=[8,11,14,0]; weights[t.rigid:]=[.18,.6,.22,0]
 if style==4:
  joints[t.rigid:]=[22,19,15,0]; weights[t.rigid:]=[.84,.1,.06,0]
 assert np.isclose(weights.sum(1),1).all() and np.isfinite(p).all()
 print(style,len(p),len(ix),'bones',np.unique(joints[weights>0]))
 with open('app/mesh%d.bin'%style,'wb')as f:
  f.write(struct.pack('<II',len(p),len(ix)*3))
  for data,typ in [(p,'f'),(norms,'f'),(np.clip(t.colors,0,1),'f'),(joints,'i'),(weights,'f'),(ix[:,::-1],'i')]: f.write(np.asarray(data,typ).tobytes())
Path('app/outfits730/outfit.gd').write_text(Path('outfit.gd.in').read_text().replace('%PALETTE%',json.dumps([[v.split()[0],v.split()[-1]] for v in styles])),encoding='utf8')
