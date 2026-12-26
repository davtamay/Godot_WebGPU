"""Paint a day's beard into the skin: a cool shade where it grows and single short hairs. usage: stubble.py godot_folder in_color.png in_rough.png out_folder"""
import json, struct, sys, numpy as np, cv2
root, ic, ir, out = sys.argv[1:5]
b = open(root + '/coolguy.glb', 'rb').read(); n, = struct.unpack_from('<I', b, 12); j = json.loads(b[20:20 + n]); B = b[28 + n:]
C = {5121: 'u1', 5123: '<u2', 5125: '<u4', 5126: '<f4'}; W = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}
def acc(i):
    a = j['accessors'][i]; v = j['bufferViews'][a['bufferView']]
    return np.frombuffer(B, C[a['componentType']], a['count'] * W[a['type']], v.get('byteOffset', 0) + a.get('byteOffset', 0)).reshape(-1, W[a['type']])
p = [m for m in j['meshes'] if m['name'] == 'Skin'][0]['primitives'][0]; at = p['attributes']
P, UV, T = acc(at['POSITION']).astype('f4'), acc(at['TEXCOORD_0']), acc(p['indices']).reshape(-1, 3).astype(int)
R = 1024; pos = np.full((R, R, 3), np.nan, 'f4')
for q, t in zip(UV[T] * R - .5, T):
    lo = np.maximum(np.floor(q.min(0)).astype(int), 0); hi = np.minimum(np.ceil(q.max(0)).astype(int), R - 1)
    if (hi < lo).any(): continue
    xs, ys = np.meshgrid(np.arange(lo[0], hi[0] + 1), np.arange(lo[1], hi[1] + 1)); a, c, d = q; D = (c[0] - a[0]) * (d[1] - a[1]) - (c[1] - a[1]) * (d[0] - a[0])
    if abs(D) < 1e-9: continue
    v = ((xs - a[0]) * (d[1] - a[1]) - (ys - a[1]) * (d[0] - a[0])) / D; w = ((c[0] - a[0]) * (ys - a[1]) - (c[1] - a[1]) * (xs - a[0])) / D; u = 1 - v - w
    s = (u > -.05) & (v > -.05) & (w > -.05); pos[ys[s], xs[s]] = np.stack([u[s], v[s], w[s]], 1) @ P[t]
x, y, z = [np.nan_to_num(pos[..., i], nan=9) for i in range(3)]; ax = np.abs(x)
step = lambda a, b, v: (lambda t: t * t * (3 - 2 * t))(np.clip((v - a) / (b - a), 0, 1))
# The beard's upper edge drops from the sideburn to the corner of the moustache.
top = np.interp(z, [-.01, .02, .05, .075, .095, .14], [1.775, 1.768, 1.722, 1.710, 1.722, 1.728])
m = step(0.010, -0.014, y - top) * step(1.622, 1.668, y) * step(-.012, .012, z) * step(-.03, .02, z + (y - 1.66) * .5)
mouth = np.sqrt((ax / .029) ** 2 + ((y - 1.7015) / .0115) ** 2); m *= np.where(z > .085, step(.95, 1.75, mouth), 1)
m *= 1 - .45 * step(.030, .0, np.hypot(ax - .055, y - 1.70)) * (z > .03)  # thinner on the cheeks
m *= 1 - step(1.722, 1.730, y) * step(.027, .021, z)  # none on the ears
m[y > 5] = 0
im = cv2.imread(ic, -1).astype('f4') / 255; S = im.shape[0]; M = cv2.resize(cv2.GaussianBlur(m.astype('f4'), (0, 0), 3), (S, S), interpolation=cv2.INTER_CUBIC).clip(0, 1)
cv2.imwrite(out + '/beard_mask.png', (M * 255).astype('u1'))
rng = np.random.default_rng(7); H = np.zeros((S * 2, S * 2), 'u1')  # hairs, drawn at twice the size
N = 140000; pts = rng.random((N * 6, 2)) * S; keep = rng.random(len(pts)) < M[pts[:, 1].astype(int), pts[:, 0].astype(int)] ** 1.6; pts = pts[keep][:N]
for (px, py), l, g, dx in zip(pts * 2, rng.uniform(2.5, 7, N), rng.integers(90, 255, N), rng.normal(0, .35, N)):
    cv2.line(H, (int(px * 8), int(py * 8)), (int((px + dx * l) * 8), int((py + l) * 8)), int(g), 2, cv2.LINE_AA, 3)
hair = cv2.resize(H, (S, S), interpolation=cv2.INTER_AREA).astype('f4') / 255
patch = cv2.resize(rng.random((48, 48)).astype('f4'), (S, S), interpolation=cv2.INTER_CUBIC).clip(0, 1); D = M * (.75 + .5 * (patch - .5))
lin = im[..., :3] ** 2.2; shade = np.array([.76, .72, .66], 'f4')  # BGR: the skin's red goes first
lin *= 1 - D[..., None] * (1 - shade); dark = np.array([.022, .030, .045], 'f4')
k = (hair * .66)[..., None]; lin = lin * (1 - k) + dark * k; im[..., :3] = lin.clip(0, 1) ** (1 / 2.2)
cv2.imwrite(out + '/skin_color.png', (im * 255).round().astype('u1'))
r = cv2.imread(ir, -1).astype('f4'); rm = cv2.resize(M, r.shape[1::-1]); add = rm * 16; cv2.imwrite(out + '/skin_rough.png', (r + (add if r.ndim == 2 else add[..., None])).clip(0, 255).round().astype('u1')); print(len(pts), M.mean())
