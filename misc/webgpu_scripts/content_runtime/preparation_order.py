"""Train a complete render queue permutation for an exact, unchanged group."""
import hashlib
import json
import math
import statistics


def order(size, runs):
    if type(size) is not int or not 1 <= size <= 128 or not runs:
        raise ValueError('Invalid group size or empty training set')
    costs = [[] for _ in range(size)]
    calls = [[] for _ in range(size)]
    for run in runs:
        if run['size'] != size or len(run['rows']) != size:
            raise ValueError('Incomplete group trace')
        seen = set()
        for sample in run['rows']:
            i = sample['index']
            if type(i) is not int or not 0 <= i < size or i in seen:
                raise ValueError('Trace indices are not a permutation')
            seen.add(i)
            for name, target in (('compile', costs), ('first', calls)):
                value = sample[name]
                if name == 'first' and value is None:
                    continue
                if type(value) not in (float, int) or not math.isfinite(value) or not 0 <= value <= 120000:
                    raise ValueError('Invalid time')
                target[i].append(value)
    # Latest safe start relative to crossing. Unseen rows still receive a
    # finite deadline since even off-camera rows must be ready on demand.
    def deadline(i):
        due = min(250, min(calls[i])) if calls[i] else 250
        return (due - statistics.median(costs[i]), -len(calls[i]), i)
    return sorted(range(size), key=deadline)


def bind(raw, traces):
    group = json.loads(raw)
    pin = hashlib.sha256(raw).hexdigest()
    seen = [t for t in traces if t['sha'] == pin and t['name'] == group['group']]
    if not seen:
        return raw
    group['preparationOrder'] = order(len(group['rows']), seen)
    return json.dumps(group, separators=(',', ':'), ensure_ascii=False).encode()


def depth_arrivals(group, misses):
    """Keep only depth lookups with a full match in the same verified approach."""
    import copy
    plan = group['approach']
    rows = []
    for row in plan['rows']:
        d = copy.deepcopy(row['d'])
        if d.get('fragment', {}).get('targets') or row['stages']:
            raise ValueError('Expected unspecialized depth')
        d['layout'] = plan['layouts'][d['layout']]
        for stage in ('vertex', 'fragment'):
            if stage in d:
                d[stage]['module'] = plan['modules'][d[stage]['module']]
        rows.append(json.dumps(d, sort_keys=True, allow_nan=False))
    order = []
    for record in misses:
        if record['name'] != group['group']:
            continue
        lookup = {k: v for k, v in record['raw'].items() if k != 'label'}
        key = json.dumps(lookup, sort_keys=True, allow_nan=False)
        if key in rows and rows.index(key) not in order:
            order.append(rows.index(key))
    return order[:8]
