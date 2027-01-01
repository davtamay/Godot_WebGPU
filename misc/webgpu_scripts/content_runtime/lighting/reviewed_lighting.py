"""Opt-in export of exact reviewed flat-screen fragment rewrites.

A review binds the three input packs and a set of destination stage slots.
No shader source, vertex stage, descriptor or pipeline lookup is inferred
from differing geometry. The author must first check the fragment inputs,
materials, light and atlas contract in the destination renderer.
"""
from hashlib import sha256
import json


def digest(data):
    return sha256(data).hexdigest()


def identity(text):
    if not isinstance(text, str) or not text:
        raise ValueError("Expected WGSL")
    return digest(text.replace("\r\n", "\n").encode())


def specialize(pack, before, after, *, approved=None, slots=(), enabled=False,
               flat=False, single_level=False, same_lighting=False):
    """Only replace complete fragment-only aliases covered by the manifest."""
    if (enabled is not True or flat is not True or single_level is not True
            or same_lighting is not True or not approved or not slots):
        return pack
    try:
        if approved != tuple(digest(blob) for blob in (pack, before, after)):
            return pack
        selected = set(slots)
        if len(selected) != len(slots) or any(type(i) is not int or i < 0 for i in selected):
            return pack
        header, body, trim = pack.splitlines()
        old_h, old_b, old_t = before.splitlines()
        new_h, new_b, new_t = after.splitlines()
        if (old_h, old_b) != (new_h, new_b):
            return pack
        a, b = json.loads(header), json.loads(old_h)
        del a["engine"], b["engine"]
        if a != b or a["version"] != 1:
            return pack
        orig, result, target = map(json.loads, (old_t, new_t, trim))
        if orig["pipelines"] != result["pipelines"]:
            return pack
        registry = {}
        for row in orig["pipelines"]:
            ref = (row or {}).get("fragment")
            if not ref or ref["entryPoint"] != "main":
                continue
            mid = ref["m"]
            if type(mid) is not int or mid < 0:
                return pack
            key = identity(orig["modules"][mid])
            source = result["modules"][mid]
            if identity(source) != key and registry.setdefault(key, source) != source:
                return pack
        owners, edits, seen = {}, {}, set()
        base = json.loads(body)
        for i, (pipe, row) in enumerate(zip(base["pipelines"], target["pipelines"], strict=True)):
            for kind, ref in (row or {}).items():
                mid = ref["m"]
                if type(mid) is not int or not 0 <= mid < len(target["modules"]):
                    return pack
                owners.setdefault(mid, set()).add((i, kind))
                if i in selected and kind == "fragment":
                    if (pipe["kind"] != "render" or ref["entryPoint"] != "main"
                            or pipe["desc"]["fragment"]["entryPoint"] != "main"):
                        return pack
                    edits[mid] = registry[identity(target["modules"][mid])]
                    seen.add(i)
        if selected != seen:
            return pack
        for mid, replacement in edits.items():
            if any(i not in selected or kind != "fragment" for i, kind in owners[mid]):
                return pack
            target["modules"][mid] = replacement
        return b"\n".join((header, body, json.dumps(target, separators=(",", ":")).encode())) + (
            b"\n" if pack.endswith(b"\n") else b"")
    except (ValueError, TypeError, IndexError, KeyError, AttributeError):
        return pack
