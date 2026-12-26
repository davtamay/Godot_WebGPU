"""Make PlayCanvas's character and skin from the Godot project's, so both show the same man.
usage: playcanvas_model.py godot_project out_dir
- the model as it is, with the motion of head, neck and body as cubic splines (view.gd does that at load)
- how open the skin is (blue of the vertex colour) as PlayCanvas's vertex ambient occlusion
- skin maps as WebP, eyes with what eye.gdshader draws painted in"""
import gzip, json, struct, sys, numpy as np
from PIL import Image
src, out = sys.argv[1:3]
b = open(src + '/coolguy.glb', 'rb').read(); n, = struct.unpack_from('<I', b, 12); j = json.loads(b[20:20 + n]); blob = bytearray(b[28 + n:])
C = {5121: 'u1', 5123: '<u2', 5125: '<u4', 5126: '<f4'}; W = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}
def acc(i):
    a = j['accessors'][i]; v = j['bufferViews'][a['bufferView']]
    return np.frombuffer(blob, C[a['componentType']], a['count'] * W[a['type']], v.get('byteOffset', 0) + a.get('byteOffset', 0)).reshape(-1, W[a['type']]).copy()
def add(x, kind):
    while len(blob) % 4: blob.append(0)
    j['bufferViews'].append({'buffer': 0, 'byteOffset': len(blob), 'byteLength': x.nbytes}); blob.extend(x.tobytes())
    j['accessors'].append({'bufferView': len(j['bufferViews']) - 1, 'componentType': 5126, 'count': len(x), 'type': kind}); return len(j['accessors']) - 1
for m in j['meshes']:
    for p in m['primitives']:
        if 'COLOR_0' in p['attributes']:
            a = j['accessors'][p['attributes']['COLOR_0']]; v = j['bufferViews'][a['bufferView']]; c = acc(p['attributes']['COLOR_0'])
            assert c.dtype == np.uint8 and 'byteStride' not in v
            c[:, 2] = np.round(255 * .45 + .55 * c[:, 2]); c[:, 3] = 255; o = v.get('byteOffset', 0) + a.get('byteOffset', 0); blob[o:o + c.nbytes] = c.tobytes()
an = j['animations'][0]; smooth = 0
for ch in an['channels']:
    name = j['nodes'][ch['target']['node']]['name']
    if not name.startswith(('pelvis', 'spine_', 'neck_', 'head', 'clavicle_')): continue
    s = dict(an['samplers'][ch['sampler']]); t = acc(s['input'])[:, 0]; x = acc(s['output']).astype('f4')
    if len(t) < 3: continue
    if ch['target']['path'] == 'rotation':
        for i in range(1, len(x)):
            if x[i] @ x[i - 1] < 0: x[i] = -x[i]
    d = np.zeros_like(x); d[1:-1] = (x[2:] - x[:-2]) / (t[2:] - t[:-2])[:, None]; d[0] = d[-1] = (x[1] - x[0] + x[-1] - x[-2]) / (t[1] - t[0] + t[-1] - t[-2])
    s['output'] = add(np.stack([d, x, d], 1).reshape(-1, x.shape[1]).astype('<f4'), 'VEC%d' % x.shape[1]); s['interpolation'] = 'CUBICSPLINE'
    an['samplers'].append(s); ch['sampler'] = len(an['samplers']) - 1; smooth += 1
while len(blob) % 4: blob.append(0)
j['buffers'][0]['byteLength'] = len(blob); h = json.dumps(j, separators=(',', ':')).encode(); h += b' ' * (-len(h) % 4)
glb = struct.pack('<4sII', b'glTF', 2, 28 + len(h) + len(blob)) + struct.pack('<I4s', len(h), b'JSON') + h + struct.pack('<I4s', len(blob), b'BIN\0') + blob
open(out + '/character.bin', 'wb').write(gzip.compress(glb, 9, mtime=0)); print('smooth tracks', smooth)
for f, q in (('skin_color', 90), ('skin_rough', 88), ('skin_normal', 92)): Image.open(f'{src}/tex/{f}.png').convert('RGB').save(f'{out}/{f}.webp', quality=q, method=6)
st = lambda a, b, v: (lambda t: t * t * (3 - 2 * t))(np.clip((v - a) / (b - a), 0, 1))
lin = lambda c: np.where(c <= .04045, c / 12.92, ((c + .055) / 1.055) ** 2.4); enc = lambda c: np.where(c <= .0031308, c * 12.92, 1.055 * np.clip(c, 0, 1) ** (1 / 2.4) - .055)
from scipy.ndimage import map_coordinates
for e in 'lr':  # eye.gdshader, seen from the front
    img = lin(np.asarray(Image.open(f'{src}/tex/eye_{e}.png').convert('RGB')) / 255.); S = len(img); R, M = .137, .15
    y, x = np.mgrid[0:S, 0:S]; cx, cy = (x + .5) / S - .5, (y + .5) / S - .5; r = np.hypot(cx, cy)
    base = np.stack([map_coordinates(img[..., k], [(cy * M / R + .5) * S - .5, (cx * M / R + .5) * S - .5], order=1, mode='nearest') for k in range(3)], -1)
    I = lambda a: a[..., None]
    iris = base * lin(np.array([.86, .80, .80])) * I(.62 + .55 * np.clip(.5 + cy / R * .6, 0, 1)) * I(1 - .4 * st(R * .82, R * 1.04, r))
    grey = I(iris @ [.3, .55, .15]); iris = grey + (iris - grey) * .72; pupil = I(1 - st(.042 * .82, .042 * 1.18, r)); iris = iris * (1 - pupil) + .004 * pupil
    white = base * lin(np.array([.93, .89, .87])) * I(1 - .45 * st(R, .42, r)); k = I(1 - st(R * .9, R * 1.08, r))
    lid = (1 - st(-.135, .02, cy)) * .7 + .25 * st(.10, .16, cy)
    Image.fromarray((enc((white * (1 - k) + iris * k) * I(1 - lid)) * 255).round().astype('u1')).save(f'{out}/eye_{e}.webp', quality=92, method=6)
