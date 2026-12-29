"""Four-capture image gate for one fixed animation tick and one or two views."""
import argparse
import hashlib
import json
import math
from io import BytesIO
from pathlib import Path
import struct
import sys

import numpy as np
from PIL import Image

MATCH = ('scene', 'assets', 'tick', 'camera', 'lighting', 'effects', 'aa', 'quality',
         'resolution', 'exposure', 'color_space', 'pass', 'feature',
         'texture_fingerprint', 'hdr', 'fog', 'lod', 'render_scale')
RUNTIME = ('backend', 'browser', 'device', 'build')
SIDES = ('reference', 'candidate')
STATES = ('off', 'on')


def require(condition, detail):
    if not condition:
        raise ValueError(detail)


def exact_json(obj):
    return json.dumps(obj, sort_keys=True, allow_nan=False, separators=(',', ':'))


def valid_text(value):
    return type(value) is str and value.strip().lower() not in ('', 'unknown', 'none', 'unset', 'null')


def positive(value):
    return type(value) is int and 0 < value <= 16384


def load(row, folder, dims):
    require(valid_text(row.get('file')), 'missing PNG')
    path = (folder / row['file']).resolve()
    require(path.is_relative_to(folder), 'capture outside manifest directory')
    data = path.read_bytes()
    require(hashlib.sha256(data).hexdigest() == row.get('sha256'), 'PNG hash mismatch')
    require(data[:8] == b'\x89PNG\r\n\x1a\n' and data[12:16] == b'IHDR', 'PNG required')
    require(struct.unpack('>II', data[16:24]) == tuple(dims) and data[24:26] in (b'\x08\x02', b'\x08\x06'),
            'expected declared size and 8-bit RGB or RGBA')
    with Image.open(BytesIO(data)) as im:
        require(im.mode in ('RGB', 'RGBA') and not im.is_animated and 'transparency' not in im.info, 'unsupported PNG')
        require('icc_profile' not in im.info and 'chromaticity' not in im.info and
                ('gamma' not in im.info or abs(im.info['gamma'] - 0.45455) < 0.0001), 'normalize to sRGB first')
        pixels = np.asarray(im.convert('RGBA'))
        require(np.all(pixels[:, :, 3] == 255), 'capture final opaque output')
        require(any(a != b for a, b in im.getextrema()[:3]), 'uniform image requires review')
        return pixels[:, :, :3].copy()


def signed_delta(x, y):
    return x.astype(np.int16) - y.astype(np.int16)


def measure(images, crop, rules):
    x, y, w, h = crop
    r0, r1, c0, c1 = [im[y:y + h, x:x + w] for im in images]
    r, c = signed_delta(r1, r0), signed_delta(c1, c0)
    discrepancy = np.abs(r - c)
    endpoint = np.maximum(np.abs(signed_delta(r0, c0)), np.abs(signed_delta(r1, c1)))
    changed = (r != 0).any(axis=2)
    changed_c = (c != 0).any(axis=2)
    stats = dict(jointly_changed=int(((r != 0) & (c != 0)).any(axis=2).sum()),
                 reference_changed=int(changed.sum()), candidate_changed=int(changed_c.sum()),
                 endpoint_peak=int(endpoint.max()), delta_peak=int(discrepancy.max()),
                 delta_mean=float(discrepancy.mean()))
    # Take signs before multiplication to avoid signed 16-bit overflow.
    stats['wrong_sign'] = int(((np.sign(r) * np.sign(c)) < 0).any(axis=2).sum())
    stats['pass'] = (stats['endpoint_peak'] <= rules['endpoint_peak'] and
                     stats['delta_peak'] <= rules['delta_peak'] and
                     stats['delta_mean'] <= rules['delta_mean'] and stats['wrong_sign'] == 0)
    return stats


