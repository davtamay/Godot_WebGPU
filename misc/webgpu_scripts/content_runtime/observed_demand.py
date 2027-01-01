"""Only defer observed offscreen rows from one verified pack and delivery profile."""
import json
from hashlib import sha256
from math import isfinite


def schedule(pack, digest, sample):
    if digest != sha256(pack).hexdigest() or sample['pack'] != digest:
        raise ValueError('Wrong pack identity')
    table = json.loads(pack.splitlines()[1])['pipelines']
    canvas = sample['format']
    workers = sample['profile']['godotWorkers']
    if canvas not in ('rgba8unorm', 'bgra8unorm') or type(workers) is not int or workers < 1:
        raise ValueError('Wrong screen profile')
    if sample['lost'] or sample['errors'] or sample['profile']['mode'] != 'screen':
        raise ValueError('Invalid screen trace')
    def index(events):
        result = {}
        for i, count, start, end, when in events:
            if type(i) is not int or not 0 <= i < len(table) or i in result or type(count) is not int or count < 0:
                raise ValueError('Invalid index or count')
            if not all(isfinite(v) and v >= 0 for v in (start, end)) or start > end:
                raise ValueError('Incomplete compilation')
            if (count == 0 and when is not None) or (count and (not isfinite(when) or when < 0)):
                raise ValueError('Inconsistent request')
            result[i] = when
        return result
    opened, used = map(index, (sample['openPipelines'], sample['pipelineTimings']))
    allowed = {'rgb10a2unorm', 'rg11b10ufloat', 'r16float', 'rg16float', 'r32float', 'rg32float'}
    ranked = []
    for i, first in used.items():
        if i not in opened or opened[i] is not None or first is None or first <= sample['first']:
            continue
        row = table[i]
        d = row['desc']
        targets = d.get('fragment', {}).get('targets')
        if row['kind'] != 'render' or row.get('group') or 'vertex' not in d or not isinstance(targets, list):
            continue
        if (targets or d.get('depthStencil')) and all(t['format'] in allowed for t in targets):
            ranked.append((first, i))
    if not ranked or len(ranked) > min(128, len(table) // 3):
        raise ValueError('No bounded policy for this trace')
    return dict(base=digest, canvas=canvas, workers=workers, count=len(table), adopt=True,
                order=[i for _, i in sorted(ranked)])
