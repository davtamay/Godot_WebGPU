"""Offline single-split specialization for verified orthographic-only light families."""
import hashlib
import json
import re

# Exact trimmed half-precision directional fragment programs with shadow fade.
REVIEWED = frozenset({
    "86e24ab6fc834ed35d3acdca3901fb3f1aa81c8fb227d4df04be111321c77e96",
    "41a8040d883cd21f0d2f7ba53a9bf423d97fc68d4de4b5bd385507b6bd727f46",
    "b26e87abeb9fffe5ffc140319fc6f77b9e9ac76bf32e57b6cae597271dc86d36",
    "7f37063c70ea4492a18315740ef13d4da41145b66343e078617db00aba2598d3",
    "4158cd1e6e84aa2f4660b93c05164e557ba0f97e954ed486f30c2229633fd754",
    "e79f3b35c61b51056ef2ccb2113864945a49c96b701dd505557b3b46e4867543",
    "dc5df84eb3c385511ae948f449c9af01cbb44ce671258ed585e04251671233b1",
    "a8a49c4d1b6838535624fa33ca705f52d5a9b304f432b9903385b64563e61635",
    "0d0438c5964184439be39d94a643e5f6d388e00c58db12eca2c256aea8f5338d",
})


def digest(code):
    return hashlib.sha256(code.encode("utf-8")).hexdigest()


def specialize(code):
    if digest(code) not in REVIEWED:
        raise ValueError("Unreviewed directional shader")
    rows = code.splitlines(keepends=True)
    first, = [i for i, line in enumerate(rows) if "((160u + " in line]
    region = rows[first:first + 86]
    if (len(region) != 86 or region[18].strip() != "} else {" or region[-1].strip() != "}" or
            "((176u + " not in region[15] or not re.fullmatch(r"v_\d+ = 1\.0f;", region[16].strip())):
        raise ValueError("Unexpected cascade layout")
    # LightStorage repeats split zero, its matrix and both biases in all four
    # slots. Every nonzero finite split ratio is one. Keep that exact first
    # transform, all eight comparisons, the original fade and depth coverage.
    kept = region[2:4] + [line[2:] for line in region[5:18]]
    rows[first:first + 86] = kept
    return "".join(rows)


def optimize(raw, *, enabled=False, orthographic_only=False, repeated_splits=False, immersive=True):
    """Require explicit material, renderer and pass contracts. Preserve original fallback rows."""
    if (enabled is not True or orthographic_only is not True or repeated_splits is not True or
            immersive is not False or not isinstance(raw, bytes)):
        return raw
    try:
        header, base, trimmed = raw.splitlines()
        data = json.loads(trimmed)
        modules = data["modules"]
        if not isinstance(modules, list) or not all(isinstance(s, str) for s in modules):
            return raw
        eligible = {i for i, s in enumerate(modules) if digest(s) in REVIEWED}
        found = set()
        for stages in data["pipelines"]:
            if stages is None:
                continue
            for stage, ref in stages.items():
                i = ref["m"]
                if type(i) is not int or not 0 <= i < len(modules):
                    return raw
                if i in eligible:
                    if stage != "fragment" or ref["entryPoint"] != "main":
                        return raw
                    found.add(i)
        if not found:
            return raw
        for i in found:
            modules[i] = specialize(modules[i])
        return b"\n".join([header, base, json.dumps(data, separators=(",", ":")).encode()]) + (
            b"\n" if raw.endswith(b"\n") else b"")
    except (KeyError, IndexError, ValueError, AttributeError, TypeError):
        return raw
