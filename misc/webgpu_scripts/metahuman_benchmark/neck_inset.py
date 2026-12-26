"""Mark the jaw and neck, which lie under the skin in the shadow map (vertex colour alpha, 0 = there). usage: neck_inset.py in.glb out.glb"""
import json, struct, sys, numpy as np
b = bytearray(open(sys.argv[1], 'rb').read())
n, = struct.unpack_from('<I', b, 12); j = json.loads(b[20:20 + n]); base = 28 + n
C = {5121: 'u1', 5123: '<u2', 5126: '<f4'}; W = {'VEC3': 3, 'VEC4': 4}
def acc(i):
    a = j['accessors'][i]; v = j['bufferViews'][a['bufferView']]
    return np.frombuffer(b, C[a['componentType']], a['count'] * W[a['type']], base + v.get('byteOffset', 0) + a.get('byteOffset', 0)).reshape(-1, W[a['type']])
A = [m for m in j['meshes'] if m['name'] == 'Skin'][0]['primitives'][0]['attributes']; P = acc(A['POSITION']); c = acc(A['COLOR_0'])
step = lambda a, b, v: (lambda t: t * t * (3 - 2 * t))(np.clip((v - a) / (b - a), 0, 1))
top = np.interp(P[:, 2], [-.02, .03, .07, .11], [1.752, 1.748, 1.712, 1.690])  # below the ear, below the mouth
neck = step(.006, -.018, P[:, 1] - top) * step(1.505, 1.535, P[:, 1]) * (.3 + .7 * step(.098, .055, P[:, 2]))  # less under the chin, which keeps its shadow; not at the seam to the body
c[:, 3] = np.round(255 * (1 - neck)); open(sys.argv[2], 'wb').write(b); print('neck vertices', (neck > .5).sum())
