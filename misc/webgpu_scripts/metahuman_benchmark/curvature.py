"""Store how sharply the skin curves (1/m) in the vertex colour of the skin meshes: skin.gdshader needs it.

usage: curvature.py in.glb out.glb"""
import json, struct, sys, numpy as np
b = open(sys.argv[1], 'rb').read()
n = struct.unpack('<I', b[12:16])[0]; j = json.loads(b[20:20 + n]); bin_ = bytearray(b[28 + n:])
C = {5123: '<u2', 5125: '<u4', 5126: '<f4'}; W = {'SCALAR': 1, 'VEC3': 3}
def acc(i):
    a = j['accessors'][i]; v = j['bufferViews'][a['bufferView']]
    assert 'byteStride' not in v or v['byteStride'] == W[a['type']] * np.dtype(C[a['componentType']]).itemsize
    return np.frombuffer(bin_, C[a['componentType']], a['count'] * W[a['type']], v.get('byteOffset', 0) + a.get('byteOffset', 0)).reshape(-1, W[a['type']]).copy()
for m in j['meshes']:
    if m['name'] not in ('Skin', 'Body', 'Cartilage'): continue
    for p in m['primitives']:
        P, N = acc(p['attributes']['POSITION']).astype('f8'), acc(p['attributes']['NORMAL']).astype('f8'); T = acc(p['indices']).reshape(-1, 3)
        _, weld = np.unique(np.round(P, 5), axis=0, return_inverse=True); weld = weld.ravel(); k = weld.max() + 1
        E = np.concatenate([T[:, [0, 1]], T[:, [1, 2]], T[:, [2, 0]]]); E = np.concatenate([E, E[:, ::-1]])
        d = P[E[:, 1]] - P[E[:, 0]]; L = np.maximum((d * d).sum(1), 1e-9)
        c = np.abs(((N[E[:, 1]] - N[E[:, 0]]) * d).sum(1)) / L
        a, bb = weld[E[:, 0]], weld[E[:, 1]]; cnt = np.maximum(np.bincount(a, minlength=k), 1)
        v = np.bincount(a, c, k) / cnt
        for _ in range(4): v = .5 * v + .5 * np.bincount(a, v[bb], k) / cnt
        v = v[weld]; print(m['name'], 'curvature 1/m, percentiles', np.percentile(v, [5, 25, 50, 75, 95, 99]).round(1))
        q = np.zeros((len(P), 4), 'u1'); q[:, 0] = np.clip(v / 200 * 255, 0, 255).round(); q[:, 3] = 255
        while len(bin_) % 4: bin_.append(0)
        j['bufferViews'].append(dict(buffer=0, byteOffset=len(bin_), byteLength=q.nbytes)); bin_ += q.tobytes()
        j['accessors'].append(dict(bufferView=len(j['bufferViews']) - 1, componentType=5121, normalized=True, count=len(P), type='VEC4'))
        p['attributes']['COLOR_0'] = len(j['accessors']) - 1
while len(bin_) % 4: bin_.append(0)
j['buffers'][0]['byteLength'] = len(bin_); s = json.dumps(j, separators=(',', ':')).encode(); s += b' ' * (-len(s) % 4)
o = struct.pack('<III', 0x46546C67, 2, 28 + len(s) + len(bin_)) + struct.pack('<II', len(s), 0x4E4F534A) + s + struct.pack('<II', len(bin_), 0x004E4942) + bin_
open(sys.argv[2], 'wb').write(o)
