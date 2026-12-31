"""Direct draw-count host and compiler for verified packed Godot Vector3i pages."""
import base64
import json
from pathlib import Path
import struct

BASE=Path(__file__).resolve().parent
def source(name):
    return (BASE/name).read_text(encoding="utf-8-sig")

def script(meta=None):
    """Return browser source defining godotNativePrefix(), no window registration."""
    text=source('native_prefix.js')
    if meta is not None:
        start=text.index(' function prepare(raw,x,y,z,w,h,d)')
        end=text.index(' function outside(b,k)',start)
        stage=source('bulk_stage.js').replace('/* compiled metadata */',json.dumps(meta,separators=(',',':'),allow_nan=False))
        text=text[:start]+stage+text[end:]
        text=text.replace('return {prepare,run,stats,reset,guard(late)','return {stage,run,stats,reset,guard(late)')
    return text

def selector(bulk=False):
    """Reusable inner class for inclusion in a GDScript field controller."""
    text=source('selector.gd').split('class CountSelector:',1)[1]
    if bulk:
        i=text.index(' func register(mm: MultiMesh')
        j=text.index(' func direct():',i)
        text=text[:i]+""" func register(mm:MultiMesh, rows:PackedFloat32Array)->PackedFloat32Array:
  if rows.size()>=48 and rows.size()<=6144:list.append(mm)
  return rows
"""+text[j:]
    return 'class CountSelector:'+text

def checksum(data):
    value=2166136261
    for (bits,) in struct.iter_unpack('<I',data):
        value=((value^bits)*16777619)&0xffffffff
    return value

def order_rows(rows,box):
    """Match the live JS sorter, never transpose intersecting world boxes."""
    import numpy as np
    t=np.asarray(rows,dtype='f8').reshape(-1,3,4)
    x,y,z,w,h,d=box
    center=t[:,:,0]*x+t[:,:,1]*y+t[:,:,2]*z+t[:,:,3]
    extent=np.abs(t[:,:,0])*w+np.abs(t[:,:,1])*h+np.abs(t[:,:,2])*d+.03
    overlap=(np.abs(center[:,None,:]-center[None,:,:])<=extent[:,None,:]+extent[None,:,:]).all(axis=2)
    dep=np.triu(overlap,1)
    count=dep.sum(axis=1)
    score=center[:,2]-extent[:,2]+.68*np.abs(center[:,0])-.05*center[:,1]
    result=[]
    for _ in range(len(t)):
        candidates=np.flatnonzero(count==0)[::-1]
        take=int(candidates[np.argmax(score[candidates])])
        count[take]=-1
        count-=dep[:,take]
        result.append(take)
    return result[::-1]

class PagePlan:
    """Compile a private permutation for a verified serialized transform page.

    Add segments in exactly the order in which the renderer registers them.
    Original and adjusted arrays are row-major N x 12 f32. Only X and Y
    translation changes are supported after staging. Reject unknown formats.
    """
    def __init__(self,page):
        if not isinstance(page,bytes) or not page or len(page)%4:
            raise ValueError('unaligned page')
        self.page=page
        self.output=bytearray(page)
        self.segments=[]
        self.overrides=[]
        self.boxes={}
        self.ranges=[]
        self.retained=0

    def add(self,key,offset,original,adjusted,box,omitted=()):
        import numpy as np
        k,x,z=key
        original=np.asarray(original,dtype='<f4')
        adjusted=np.asarray(adjusted,dtype='<f4')
        n=len(original)
        if original.shape!=(n,12) or adjusted.shape!=(n,12) or n<4 or n>255:
            raise ValueError('expected 4 to 255 3D transform rows')
        if not np.isfinite(original).all() or not np.isfinite(adjusted).all():
            raise ValueError('nonfinite placement')
        if len(box)!=6 or min(box[3:])<0 or not np.isfinite(box).all():
            raise ValueError('invalid mesh bounds')
        limit=offset+n*48
        if offset%4 or offset<24 or limit>len(self.page) or any(offset<b and a<limit for a,b in self.ranges):
            raise ValueError('invalid segment extent')
        if struct.unpack_from('<6i',self.page,offset-24)!=(10,k,x,z,32,n*12) or self.page[offset:limit]!=original.tobytes():
            raise ValueError('unverified transform segment')
        if k in self.boxes and self.boxes[k]!=list(box):
            raise ValueError('inconsistent mesh bounds')
        dropped=set(omitted)
        if not dropped.issubset(set(range(n))) or len(dropped)!=len(omitted):
            raise ValueError('invalid excluded row')
        eligible=[j for j in range(n) if j not in dropped]
        if len(eligible)<4:
            raise ValueError('do not register groups below four retained rows')
        order=[eligible[j] for j in order_rows(adjusted[eligible],box)]
        lookup=bytearray([255]*n)
        left=0
        for end in sorted(dropped|{n}):
            within=[j for j in order if left<=j<end]
            lookup[left:end]=bytes(within)
            left=end+1
        t=adjusted.reshape(-1,3,4).astype(float)
        centers=t[:,:,:3]@np.asarray(box[:3])+t[:,:,3]
        extents=np.abs(t[:,:,:3])@np.asarray(box[3:])+.03
        overrides=[]
        accepted=0
        prior=[]
        out=bytearray()
        for dest,j in enumerate(lookup):
            if j==255:j=dest
            for other in prior:
                if other>j and not np.any(np.abs(centers[other]-centers[j])>extents[other]+extents[j]):
                    raise ValueError('cannot reorder intersecting boxes')
            prior.append(j)
            out+=original[j].tobytes()
            if dest in dropped:continue
            if not np.array_equal(original[j],adjusted[j]):
                if not set(np.flatnonzero(original[j]!=adjusted[j])).issubset({3,7}):
                    raise ValueError('only X/Y placement adjustments are supported')
                overrides.append(struct.pack('<Iff',self.retained+accepted,adjusted[j,3],adjusted[j,7]))
            accepted+=1
        if sorted(prior)!=list(range(n)):
            raise ValueError('incomplete row permutation')
        self.output[offset:limit]=out
        self.ranges.append((offset,limit))
        self.retained+=accepted
        self.overrides+=overrides
        self.boxes[k]=list(box)
        self.segments.append([offset//4,k,x,z,base64.b64encode(lookup).decode()])

    def finish(self):
        if not self.segments:
            raise ValueError('empty plan')
        return dict(words=len(self.page)//4,hash=checksum(self.page),post=checksum(self.output),
                    segments=self.segments,boxes=self.boxes,
                    changes=base64.b64encode(b''.join(self.overrides)).decode(),rows=self.retained)
