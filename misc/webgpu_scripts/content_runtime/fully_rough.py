"""Prune zero-weight environment reads in reviewed fully rough material variants."""
import hashlib
import json
import re

REVIEWED = frozenset({
    "33e6f11c39a9afa40b5a9ce5176539cccdd2a08e9bd672a2fb9f3d44ad656878",
    "f3a564c823f0d35b7c6b9b263555a32d2b5f9fa29b55041f6601ec8e711649ec",
    "38e6b49828d4edb15405d5a9889f23d6f01159315a45952f40211219c33a7b25",
    "b421556ead27af9c5554ae029765872ad93f35e6836fc339bc5aa4d92a6e146b",
    "fb347eede0d5841ab350e6dc3c088b8b9c75cfabc5fa89973364ec38d69f5528",
    "79eca3f2d762101cdb93e53bb5bda7a407f18553c8e17fb99c62115f9e426bef",
})


def digest(code):
    return hashlib.sha256(code.encode('utf-8')).hexdigest()


def specialize(code):
    if digest(code) not in REVIEWED:
        raise ValueError("Unknown roughness expression")
    # Exact reviewed graph: clamp(1 + min(positive * |dN|^2, positive), 0, 1).
    # No dependency of roughness on the eye, texture or normal remains.
    n = int(re.search(r'let v_(\d+) = sqrt\(min\(1.0h, \(1.0h \+ min\(', code)[1])
    rows = code.splitlines(keepends=True)
    def row(offset):
        i, = [i for i,s in enumerate(rows) if f"let v_{n+offset} = " in s]
        return i
    def set_expr(offset, expr):
        i = row(offset)
        rows[i] = f"      let v_{n+offset} = {expr};\n"

    normal = re.search(r'vec3<f32>\((v_\d+)\)', rows[row(-3)])[1]
    for j in (-2, -1, 3, 7, 9, 33, 34):
        rows[row(j)] = ""
    set_expr(0, "godotFullRoughness")
    rows[row(0)] = "      let godotFullRoughness = 1.0h;\n" + rows[row(0)]
    # mix(reflect(-V, N), N, 1) is N. The dot term then saturates to one.
    set_expr(4, normal)
    set_expr(5, "1.0h")
    set_expr(8, "7.0f")
    # The radiance layer coordinate is exactly 7. Its fraction is zero.
    # Keep the original UV clamp, gradient-derived LOD and first filtered sample.
    i = row(35)
    start = rows[i].index("mix(")
    stop = rows[i].index(" * 2.0h)", start)
    rows[i] = rows[i][:start] + f"v_{n+32}" + rows[i][stop:]
    return "".join(rows)


def optimize(raw, *, enabled=False, nonnegative_limiter=False, immersive=True):
    """Only opt in for ordinary exports with finite nonnegative roughness limiter settings."""
    if enabled is not True or nonnegative_limiter is not True or immersive is not False or not isinstance(raw, bytes):
        return raw
    try:
        header, base, trim = raw.splitlines()
        table = json.loads(trim)
        modules = table['modules']
        if not isinstance(modules, list) or not all(isinstance(s, str) for s in modules):
            return raw
        ids = {i for i, code in enumerate(modules) if digest(code) in REVIEWED}
        found = set()
        for p in table['pipelines']:
            if p is None:
                continue
            for k, ref in p.items():
                i = ref['m']
                if type(i) is not int or not 0 <= i < len(modules):
                    return raw
                if i in ids:
                    if k != 'fragment' or ref['entryPoint'] != 'main':
                        return raw
                    found.add(i)
        if not found:
            return raw
        for i in found:
            modules[i] = specialize(modules[i])
        return b'\n'.join([header, base, json.dumps(table, separators=(',', ':')).encode()]) + (
            b'\n' if raw.endswith(b'\n') else b'')
    except (KeyError, IndexError, AttributeError, ValueError, TypeError):
        return raw
