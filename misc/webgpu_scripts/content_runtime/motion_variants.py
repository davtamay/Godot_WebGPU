"""Derive bounded, exact offscreen variants from a matching motion recording."""
import copy
import hashlib
import json


def motion_variants(base_bytes, recording_bytes, start=0):
    header, data, *_ = base_bytes.split(b'\n')
    other, recording, *_ = recording_bytes.split(b'\n')
    if json.loads(header) != json.loads(other):
        raise ValueError("Mismatched recording profile")
    pack, trace = map(json.loads, (data, recording))

    def key(src, item):
        desc = copy.deepcopy(item['desc'])
        if item['kind'] != 'render' or not desc.get('fragment', {}).get('targets'):
            return None
        if any(t['format'] not in ('rgb10a2unorm', 'rg11b10ufloat', 'r16float', 'rg16float', 'r32float', 'rg32float')
               for t in desc['fragment']['targets']):
            return None
        flags = desc['vertex'].get('constants')
        if not flags or flags != desc['fragment'].get('constants'):
            return None
        if not all(k.isdecimal() and type(v) is int and 0 <= v <= 0xffffffff for k, v in flags.items()):
            return None
        desc['layout'] = [src['bgls'][g['g']] for g in src['pls'][desc['layout']['p']]]
        for stage in ('vertex', 'fragment'):
            desc[stage]['module'] = src['modules'][desc[stage]['module']['m']]
            desc[stage]['constants'] = sorted(flags)
        return hashlib.sha256(json.dumps(desc, sort_keys=True).encode()).digest()

    index = {}
    for i, item in enumerate(pack['pipelines']):
        k = key(pack, item)
        if k is not None:
            index.setdefault(k, {})[tuple(sorted(item['desc']['vertex']['constants'].items()))] = i
    rows = []
    for item in trace['pipelines'][start:]:
        choices = index.get(key(trace, item))
        if not choices:
            continue
        constants = item['desc']['vertex']['constants']
        row = [min(choices.values()), constants]
        if tuple(sorted(constants.items())) not in choices and row not in rows:
            rows.append(row)
    if len(rows) > 24:
        raise ValueError("Choose a smaller motion recording")
    return dict(base=hashlib.sha256(base_bytes).hexdigest(), rows=rows)
