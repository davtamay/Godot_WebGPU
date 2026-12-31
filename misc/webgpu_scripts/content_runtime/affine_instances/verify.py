"""Offline differential check. Supply exported transform rows and a flat render pack."""
import base64,json,sys
from pathlib import Path
import numpy as np
from specialize import rewrite,module

def product(a,b):
    c=a[..., :,0,None]*b[...,0,None,:]
    for i in range(1,a.shape[-1]):c=c+a[..., :,i,None]*b[...,i,None,:]
    return c

def check(rows):
    matrices=np.concatenate([np.frombuffer(base64.b64decode(row[0]),'<f4').reshape(-1,3,4) for row in rows])
    a=np.tile(np.eye(4,dtype='f4'),(len(matrices),1,1))
    a[:,:3]=matrices
    assert np.isfinite(a).all()
    host=np.eye(4,dtype='f4')
    rng=np.random.default_rng(685)
    for _ in range(32):
        view=host.copy()
        view[:3,:3]=np.linalg.qr(rng.normal(size=(3,3)))[0]
        view[:3,3]=rng.uniform(-150,150,size=3)
        original=product(view,product(host,a))
        fast=product(view,a)
        normal=product(view[:3,:3],product(host[:3,:3],a[:,:3,:3]))
        assert np.array_equal(original,fast) and np.array_equal(normal,fast[:,:3,:3])
    print('Ordered f32 position and normal matrices equal across',len(a)*32,'pairs for',len(a),'placements')

if __name__=='__main__':
    check(json.loads(Path(sys.argv[1]).read_bytes()))
    for p in sys.argv[2:]:
        src=module(Path(p).read_bytes())
        assert rewrite(src).count('gd_identity')==2
        try:rewrite(src+' ')
        except ValueError:pass
        else:raise AssertionError('unknown source accepted')
        print('Exact vertex stage present',p)
