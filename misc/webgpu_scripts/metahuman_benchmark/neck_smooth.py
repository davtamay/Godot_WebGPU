"""Smooth the skin's normal map on the neck, where the map is stretched and its pores turn into ridges and scales.
usage: neck_smooth.py godot_folder in_normal.png out_folder"""
import json, struct, sys, numpy as np, cv2
root, inn, out = sys.argv[1:4]
import os; src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'stubble.py')).read(); a = src.index("b = open(root"); e = src.index("# The beard's upper edge")
exec(src[a:e])  # position on the body of every texel: pos, x, y, z, ax, step
jaw = np.interp(z, [-.03, -.01, .01, .03, .06, .10], [1.765, 1.750, 1.722, 1.698, 1.672, 1.655])
m = step(.004, -.010, y - jaw) * step(1.505, 1.545, y)  # as before at the seam to the body
m[(y > 5)] = 0
ok = (y < 5).astype('f4')
def soft(img, mask, s):  # a blur that takes nothing from outside the skin's islands
    w = cv2.GaussianBlur(mask, (0, 0), s); r = cv2.GaussianBlur(img * mask[..., None], (0, 0), s) / np.maximum(w, 1e-4)[..., None]; return r
for name, path, sigma, keep in (('skin_normal', inn, 14, .25),):
    im = cv2.imread(path, -1).astype('f4'); S = im.shape[0]; k = S / 2048
    up = lambda q: cv2.resize(q.astype('f4'), (S, S), interpolation=cv2.INTER_LINEAR)
    M = cv2.GaussianBlur(up(m), (0, 0), 5 * k)[..., None].clip(0, 1); O = up(ok)
    rgb = im[..., :3]; low = soft(rgb, O, sigma * k); fine = rgb - low
    res = low + fine * (1 - M * (1 - keep)); im[..., :3] = res
    cv2.imwrite(f'{out}/{name}.png', im.round().clip(0, 255).astype('u1')); print(name, im.shape, 'texels changed', float((M > .5).mean()).__round__(3))
cv2.imwrite('/tmp/neckmask.png', (m * 255).astype('u1'))
