"""Offline Godot stream authoring. All distances are local metres, gravity is -Y."""
import struct
from pathlib import Path

import numpy as np


class Channel:
    """Cubic channel sampled by local Z. Knots are Z, X, positive half-width, surface Y."""

    def __init__(self, knots):
        data = np.array(knots, dtype=np.float64, copy=True)
        if (data.ndim != 2 or data.shape[1] != 4 or len(data) < 2
                or not np.isfinite(data).all() or (np.diff(data[:, 0]) <= 0).any()
                or (data[:, 2] <= 0).any()):
            raise ValueError("Expected finite stream sections with increasing Z and positive widths")
        self.keys = data
        self.keys.flags.writeable = False
        i = np.arange(len(data))
        a = data[np.maximum(i-1, 0)]
        b = data[np.minimum(i+1, len(data)-1)]
        self.slopes = (b[:, 1:] - a[:, 1:]) / (b[:, :1] - a[:, :1])

    def sample(self, z):
        """Clamp at the ends. Reject spline overshoot that inverts a bank."""
        if not np.isfinite(z):
            raise ValueError("Non-finite stream coordinate")
        i = int(np.clip(np.searchsorted(self.keys[:, 0], z)-1, 0, len(self.keys)-2))
        a, b = self.keys[i], self.keys[i+1]
        w = b[0] - a[0]
        t = np.clip((z - a[0])/w, 0., 1.)
        shape = (a[1:]*(1.-3.*t*t+2.*t**3) + b[1:]*(3.*t*t-2.*t**3)
                 + w*t*(1.-t)*((1.-t)*self.slopes[i]-t*self.slopes[i+1]))
        if shape[1] <= 0:
            raise ValueError("Inverted stream bank, add a width control point")
        return shape


def contact_fields(points, tangent_x, rocks):
    """Bake bank contact and downstream wakes into two channels for flow toward -Z.

    Arguments are surface vertices (N,3), centreline dx/dz (N,), and an
    iterable of (centre, radii) pairs describing ellipsoids at the waterline.
    """
    p = np.asarray(points, dtype=float)
    dx = np.asarray(tangent_x, dtype=float)
    if (p.ndim != 2 or p.shape[1] != 3 or dx.shape != (len(p),)
            or not np.isfinite(p).all() or not np.isfinite(dx).all()):
        raise ValueError("Invalid stream vertices or flow")
    shadow = np.zeros(len(p))
    wake = shadow.copy()
    for center, radii in rocks:
        v, r = np.asarray(center), np.asarray(radii)
        if (v.shape != (3,) or r.shape != (3,) or not np.isfinite(v).all()
                or not np.isfinite(r).all() or (r <= 0).any()):
            raise ValueError("Invalid waterline rock")
        if r[0] < .08:
            continue
        x, z = p[:, 0] - v[0], p[:, 2] - v[2]
        shadow = np.maximum(shadow, np.clip(1.32 - np.hypot(x/(r[0]+.092), z/(r[2]+.082)), 0, 1))
        wake = np.maximum(wake, np.exp(-((x-z*dx)/(r[0]*.92+.08))**2 - ((z+.25)/(r[2]+.4))**2))
    return shadow, wake


def write_surface(path, positions, triangles, normals, colors, uv=None, uv2=None):
    """Pack a WAT1 surface for direct ArrayMesh loading. Validate before writing."""
    indices = np.asarray(triangles)
    count = len(positions)
    if (count < 3 or indices.dtype.kind not in 'iu' or indices.ndim != 2
            or indices.shape[1] != 3 or not indices.size or indices.min() < 0
            or indices.max() >= count or max(count, indices.size) > 2147483647):
        raise ValueError("Invalid surface indices")
    payload = [struct.pack('<III', 0x57415431, count, indices.size)]
    for attr, width in ((positions, 3), (normals, 3), (colors, 4), (uv, 2), (uv2, 2)):
        if attr is None and width == 2:
            attr = np.zeros((count, 2))
        buffer = np.asarray(attr, dtype='<f4')
        if buffer.shape != (count, width) or not np.isfinite(buffer).all():
            raise ValueError("Invalid surface attribute")
        payload.append(buffer.tobytes())
    payload.append(indices.astype('<i4').tobytes())
    Path(path).write_bytes(b''.join(payload))
