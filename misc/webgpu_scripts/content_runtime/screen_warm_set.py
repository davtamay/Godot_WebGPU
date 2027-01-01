"""Profile-guided screen precompilation. The renderer retains the original demand path."""
import hashlib
import json
import math
from statistics import median


def plan(raw, traces, *, screen=False, optional=(), min_ms=500):
    """Select only author-approved speculative entries absent from every exact trace.

    A stale or incomplete trace cannot change the group. Never prune the renderer's
    shader data, a depth pass, an alpha-tested shadow or the immersive pack.
    """
    if screen is not True or len(traces) < 2 or not optional:
        return raw, []
    group = json.loads(raw)
    pin = hashlib.sha256(raw).hexdigest()
    size = len(group['rows'])
    rank = group.get('preparationOrder', list(range(size)))
    if not 1 <= size <= 128 or any(type(i) is not int for i in rank) or sorted(rank) != list(range(size)):
        return raw, []
    if any(type(i) is not int or not 0 <= i < size for i in optional):
        return raw, []
    costs = [[] for _ in range(size)]
    used = set()
    for trace in traces:
        if (trace['sha'] != pin or trace['name'] != group['group'] or trace['size'] != size or
                len(trace['rows']) != size):
            return raw, []
        observed = set()
        for sample in trace['rows']:
            i, ms, due = sample['index'], sample['compile'], sample['first']
            if (type(i) is not int or not 0 <= i < size or i in observed or
                    type(ms) not in (float, int) or not math.isfinite(ms) or not 0 <= ms <= 120000):
                return raw, []
            observed.add(i)
            costs[i].append(ms)
            if due is not None:
                if type(due) not in (float, int) or not math.isfinite(due) or due < 0:
                    return raw, []
                used.add(i)
        if not any(row['first'] is not None for row in trace['rows']):
            return raw, []
    omit = []
    for i in sorted(set(optional) - used):
        row = group['rows'][i]
        d = row['d']
        fragment = d.get('fragment', {})
        targets = fragment.get('targets') or []
        # Only untrimmed single-sample offscreen color variants. Depth and swapchain
        # dependencies and all specialized stages remain in the warm group.
        if (row['stages'] or d.get('multisample', {}).get('count') != 1 or
                len(targets) != 1 or not targets[0] or targets[0]['format'] != 'rgb10a2unorm' or
                median(costs[i]) < min_ms):
            continue
        omit.append(i)
    if not omit or len(omit) > min(8, size // 5):
        return raw, []
    keep = [i for i in range(size) if i not in omit]
    remap = {i: j for j, i in enumerate(keep)}
    group['rows'] = [group['rows'][i] for i in keep]
    group['preparationOrder'] = [remap[i] for i in rank if i in remap]
    # No change to the lookup descriptors, their layouts or the source arrays.
    return json.dumps(group, ensure_ascii=False, separators=(',', ':')).encode(), omit
