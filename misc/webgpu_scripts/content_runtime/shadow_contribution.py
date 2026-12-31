"""Export-time light contribution guards for reviewed single-directional WGSL stages."""
import hashlib
import json
import re

# Exact stage digest -> one-sided BRDF. A transmitted surface cannot skip a back light.
REVIEWED = {
    "f43b08115230263e23e84476ca7918dbadfabcc7840fe7c9e7e1f28566aa9ad8": True,
    "02bf5f603f31669f0ccc9ed1fb6354b9dcbb08ea2cfdea31a2e85c2431a502fa": True,
    "8f27d6630908db6792e1078cf02bbee37244d4e04d1ebbad94523216433a1d23": False,
    "50f9a3162587748799c2b231adec0535a1089e93cf658c95699a4547e36cf708": False,
    "d13ef637b729e1cb4515be027c1bd37fd5049225645193fa3372bff8aef4707a": False,
    "6ba9a018d1ec472a56b519a49a784b635d717ca491604801d871fa38bce334e5": False,
    "8bbbb0ceb63f7e65afffadba3f1dc99ec7fad1094726a3f8ca3731ff025bab22": False,
    "a8d72318a27824f85f3530f514d0c48249399f4e9e1ff534dcd6a5b291d518a0": False,
    "38f3d5f23cab06fee5a475093e16ab13f577829e7574f0d9469d2a0f5aa0bd6b": True,
    "9bf73a8fa79835afd1a8cacfa14398ba3529f0dd9ef3dbd6700edceb01b8179d": True,
    "77c5fb9550882f29a5e6cb9e2a37e2758926d5e0565289a910f7b77429e26021": True,
}

def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def transform(code):
    one_sided = REVIEWED.get(digest(code))
    if one_sided is None:
        raise ValueError("Unknown light function")
    lines = code.splitlines(keepends=True)
    def locate(needle):
        i, = [j for j, line in enumerate(lines) if needle in line]
        return i

    depth = locate(" = main_loc0_Input.z;")
    n = int(re.search(r"let v_(\d+)", lines[depth])[1])
    v = lambda delta: f"v_{n + delta}"
    def decl(delta):
        return locate(f"let {v(delta)} = ")
    fade = decl(153)
    end = locate(f"{v(-1)} = mix({v(152)}, 1.0h, ")
    if end != fade + 4 or not depth < fade or "clamp(" not in lines[end - 1]:
        raise ValueError("Unexpected fade")
    # Move the original clamped factor before cascade selection. Only the
    # exactly saturated endpoint has zero weight on the sampled visibility.
    indent = lines[depth].split("let")[0]
    moved = lines[fade:end]
    lines[fade:end] = [""] * 4
    lines[depth] += "".join(moved) + (
        f"{indent}if ({v(156)} == 1.0f) {{\n"
        f"{indent}  {v(-1)} = 1.0h;\n{indent}}} else {{\n")
    lines[end] += indent + "}\n"
    # Texture is single-level. Use explicit level zero in non-uniform flow.
    compare = locate("textureSampleCompare(directional_shadow_atlas,")
    lines[compare] = lines[compare].replace("textureSampleCompare(", "textureSampleCompareLevel(")

    if one_sided:
        # Both additive terms have the same max(dot(N,L), 0) factor.
        # Keep all normal, roughness and environment derivatives outside.
        start = locate(f"let {v(-2)} = (52u + ")
        finish = locate(f"{v(160)} = {v(203)};")
        ids = [decl(x) for x in (167, 177, 181, 183)]
        if not start < depth < end < min(ids) < max(ids) < finish:
            raise ValueError("Unexpected BRDF")
        moved = [lines[i] for i in ids]
        for i in ids:
            lines[i] = ""
        indent = lines[start].split("let")[0]
        lines[start] = "".join(moved) + f"{indent}if ({v(183)} != 0.0h) {{\n" + lines[start]
        lines[finish] += indent + "}\n"
    return "".join(lines)


def optimize(raw, *, enabled=False, shadow_mips=None, immersive=True):
    """Specialize the optional half-precision table. Unknown layouts keep their original bytes."""
    if (enabled is not True or type(shadow_mips) is not int or shadow_mips != 1
            or immersive is not False or not isinstance(raw, bytes)):
        return raw
    try:
        header, base, trim = raw.splitlines()
        table = json.loads(trim)
        modules = table["modules"]
        if not isinstance(modules, list) or not all(isinstance(m, str) for m in modules):
            return raw
        tested = set()
        for row in table["pipelines"]:
            if row is None:
                continue
            for stage, entry in row.items():
                i = entry["m"]
                if type(i) is not int or not 0 <= i < len(modules):
                    return raw
                if digest(modules[i]) in REVIEWED:
                    if stage != "fragment" or entry["entryPoint"] != "main":
                        return raw
                    tested.add(i)
        if not tested:
            return raw
        for i in tested:
            modules[i] = transform(modules[i])
        return (header + b"\n" + base + b"\n" +
                json.dumps(table, separators=(",", ":")).encode() + (b"\n" if raw.endswith(b"\n") else b""))
    except (ValueError, TypeError, KeyError, IndexError, AttributeError):
        return raw
