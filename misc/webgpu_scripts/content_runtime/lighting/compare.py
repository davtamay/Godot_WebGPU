"""Read back the pixel differences of unmodified browser captures."""
from pathlib import Path
import json
import sys
from PIL import Image
import numpy as np

path = Path(sys.argv[1]) / 'logs'
if not __debug__:
    raise RuntimeError("Assertions must be enabled")
labels = ['control','patched','forced']
proof = {k:json.loads((path/(k+'-proof.json')).read_bytes()) for k in labels}
assert len({p['pck'] for p in proof.values()}) == 1
assert proof['control']['wasm'] != proof['patched']['wasm'] == proof['forced']['wasm']
for v in proof.values():
    assert not v['errors'] and not v['proof']['error'] and v['proof']['depth'] > 0

def pixels(k,n):
    with Image.open(path/f'{k}-{n}.png') as im:
        a = np.asarray(im, dtype=np.int16)
        assert a.shape == (540,960,3)
        return a

def compare(x,y):
    delta = np.abs(x-y).max(axis=2)
    return dict(changed=int((delta>0).sum()), above8=int((delta>8).sum()), peak=int(delta.max()))

out = {}
for i,n in enumerate([48,91,134,166,197,239,268,299,324,360,400,435]):
    assert all(p['samples'][i][0] == n for p in proof.values())
    a,b,c = [pixels(k,n) for k in labels]
    row = dict(draws=[proof[k]['samples'][i][1] for k in labels],
               control=compare(b,a),forced=compare(b,c),vsInitial=compare(b,pixels('patched',48)))
    out[n] = row
    print(n,row['draws'],*[row[name]['changed'] for name in ('control','forced','vsInitial')])
(path/'pixels.json').write_text(json.dumps(out,indent=2))
assert out[91]['draws'][0] > out[91]['draws'][1]
assert out[134]['draws'][0] == out[134]['draws'][1]
assert all(r['forced']['changed']==0 for r in out.values())
assert all(out[k]['control']['changed']==0 for k in (48,91,134,166,197,239,268,299,324))
assert out[197]['vsInitial']['changed'] and not out[239]['vsInitial']['changed']
assert out[360]['draws'][1] == out[360]['draws'][2] > out[360]['draws'][0]
assert out[324]['draws'][1] < out[324]['draws'][2]