def compare(spec, folder):
    folder = Path(folder).resolve()
    exact_json(spec)
    require(spec['views'] in (['mono'], ['left', 'right']), 'declare mono or ordered left and right')
    require(spec['mode'] in ('effect', 'invariant'), 'unknown mode')
    rows, rules = spec['captures'], spec['limits']
    require(type(rows) is list and len(rows) == len(spec['views']) * 4, 'incomplete or duplicate set')
    for k, cap in [('endpoint_peak', 255), ('delta_peak', 510), ('delta_mean', 510)]:
        require(type(rules[k]) in (int, float) and math.isfinite(rules[k]) and 0 <= rules[k] <= cap, 'invalid ' + k)
    require(type(rules['min_changed']) is int and rules['min_changed'] >= 0, 'invalid effect floor')
    require((rules['min_changed'] > 0) == (spec['mode'] == 'effect'), 'wrong effect floor')
    indexed, provenance, settings = {}, {}, None
    sources = set()
    for row in rows:
        key = row['view'], row['side'], row['state']
        require(key[0] in spec['views'] and key[1] in SIDES and key[2] in STATES and key not in indexed, 'bad capture identity')
        require(valid_text(row['pose']), 'missing projection or pose ID')
        require(type(row['tick']) is int and row['tick'] >= 0, 'tick')
        require(type(row['resolution']) is list and len(row['resolution']) == 2 and all(positive(k) for k in row['resolution'])
                and math.prod(row['resolution']) <= 16777216, 'dimensions')
        require(row['color_space'] == 'sRGB8' and all(valid_text(row[k]) for k in MATCH + RUNTIME if k not in ('resolution', 'tick')), 'settings')
        this = exact_json({k: row[k] for k in MATCH})
        if settings is None:
            settings = this
        require(settings == this, 'unmatched scene, tick or quality')
        runtime = {k: row[k] for k in RUNTIME}
        require(provenance.setdefault(key[1], runtime) == runtime, 'mixed runtimes within one arm')
        path = (folder / row['file']).resolve()
        require(path not in sources, 'reused file requires review')
        sources.add(path)
        indexed[key] = row
    require(provenance['reference']['device'] == provenance['candidate']['device'], 'unmatched device')
    if provenance['reference']['backend'] == provenance['candidate']['backend']:
        require(provenance['reference']['browser'] == provenance['candidate']['browser'], 'unmatched browser')
    require(set(spec['regions']) == set(spec['views']), 'regions missing or extra view')
    result = {'pass': True, 'settings': json.loads(settings), 'runtimes': provenance, 'limits': rules, 'views': {}}
    seen, poses = {}, set()
    for view in spec['views']:
        group = [indexed[view, s, m] for s in SIDES for m in STATES]
        pose = group[0]['pose']
        require(pose not in poses and all(row['pose'] == pose for row in group), 'unmatched or reused pose')
        poses.add(pose)
        dims = group[0]['resolution']
        images = [load(row, folder, dims) for row in group]
        for im in images:
            h = hashlib.sha256(im).digest()
            require(seen.setdefault(h, view) == view, 'identical left and right image requires review')
        metrics = {'full': measure(images, [0, 0, *dims], rules)}
        protected = False
        target = False
        for region in spec['regions'][view]:
            name, box, kind = region['name'], region['xywh'], region['kind']
            require(valid_text(name) and name not in metrics and kind in ('protected', 'target'), 'region identity')
            require(len(box) == 4 and all(type(v) is int for v in box), 'integer rectangle required')
            x, y, w, h = box
            require(x >= 0 and y >= 0 and w > 0 and h > 0 and x + w <= dims[0] and y + h <= dims[1], 'region bounds')
            stats = measure(images, box, rules)
            if kind == 'protected':
                protected = True
                stats['pass'] &= stats['reference_changed'] == stats['candidate_changed'] == 0
            else:
                target = True
                stats['pass'] &= stats['jointly_changed'] >= rules['min_changed']
            metrics[name] = stats
        require(protected and (target or spec['mode'] == 'invariant'), 'required regions missing')
        if spec['mode'] == 'invariant':
            metrics['full']['pass'] &= metrics['full']['reference_changed'] == metrics['full']['candidate_changed'] == 0
        hashes = {row['side'] + '_' + row['state']: row['sha256'] for row in group}
        result['views'][view] = {'pose': pose, 'metrics': metrics, 'sha256': hashes}
        result['pass'] &= all(entry['pass'] for entry in metrics.values())
        del images, im
    return result


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('manifest', type=Path)
    path = ap.parse_args().manifest
    try:
        outcome = compare(json.loads(path.read_text(encoding='utf8')), path.parent)
    except (TypeError, KeyError, AttributeError, ValueError, IndexError, OSError, OverflowError, struct.error, Image.DecompressionBombError) as exc:
        print(f'Invalid capture set ({exc})', file=sys.stderr)
        return 2
    print(json.dumps(outcome, indent=2, allow_nan=False))
    return 0 if outcome['pass'] else 1


if __name__ == '__main__':
    sys.exit(main())
