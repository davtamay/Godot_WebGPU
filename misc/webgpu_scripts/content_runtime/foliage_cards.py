"""Offline, original-index-only simplification of manifold, UV-mapped cards.
An edit replaces one disk fan by another. Errors over the continuous fan are
bounded at vertices and edge intersections of the two affine maps.
"""
import numpy as np,math,collections


def cross(a,b):return a[...,0]*b[...,1]-a[...,1]*b[...,0]
def length(a):return np.sqrt((a*a).sum(axis=-1))
def norm(v):
 a,b,c=v.transpose(1,0,2)
 n=np.cross(b-a,c-a)
 return n/np.maximum(length(n)[:,None],1e-15)
def components(f):
 adj=collections.defaultdict(set)
 for a,b,c in f:
  adj[a].update([b,c]);adj[b].update([a,c]);adj[c].update([a,b])
 labels={}
 for start in adj:
  if start in labels:continue
  work=[start]
  while work:
   k=work.pop()
   if k not in labels:
    labels[k]=start;work.extend(adj[k])
 return labels

class Reduce:
 def __init__(self,p,u,f):
  if not __debug__:raise RuntimeError('This offline reducer requires assertions')
  if p.ndim!=2 or p.shape[1]!=3 or len(p)>65535 or u.shape!=(len(p),2) or not np.isfinite(p).all() or not np.isfinite(u).all():
   raise ValueError('Expected finite positions and a matching UV set')
  if f.ndim!=2 or f.shape[1]!=3 or f.dtype.kind not in 'iu' or not len(f) or f.min()<0 or f.max()>=len(p):
   raise ValueError('Expected valid indexed triangles')
  self.p=p;self.u=u
  self.f={j:tuple(map(int,t))for j,t in enumerate(f)}
  self.next=len(f)
  self.cost={j:(0.,0.)for j in self.f}
  self.src={j:{j}for j in self.f};self.original=norm(p[f])
  self.ring=collections.defaultdict(set)
  for j,t in self.f.items():
   for x in t:self.ring[x].add(j)
  self.comp=components(f)
  self.left=collections.Counter(self.comp[t[0]]for t in f);self.count=self.left.copy()
  self.lock=set()
  # Coincident indices mark potential cuts, hard edges or UV seams.
  _,idx,num=np.unique(p,axis=0,return_inverse=True,return_counts=True)
  self.lock.update(np.flatnonzero(num[idx.reshape(-1)]>1))
  for c in self.count:
   group=np.asarray([j for j in self.comp if self.comp[j]==c])
   allattr=np.c_[p[group],u[group]]
   self.lock.update(group[np.argmin(allattr,axis=0)])
   self.lock.update(group[np.argmax(allattr,axis=0)])
  self.history=[]
 def candidate(self,i,em,eu):
  old=self.ring[i]
  if len(old)<2 or i in self.lock:return
  s={}
  for j in old:
   tri=self.f[j];a=tri.index(i)
   s[tri[(a+1)%3]]=tri[(a+2)%3]
  ends=set(s)-set(s.values())
  if len(s)!=len(old) or len(ends)>1 or len(set(s.values()))!=len(s):return
  open_=bool(ends)
  comp=self.comp[i]
  if self.left[comp]-(1 if open_ else 2)<max(2,self.count[comp]//5):return
  start=min(ends or s);q=[start]
  for _ in range(len(s)):
   if q[-1] not in s:return
   q.append(s[q[-1]])
  if open_ and q[-1] in s:return
  if not open_:
   if q[-1]!=q[0]:return
   q.pop()
  if len(q)!=len(set(q)) or len(q)<3:return
  # Keep boundary cuts separate. No edge may already exist outside this fan.
  if open_ and (self.ring[q[0]]&self.ring[q[-1]]):return
  prior=max(self.cost[j][0]for j in old)
  uvprior=max(self.cost[j][1]for j in old)
  if prior>=em:return
  u=self.u[q];p=self.p[q];c=self.u[i];pos=self.p[i]
  t=0.;dc=0.;dp=0.;center=c
  if open_:
   d=u[-1]-u[0];dd=d@d
   if dd<1e-12:return
   t=((c-u[0])@d)/dd
   if not .01<t<.99:return
   center=u[0]+d*t
   dc=float(length(center-c));dp=float(length(p[0]+(p[-1]-p[0])*t-pos))
   if dc+uvprior>eu or dp+prior>em:return
  # Orientation and topology of both original and remapped UV chart.
  r=u-center
  a,b=(r[:-1],r[1:])if open_ else (r,np.roll(r,-1,axis=0))
  det=cross(a,b)
  if det.min()<1e-10:return
  if open_:
   if cross(u[:-1]-c,u[1:]-c).min()<1e-10:return
   if not (cross(u[-1]-u[0],u[1:-1]-u[0])<0).all():return
  else:
   if abs(np.arctan2(det,(a*b).sum(axis=1)).sum()-2*math.pi)>1e-6:return
  # Original and modified boundary fans subtend less than a full turn.
  if open_:
   ar=u[:-1]-c;br=u[1:]-c
   if np.arctan2(cross(ar,br),(ar*br).sum(axis=1)).sum()>=2*math.pi:return
  src=set().union(*(self.src[j]for j in old))
  normals=self.original[list(src)]
  best=None
  for root in range(1 if len(q)==3 else len(q)):
   route=q[root:]+q[:root]
   if any(self.ring[route[0]]&self.ring[k]for k in route[2:-1]):continue
   new=[(route[0],a,b)for a,b in zip(route[1:-1],route[2:])]
   uv=self.u[route]
   if cross(uv[1:-1]-uv[0],uv[2:]-uv[0]).min()<1e-10:continue
   geom=self.p[route]
   normal=np.cross(geom[1:-1]-geom[0],geom[2:]-geom[0])
   if length(normal).min()<1e-10:continue
   cosine=(normal/length(normal)[:,None])@normals.T
   if cosine.min()<.65:continue
   # All new diagonals vs old radial edges in the common UV domain.
   err=dp
   if len(q)>3:
    dr=uv[2:-1]-uv[0]
    origin=uv[0]-center
    denom=cross(r[:,None,:],dr[None,:,:])
    valid=np.abs(denom)>1e-15
    den=np.where(valid,denom,1.)
    a0=cross(origin,dr)[None,:]/den
    b0=cross(origin,r)[:,None]/den
    ix,jx=np.where(valid&(a0>=-1e-10)&(a0<=1.+1e-10)&(b0>=-1e-10)&(b0<=1.+1e-10))
    if len(ix):
     v0=pos+(p[ix]-pos)*a0[ix,jx,None]
     v1=geom[0]+(geom[2+jx]-geom[0])*b0[ix,jx,None]
     err=max(err,float(length(v0-v1).max()))
   if err+prior>em:continue
   quality=(err+prior)/em+(dc+uvprior)/eu+.25*(1-float(cosine.min()))
   if best is None or quality<best[0]:best=(quality,i,new,src,(err+prior,dc+uvprior),set(q))
  return best
 def commit(self,c):
  _,i,new,src,error,neighbors=c
  for j in list(self.ring[i]):
   for v in self.f.pop(j):self.ring[v].remove(j)
   del self.src[j],self.cost[j]
   self.left[self.comp[i]]-=1
  for t in new:
   j=self.next;self.next+=1
   self.f[j]=t;self.cost[j]=error;self.src[j]=src
   for v in t:self.ring[v].add(j)
   self.left[self.comp[i]]+=1
  self.history.append((i,error))
 def run(self,em,eu):
  while True:
   choices=[]
   for i in sorted(self.ring):
    val=self.candidate(i,em,eu)
    if val:choices.append(val)
   if not choices:break
   busy=set()
   for c in sorted(choices,key=lambda r:r[:2]):
    if c[1] in busy or c[-1]&busy:continue
    self.commit(c);busy.update(c[-1]);busy.add(c[1])
  f=np.asarray(list(self.f.values()),dtype='<u2')
  assert len(components(f))==len(np.unique(f))
  assert len(set(components(f).values()))==len(self.count)
  assert self.lock.issubset(set(f.ravel()))
  assert len(np.unique(np.sort(f,axis=1),axis=0))==len(f)
  return f
