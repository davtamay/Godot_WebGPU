"""Opt-in terminal export step for a verified, static launch manifest.

The caller must audit its consumers and supply the exact accepted key contract.
Every detached branch remains byte-for-byte available in the full JSON sidecar.
Never run before final asset rewriting or for a dynamic scene selector.
"""
import hashlib
import json
import math


def _checked_dict(entries):
    result = {}
    for key, value in entries:
        if key in result or key in {"__proto__", "constructor", "prototype"}:
            raise ValueError("Ambiguous manifest key")
        result[key] = value
    return result


def _number(value):
    result = float(value)
    if not math.isfinite(result):
        raise ValueError("Non-finite manifest value")
    return result


def _integer(value):
    result = int(value)
    if not -(2**53) < result < 2**53 or value == "-0":
        raise ValueError("Unsafe JavaScript integer")
    return result


def parse_manifest(data):
    value = json.loads(data.decode("utf-8"), object_pairs_hook=_checked_dict,
                       parse_float=_number, parse_int=_integer, parse_constant=_number)
    if not isinstance(value, dict):
        raise ValueError("Expected a manifest object")
    return value


def split_manifest(data, *, enabled=False, keep=(), archive=(), subsets=None):
    """Return (launch bytes, optional (sidecar filename, full original bytes)).

    The optional subsets mapping is {name: (exact keys, retained keys)}.
    Keep and archive enumerate all other top-level keys. Unknown keys abort.
    """
    if enabled is not True:
        return data, None
    if not isinstance(data, bytes) or not 0 < len(data) <= 32 * 1024**2:
        raise ValueError("Expected a bounded UTF-8 manifest")
    obj = parse_manifest(data)
    subsets = {} if subsets is None else subsets
    if not isinstance(subsets, dict):
        raise ValueError("Invalid subset contract")
    keys = [*keep, *archive, *subsets]
    if len(keys) != len(set(keys)) or set(keys) != set(obj) or not keep:
        raise ValueError("Launch manifest keys changed")
    live = {}
    for key, value in obj.items():
        if key in keep:
            live[key] = value
        elif key in subsets:
            exact, selected = subsets[key]
            if not isinstance(value, dict) or set(value) != set(exact) or len(set(exact)) != len(exact):
                raise ValueError("Nested manifest keys changed")
            if not selected or not set(selected) <= set(exact) or len(set(selected)) != len(selected):
                raise ValueError("Invalid retained manifest keys")
            live[key] = {k: v for k, v in value.items() if k in selected}
    encoded = json.dumps(live, separators=(",", ":"), allow_nan=False).encode("ascii")
    if parse_manifest(encoded) != live or len(encoded) >= len(data):
        raise ValueError("No safe reduction")
    name = "launch-authoring-" + hashlib.sha256(data).hexdigest() + ".json"
    return encoded, (name, data)
