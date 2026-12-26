"""Paint a day's beard into the skin: a cool shade where it grows and single short hairs. usage: stubble.py godot_folder in_color.png in_rough.png out_folder"""
import json, struct, sys, numpy as np, cv2
root, ic, ir, out = sys.argv[1:5]; PER_MM2 = 1.7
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
m *= 1 - step(1.680, 1.726, y) * step(.036, .010, z)  # thins out on the neck below the ears, none on them
# Trimmed: it ends behind the jaw and above the throat, so the side of the neck is clean.
jaw = np.interp(z, [-.02, .03, .06, .10], [1.712, 1.698, 1.672, 1.655]); m *= step(-.012, .010, y - jaw)
m[y > 5] = 0
im = cv2.imread(ic, -1).astype('f4') / 255; S = im.shape[0]; M = cv2.resize(cv2.GaussianBlur(m.astype('f4'), (0, 0), 3), (S, S), interpolation=cv2.INTER_CUBIC).clip(0, 1)
cv2.imwrite(out + '/beard_mask.png', (M * 255).astype('u1'))
rng = np.random.default_rng(7); H = np.zeros((S * 2, S * 2), 'f4')
# Hairs are placed and drawn in millimetres on the skin: the map is stretched on the neck,
# and strokes of one size on the map would turn into long scales there.
f = np.where(np.isnan(pos), 0, pos) * 1000; ok = ~np.isnan(pos[..., 0])
du = np.roll(f, -1, 1) - np.roll(f, 1, 1); dv = np.roll(f, -1, 0) - np.roll(f, 1, 0); du *= R / S / 2; dv *= R / S / 2  # mm per texel of the full map
ok &= np.roll(ok, 1, 0) & np.roll(ok, -1, 0) & np.roll(ok, 1, 1) & np.roll(ok, -1, 1)
E, G, FF = (du * du).sum(-1), (dv * dv).sum(-1), (du * dv).sum(-1); det = E * G - FF * FF; area = np.sqrt(np.maximum(det, 0)) * ok; area[area > 4] = 0
print('mm per texel, cheek and neck', np.median(np.sqrt(area[(m > .6) & (y > 1.68)])).round(3), np.median(np.sqrt(area[(m > .3) & (y < 1.665)])).round(3))
Mr = cv2.resize(M, (R, R), interpolation=cv2.INTER_AREA); chance = area * (S / R) ** 2 * PER_MM2 * Mr ** 1.6
n = rng.poisson(chance); py, px = np.nonzero(n); c = n[py, px]; py, px = np.repeat(py, c), np.repeat(px, c); N = len(px)
l = rng.uniform(.4, .85, N); lean = rng.normal(0, .3, N); g = rng.uniform(.4, 1, N)
jit = rng.random((N, 2)); w = np.zeros((N, 3)); w[:, 1] = -1; w[:, 0] = lean; w[:, 2] = -.25 + rng.normal(0, .2, N)
U, V = du[py, px], dv[py, px]; e, gg, h, D2 = E[py, px], G[py, px], FF[py, px], det[py, px]
A, C2 = (w * U).sum(1), (w * V).sum(1); sx, sy = (A * gg - C2 * h) / D2, (C2 * e - A * h) / D2  # which way on the map leads down his face
size = np.linalg.norm(U * sx[:, None] + V * sy[:, None], axis=1); sx, sy = sx / size * l, sy / size * l
wide = area[py, px] * np.hypot(sx, sy) / l  # width of one texel across the hair, in mm
for i in range(N):
    if not np.isfinite(sx[i]) or np.hypot(sx[i], sy[i]) > 40: continue
    x0, y0 = (px[i] + jit[i, 0]) * S / R * 2, (py[i] + jit[i, 1]) * S / R * 2; k = float(g[i] * min(1., .16 / wide[i]))
    x1, y1 = x0 + sx[i] * 2, y0 + sy[i] * 2; X, Y = int(min(x0, x1)) - 3, int(min(y0, y1)) - 3; Wd, Hd = int(abs(x1 - x0)) + 8, int(abs(y1 - y0)) + 8
    if X < 0 or Y < 0 or X + Wd > S * 2 or Y + Hd > S * 2: continue
    t = np.zeros((Hd, Wd), 'u1'); cv2.line(t, (int((x0 - X) * 8), int((y0 - Y) * 8)), (int((x1 - X) * 8), int((y1 - Y) * 8)), 255, 2, cv2.LINE_AA, 3)
    p = H[Y:Y + Hd, X:X + Wd]; np.maximum(p, t * k, out=p)
hair = cv2.resize(H, (S, S), interpolation=cv2.INTER_AREA).astype('f4') / 255
patch = cv2.resize(rng.random((48, 48)).astype('f4'), (S, S), interpolation=cv2.INTER_CUBIC).clip(0, 1); D = M * (.75 + .5 * (patch - .5))
lin = im[..., :3] ** 2.2; shade = np.array([.76, .72, .66], 'f4')  # BGR: the skin's red goes first
lin *= 1 - D[..., None] * (1 - shade); dark = np.array([.022, .030, .045], 'f4')
k = (hair * .66 * step(0, .55, M))[..., None]; lin = lin * (1 - k) + dark * k; im[..., :3] = lin.clip(0, 1) ** (1 / 2.2)
cv2.imwrite(out + '/skin_color.png', (im * 255).round().astype('u1'))
r = cv2.imread(ir, -1).astype('f4'); rm = cv2.resize(M, r.shape[1::-1]); add = rm * 16; cv2.imwrite(out + '/skin_rough.png', (r + (add if r.ndim == 2 else add[..., None])).clip(0, 255).round().astype('u1')); print(N, 'hairs', M.mean())
