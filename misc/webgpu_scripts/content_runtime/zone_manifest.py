"""Embed a small immutable zone index after verifying its complete block graph.

Use at export time only. Keep live or oversized indexes on their original path.
The game still verifies every downloaded block at runtime.
"""
from hashlib import sha256
import json
import re

if __package__:
    from .split_launch_manifest import parse_manifest
else:
    from split_launch_manifest import parse_manifest


def _digest(value):
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value) is not None


def _size(value):
    return type(value) is int and 0 < value <= 2**53 - 1


def verified_literal(raw, expected, read_block, *, max_bytes=8192):
    """Return a JS-safe JSON object. The caller supplies the pinned release hash.

    read_block receives a verified digest string and returns that block's bytes.
    Every occurrence contributes to its zone hash, including repeated blocks.
    """
    if not isinstance(raw, bytes) or not _size(max_bytes) or not 0 < len(raw) <= max_bytes:
        raise ValueError("Missing or oversized zone index")
    if not _digest(expected) or sha256(raw).hexdigest() != expected:
        raise ValueError("Zone index differs from the pinned release")
    index = parse_manifest(raw)
    zones = index.get("zones")
    if set(index) != {"zones"} or not isinstance(zones, list) or not any(zones):
        raise ValueError("Expected a zone list with at least one external zone")
    for zone in zones:
        if zone is None:
            continue
        if (not isinstance(zone, dict) or set(zone) != {"size", "sha", "parts"}
                or not _size(zone["size"]) or not _digest(zone["sha"])
                or not isinstance(zone["parts"], list) or not zone["parts"]):
            raise ValueError("Invalid zone")
        full = sha256()
        total = 0
        for part in zone["parts"]:
            if (not isinstance(part, dict) or set(part) != {"n", "h"}
                    or not _size(part["n"]) or not _digest(part["h"])):
                raise ValueError("Invalid zone block")
            total += part["n"]
            if total > zone["size"]:
                raise ValueError("Block lengths exceed zone size")
            data = read_block(part["h"])
            if not isinstance(data, bytes) or len(data) != part["n"] or sha256(data).hexdigest() != part["h"]:
                raise ValueError("Unverified zone block")
            full.update(data)
        if total != zone["size"] or full.hexdigest() != zone["sha"]:
            raise ValueError("Block sequence does not match zone")
    # Only schema keys, lowercase hex, positive integers and nulls survived.
    return json.dumps(index, separators=(",", ":"), ensure_ascii=True)
