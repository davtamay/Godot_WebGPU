"""Offline cutout-card visibility. Projects the same rays in every variant.
Two-sided, opaque alpha test, explicit mip and bilinear lookup. This measures
silhouette only. No depth shading, compression, temporal AA or GPU timing.
"""
import numpy as np
from foliage_cards import components, cross, length


def validate(pos, uv, faces):
    if (pos.ndim != 2 or pos.shape[1] != 3 or uv.shape != (len(pos), 2)
            or not np.isfinite(pos).all() or not np.isfinite(uv).all()
            or faces.ndim != 2 or faces.shape[1] != 3 or not len(faces)
            or faces.dtype.kind not in 'ui' or faces.min() < 0 or faces.max() >= len(pos)):
        raise ValueError('Expected finite, indexed, UV mapped triangles')


def masks(pos, uv, faces, mips, cutoff, frame, side=96, repeat=True):
    """One parallel projection, all requested mips. frame maps xyz1 to pixel xy."""
    validate(pos, uv, faces)
    if not 0 < cutoff < 1 or not 1 <= side <= 2048 or not mips or frame.shape != (4, 2) or not np.isfinite(frame).all():
        raise ValueError('Invalid projection, mip count or threshold')
    if any(a.ndim != 2 or not a.size or a.dtype != np.uint8 for a in mips):
        raise ValueError('Expected nonempty single-channel byte mips')
    xy = pos @ frame[:3] + frame[3] - .5
    tris = xy[faces]
    lo = np.ceil(np.clip(tris.min(1), 0, side)).astype(int)
    hi = np.floor(np.clip(tris.max(1), -1, side - 1)).astype(int) + 1
    dims = np.maximum(hi - lo, 0)
    counts = dims[:, 0] * dims[:, 1]
    if counts.sum() > 2_000_000:
        raise ValueError('Too many raster candidates for one offline projection')
    f = np.repeat(np.arange(len(faces)), counts)
    off = np.arange(len(f)) - (np.cumsum(counts) - counts)[f]
    x = lo[f, 0] + off % dims[f, 0]
    y = lo[f, 1] + off // dims[f, 0]
    a, b, c = tris.transpose(1, 0, 2)
    d = np.column_stack((x, y)) - a[f]
    det = cross(b-a, c-a)[f]
    den = np.where(abs(det) < 1e-10, 1., det)
    u = cross(d, (c-a)[f]) / den
    v = cross((b-a)[f], d) / den
    keep = (abs(det) >= 1e-10) & (u >= 0) & (v >= 0) & (u + v <= 1)
    a, b, c = uv[faces[f[keep]]].transpose(1, 0, 2)
    st = a + u[keep, None] * (b-a) + v[keep, None] * (c-a)
    result = np.zeros((len(mips), side, side), bool)
    for i, alpha in enumerate(mips):
        shape = np.array(alpha.shape[::-1])
        texel = st * shape - .5
        low = np.floor(texel).astype(np.int64)
        s, t = (texel - low).T
        def address(q):
            return (q % shape if repeat else np.clip(q, 0, shape - 1)).T
        l, top = address(low)
        r, bottom = address(low + 1)
        sample = (1-t) * ((1-s)*alpha[top,l]+s*alpha[top,r]) + t * ((1-s)*alpha[bottom,l]+s*alpha[bottom,r])
        hit = sample >= 255 * cutoff
        result[i, y[keep][hit], x[keep][hit]] = True
    return result


def repay_area(pos, uv, reference, reduced, limit, stretch=.03):
    """Experimental uniform component dilation. Keep UVs fixed. Never move
    coincident seams, bridge islands, pay for missing islands, or bypass a
    measured displacement budget. Caller must compare masks and UV orientation.
    """
    validate(pos, uv, reference)
    validate(pos, uv, reduced)
    if not np.isfinite(limit) or limit < 0 or not 0 <= stretch <= .1:
        raise ValueError('Invalid displacement budget')
    groups = components(reference)
    def index(faces):
        rows = np.array([[groups.get(i, -1) for i in tri] for tri in faces])
        if (rows < 0).any() or (rows != rows[:, :1]).any():
            raise ValueError('Unknown vertex or bridge between islands')
        return rows[:, 0]
    before, after = index(reference), index(reduced)
    if set(before) != set(after) or len(set(components(reduced).values())) != len(set(before)):
        raise ValueError('Lost or fractured island')
    def area(f):
        a,b,c = pos[f].transpose(1,0,2)
        return length(np.cross(b-a,c-a)).sum() * .5
    _, inv, num = np.unique(pos, axis=0, return_inverse=True, return_counts=True)
    seam = num[inv.reshape(-1)] > 1
    out = pos.astype(float)
    for group in set(before):
        src, dst = reference[before==group], reduced[after==group]
        ids = np.unique(dst)
        if seam[np.unique(src)].any():
            continue
        old, new = area(src), area(dst)
        if new <= 1e-12 or new >= old:
            continue
        delta = pos[ids] - pos[ids].mean(0)
        gain = min(np.sqrt(old/new)-1, stretch, limit / length(delta).max())
        out[ids] += delta * gain
    return out


def transition(reference, candidate):
    """Quantify silhouette loss, expansion and motion instability by mip.
    Inputs are bool [view, phase, mip, height, width]. Each phase pair
    shares a camera, apart from a known deterministic subpixel displacement.
    """
    if (reference.shape != candidate.shape or reference.ndim != 5 or reference.shape[1] != 2
            or not reference.size or reference.dtype != bool or candidate.dtype != bool):
        raise ValueError('Expected paired nonempty visibility masks')
    diff = candidate ^ reference
    churn = diff[:, 1] ^ diff[:, 0]
    def count(a):
        return a.sum(axis=(-1, -2))
    src = count(reference)
    total = src.sum(axis=(0, 1))
    if not total.all():
        raise ValueError('No reference coverage at one or more mip levels')
    def pct(a):
        return np.round(100. * count(a).sum((0, 1)) / total, 4).tolist()
    return dict(lost=pct(reference & ~candidate), gained=pct(~reference & candidate),
                xor=pct(diff), peakXor=np.round(100*(count(diff)/np.maximum(1, src)).max((0, 1)), 4).tolist(),
                churn=np.round(200.*count(churn).sum(0)/total, 4).tolist())
