"""Opt-in offline segmentation of two immutable assets into shared native ranges.

The author supplies candidate anchors (offset in A, offset in B, byte count).
Only exact ranges qualify. Compact adjacent runs, preserve order and verify
the whole payloads. No runtime allocation or texture format change.
"""
from hashlib import sha256


def digest(data):
    return sha256(data).hexdigest()


def validated_runs(a, b, anchors):
    spans = []
    for x, y, n in sorted(anchors):
        if (any(type(v) is not int for v in (x, y, n)) or min(x, y) < 0 or
                n < 1 or x+n > len(a) or y+n > len(b)):
            raise ValueError("Invalid asset range")
        if memoryview(a)[x:x+n] != memoryview(b)[y:y+n]:
            raise ValueError("Shared bytes disagree")
        if spans:
            p, q, length = spans[-1]
            if x < p+length or y < q+length:
                raise ValueError("Overlapping or reordered ranges")
            if x == p+length and y == q+length:
                spans[-1] = (p, q, length+n)
                continue
        spans.append((x, y, n))
    return spans


def schedule(a, b, spans, limit, counts):
    """Use whole shared runs without increasing either request count.

    The first block of each independent span is as large as possible. Both
    sides split every shared run at identical offsets.
    """
    if type(limit) is not int or limit < 1 or any(type(n) is not int or n < 1 for n in counts) or len(counts) != 2:
        raise ValueError("Invalid transfer budget")
    paths = [[], []]
    for j, size in enumerate((len(a), len(b))):
        pos = 0
        for span in [*spans, (len(a), len(b), 0)]:
            start, n = span[j], span[2]
            for low, high in ((pos, start), (start, start+n)):
                if len(paths[j]) + (high-low+limit-1)//limit > counts[j]:
                    return None
                paths[j].extend((i, min(limit, high-i)) for i in range(low, high, limit))
            pos = start+n
    return paths


def plan(a, b, anchors, *, pins, counts, limit, enabled=False):
    if enabled is not True:
        return None
    if type(a) is not bytes or type(b) is not bytes or not a or not b or pins != (digest(a), digest(b)):
        raise ValueError("Require two verified sources")
    spans = validated_runs(a, b, anchors)
    if not spans:
        return None
    # Enumerate only small sets of audited runs. Avoid exponential work on
    # arbitrary asset catalogues. Large sets require explicit preselection.
    if len(spans) > 12:
        raise ValueError("Preselect at most 12 contiguous runs")
    best = None
    for mask in range(1, 1 << len(spans)):
        subset = [s for i, s in enumerate(spans) if mask & (1 << i)]
        shared = sum(s[2] for s in subset)
        if best and shared < best[0][0]:
            continue
        offsets = schedule(a, b, subset, limit, counts)
        if not offsets:
            continue
        rank = (shared, -sum(map(len, offsets)))
        if best is None or rank > best[0]:
            best = (rank, subset, offsets)
    if not best:
        return None
    result = []
    for data, cuts, pin in zip((a, b), best[2], pins):
        parts = []
        h = sha256()
        offset = 0
        for i, n in cuts:
            if i != offset or n <= 0 or n > limit:
                raise ValueError("Non-contiguous segment")
            block = memoryview(data)[i:i+n]
            h.update(block)
            parts.append(dict(n=n, h=digest(block)))
            offset += n
        if offset != len(data) or h.hexdigest() != pin:
            raise ValueError("Incomplete reconstruction")
        result.append(dict(sha=pin, size=offset, parts=parts))
    return dict(assets=result, runs=best[1], shared=best[0][0], limit=limit)
