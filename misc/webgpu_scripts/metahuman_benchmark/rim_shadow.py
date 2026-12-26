"""Bake which skin the light behind him reaches into the vertex colour's green, so that light needs no shadow map. usage: rim_shadow.py in.glb out.glb x,y,z"""
import json, struct, sys, numpy as np, trimesh
b = open(sys.argv[1], 'rb').read(); n, = struct.unpack_from('<I', b, 12); j = json.loads(b[20:20 + n]); base = 28 + n; light = np.array([float(v) for v in sys.argv[3].split(',')])
C = {5121: 'u1', 5123: '<u2', 5125: '<u4', 5126: '<f4'}; W = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}
def acc(i):
    a = j['accessors'][i]; v = j['bufferViews'][a['bufferView']]; assert 'byteStride' not in v or v['byteStride'] == W[a['type']] * np.dtype(C[a['componentType']]).itemsize
    at = v.get('byteOffset', 0) + a.get('byteOffset', 0); return np.frombuffer(b, C[a['componentType']], a['count'] * W[a['type']], base + at).reshape(-1, W[a['type']]).copy(), base + at
M = {m['name']: m['primitives'][0] for m in j['meshes']}
solid = trimesh.util.concatenate([trimesh.Trimesh(acc(M[k]['attributes']['POSITION'])[0], acc(M[k]['indices'])[0].reshape(-1, 3), process=False) for k in ('Skin', 'Body', 'Shirt') if k in M])
out = bytearray(b)
for name in ('Skin', 'Body', 'Cartilage'):
    if name not in M or 'COLOR_0' not in M[name]['attributes']: continue
    p = M[name]; P = acc(p['attributes']['POSITION'])[0].astype('f8'); N = acc(p['attributes']['NORMAL'])[0].astype('f8'); T = acc(p['indices'])[0].reshape(-1, 3)
    rng = np.random.default_rng(1); seen = np.zeros(len(P)); S = 48
    for s in range(S):
        d = light + rng.normal(0, .10, 3) - P; d /= np.linalg.norm(d, axis=1)[:, None]
        # Past the edge of the light, look from the edge: the skin lets light round it.
        d += N * np.maximum(.06 - (d * N).sum(1), 0)[:, None]; d /= np.linalg.norm(d, axis=1)[:, None]
        seen += ~solid.ray.intersects_any(P + N * .0015 + d * .001, d)
    seen /= S; _, weld = np.unique(np.round(P, 5), axis=0, return_inverse=True); weld = weld.ravel(); k = weld.max() + 1
    E = np.concatenate([T[:, [0, 1]], T[:, [1, 2]], T[:, [2, 0]]]); E = np.concatenate([E, E[:, ::-1]]); a, c = weld[E[:, 0]], weld[E[:, 1]]; v = np.bincount(weld, seen, k) / np.bincount(weld, minlength=k); cnt = np.maximum(np.bincount(a, minlength=k), 1)
    for _ in range(2): v = .5 * v + .5 * np.bincount(a, v[c], k) / cnt
    col, at = acc(p['attributes']['COLOR_0']); col[:, 1] = (v[weld] * 255).round(); out[at:at + col.nbytes] = col.tobytes(); print(name, 'lit share', v.mean().round(3))
open(sys.argv[2], 'wb').write(out)
