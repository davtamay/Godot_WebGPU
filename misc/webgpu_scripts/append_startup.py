"""Append explicitly recorded initial render pipelines to a matching Godot launch pack."""
import copy
import json
from pathlib import Path
import runpy

tools = runpy.run_path(str(Path(__file__).with_name('prepare-webgpu-groups.py')))
encode = tools['encode']
ref = tools['ref']
add = tools['add']


def augment(pack, recording, limit=16):
    """Include previously absent shader sources only. Preserve base indices and specialization."""
    header, data = tools['read_pack'](pack)
    captured, seen = tools['read_pack'](recording)
    if header != captured:
        raise ValueError("Engine, features or canvas changed")
    lines = pack.read_bytes().splitlines()
    trim = json.loads(lines[2]) if len(lines) == 3 else None
    if trim and len(trim['pipelines']) != len(data['pipelines']):
        raise ValueError("Mismatched specialization table")
    original = set(data['modules'])
    extra = []
    for row in seen['pipelines']:
        if row.get('group') or row['kind'] != 'render':
            continue
        saved = copy.deepcopy(row)
        desc = saved['desc']
        stages = [desc[k] for k in ('vertex', 'fragment') if k in desc]
        if not isinstance(desc.get('layout'), dict) or not stages:
            continue
        codes = [ref(seen['modules'], s['module']['m']) for s in stages]
        if all(code in original for code in codes):
            continue
        layout = ref(seen['pls'], desc['layout']['p'])
        entries = [{'g': add(data['bgls'], ref(seen['bgls'], item['g']))} for item in layout]
        desc['layout'] = {'p': add(data['pls'], entries)}
        for stage, code in zip(stages, codes):
            stage['module'] = {'m': add(data['modules'], code)}
        if saved in data['pipelines']:
            continue
        extra.append(len(data['pipelines']))
        if len(extra) > limit:
            raise ValueError("Too many new launch pipelines")
        data['pipelines'].append(saved)
        if trim:
            trim['pipelines'].append(None)
    return b'\n'.join([lines[0], encode(data)] + ([lines[2] if not extra else encode(trim)] if trim else [])), extra
