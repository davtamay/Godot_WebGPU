"""Offline replay of reviewed render variants in a verified, named late group."""
from copy import deepcopy
from hashlib import sha256
import json


def _check(condition, reason):
    if not condition:
        raise ValueError(reason)


def _unique(items):
    result = dict(items)
    _check(len(result) == len(items), "duplicate key")
    return result


def _encode(value, *, canonical=False):
    return json.dumps(value, separators=(",", ":"), sort_keys=canonical, allow_nan=False).encode()


def _reference(ref, key, table):
    _check(type(ref) is dict and set(ref) == {key}, "unsupported reference")
    index = ref[key]
    _check(type(index) is int and 0 <= index < len(table), "invalid reference index")
    return table[index]


def _find(item, table):
    target = _encode(item, canonical=True)
    hits = [i for i, value in enumerate(table) if _encode(value, canonical=True) == target]
    _check(len(hits) == 1, "unavailable or ambiguous layout")
    return hits[0]


def _remap(row, source, dest, group):
    _check(set(row) == {"group", "kind", "desc"} and row["group"] == group
           and row["kind"] == "render", "expected a recorded render row in the target group")
    desc = deepcopy(row["desc"])
    _check({"fragment", "vertex", "layout"} <= desc.keys() and "compute" not in desc,
           "requires a full render descriptor")
    for key in ("vertex", "fragment"):
        stage = desc[key]
        shader = _reference(stage["module"], "m", source["modules"])
        _check(type(shader) is str and shader.strip() and dest["modules"].count(shader) == 1,
               "unavailable or ambiguous full shader")
        stage["module"] = {"m": dest["modules"].index(shader)}
    layout = _reference(desc["layout"], "p", source["pls"])
    _check(type(layout) is list, "requires an explicit pipeline layout")
    bindings = [{"g": _find(_reference(ref, "g", source["bgls"]), dest["bgls"])}
                for ref in layout]
    desc["layout"] = {"p": _find(bindings, dest["pls"])}
    return {"group": group, "kind": "render", "desc": desc}


def rebind_variants(pack: bytes, recording: bytes, wasm: bytes, profile: dict) -> bytes:
    """Return a complete new pack, without altering the inputs. The profile must be trusted.

    Supply reviewed row indices in desired submission order. A recording with a
    blank engine header requires explicit opt-in plus a verified binary digest.
    """
    try:
        return _rebind(pack, recording, wasm, profile)
    except (KeyError, TypeError, AttributeError, IndexError) as e:
        raise ValueError("invalid profile or pack structure") from e


def _rebind(pack, recording, wasm, profile):
    for name, data in (("pack", pack), ("recording", recording), ("wasm", wasm)):
        _check(data and sha256(data).hexdigest() == profile[name], name + " revision mismatch")
    header, body, trim = [json.loads(line, object_pairs_hook=_unique) for line in pack.splitlines()]
    recorded, source = [json.loads(line, object_pairs_hook=_unique) for line in recording.splitlines()]
    _check(type(header["version"]) is int and header["version"] == 1 and
           type(header["engine"]) is str and header["engine"] and header["engine"] == profile["engine"],
           "invalid engine revision")
    if recorded["engine"] == "" and profile.get("allow_blank_recording_engine") is True:
        recorded["engine"] = header["engine"]
    _check(_encode(header, canonical=True) == _encode(recorded, canonical=True), "recording header mismatch")
    group = profile["group"]
    _check(type(group) is str and group.strip() and group != "0", "expected a named late group")
    rows = body["pipelines"]
    positions = [i for i, row in enumerate(rows) if row.get("group") == group]
    _check(positions and positions == list(range(positions[0], positions[-1] + 1)),
           "absent or fragmented destination group")
    _check(positions[0] > 0 and not rows[0].get("group")
           and all(row.get("group") for row in rows[positions[0]:]),
           "group insertion must preserve startup positions")
    _check(len(trim["pipelines"]) == len(rows), "misaligned trim slots")
    known = {_encode(r["desc"], canonical=True) for r in rows}
    additions = []
    for index, digest in profile["rows"]:
        row = _reference({"i": index}, "i", source["pipelines"])
        _check(sha256(_encode(row, canonical=True)).hexdigest() == digest, "recorded row mismatch")
        result = _remap(row, source, body, group)
        key = _encode(result["desc"], canonical=True)
        _check(key not in known, "duplicate descriptor")
        known.add(key)
        additions.append(result)
    _check(additions, "empty variant selection")
    start = positions[0]
    rows[start:start] = additions
    trim["pipelines"][start:start] = [None] * len(additions)
    return b"\n".join(map(_encode, (header, body, trim)))
