"""Reproduce the S25 decision offline with Python 3. No browser, game or build required."""
import json
from pathlib import Path
from statistics import mean, median
from zipfile import ZipFile

root = Path(__file__).resolve().parent
phases = ('forest', 'laboratory', 'extraction')


def compare(s, build):
    assert s['engine'] == build['engine'] and len(s['runs']) == 8
    times = s['receiptSecondsFromFirst']
    assert len(times) == 8 and times == sorted(times)
    print('First fixture to first route receipt gap (seconds)', times[1] - times[0])
    print('From first to final route receipt (seconds)', times[-1] - times[1])
    for i, r in enumerate(s['runs']):
        arm = ('stock', 'candidate', 'candidate', 'stock')[i // 2]
        kind = ('fixture', 'game')[i % 2]
        assert (r['index'], r['arm'], r['kind']) == (i, arm, kind)
        assert r['content'] == build[kind]['contentHash']
        for k in ('wasm', 'pck'):
            assert r[k] == build[kind][arm]['index.' + k]
        if kind == 'fixture':
            assert r['canvas'][:2] == [2118, 853] and r['fixture']['fps'] > 0
            continue
        assert r['canvas'] == [1614, 650, 2.625]
        assert r['settings'] == s['runs'][1]['settings']
        quality, msaa, pop, _ = r['settings']
        assert (quality['tier'], quality['state']['scale'], msaa, pop['name']) == ('high', 1, 4, 'Showcase')
        end = r['outcome']
        assert 64 <= end['route_seconds'] < 65 and end['saved'] == 6 and end['stage'] == 2
        assert end['position'][2] < -85 and end['content_wait_seconds'] == 0
    games = s['runs'][1::2]
    print('Fixture GPU ms in receipt order, separated first observation',
          [r['fixture']['gpuMs'] for r in s['runs'][::2]])
    for p in ('route', *phases):
        values = []
        for game in games:
            rows = [game['phases'][q] for q in (phases if p == 'route' else [p])]
            assert all(r['frames'] > 0 and r['mean_ms'] > 0 for r in rows)
            values.append(sum(r['mean_ms'] * r['frames'] for r in rows) / sum(r['frames'] for r in rows))
        a, b, c, d = values
        print(p, 'ms by visit', [round(t, 3) for t in values],
              'means %.3f %.3f, paired changes %+.3f %+.3f' % (mean([a, d]), mean([b, c]), b-a, c-d))
    print('Lab p95 ms by visit', [g['phases']['laboratory']['p95_ms'] for g in games])


def examine(profile, desktop):
    assert not desktop['errors'] and desktop['outcome']['saved'] == 6
    assert profile['geometry'] == [1614, 650, 2.625]
    for k in ('wasm', 'pck'):
        assert desktop['expected'][k] == profile['build'][k + '_sha256']
    for k in ('engine', 'profile', 'fidelity', 'msaa', 'renderer'):
        assert desktop['ready'][k] == profile['ready'][k]
    lab, exit_at = [next(p['at'] for p in profile['phases'] if p['phase'] == phase)
                    for phase in ('laboratory', 'extraction')]
    rows = []
    for f in profile['sampled']:
        if f['at'] <= lab + 100 or abs(f['at'] - exit_at) <= 100 or f['skipped']:
            continue
        def passes(prefix):
            return [p for p in f['passes'] if any(profile['dictionary'][i].startswith(prefix) for i in p['l'])]
        def total(selected):
            return sum(p['ms'] for p in selected)
        copy, effects = passes('CopyShader'), passes(('Ssao', 'Ssil', 'VolumetricFog'))
        tone, blit, scene = passes('Tonemap'), passes('Blit'), passes('SkyShader')
        assert len(copy) == len(tone) == len(blit) == len(scene) == 1
        assert copy[0]['dispatches'] == 10 and tone[0]['size'] == blit[0]['size'] == [1614, 650]
        rows.append(dict(frame=f['frame'], t=(f['at']-lab)/1000, lab=f['at'] < exit_at,
                         copy=total(copy), tone=total(tone), blit=total(blit),
                         post=total(copy + tone + blit), effects=total(effects),
                         calls=[p['dispatches'] for p in effects], opaque=total(scene),
                         draws=scene[0]['draws'], bundles=scene[0]['bundles'], span=f['span']))
    # Select on postprocessing only. Compare separate passes around that same boundary.
    n = sum(r['lab'] for r in rows)
    assert n == 18 and len(rows) == 29
    i = max(range(1, n), key=lambda k: rows[k]['post'] - rows[k-1]['post'])
    before, after = rows[i-1], rows[i]
    assert before['bundles'] == after['bundles'] == 0
    assert before['calls'] == after['calls'] == [28, 11]
    assert i >= 4 and i + 4 <= n
    print('Adjacent samples around largest increase in copy + tonemap + blit', before, after)
    for k in ('span', 'post', 'effects', 'opaque', 'copy', 'tone', 'blit'):
        print(k, 'four-sample medians %.3f -> %.3f ms' %
              (median(r[k] for r in rows[i-4:i]), median(r[k] for r in rows[i:i+4])))
    print('Postprocessing ranges before, after, extraction', [
        (len(seq), min(r['post'] for r in seq), max(r['post'] for r in seq))
        for seq in [rows[:i], rows[i:n], rows[n:]]])
    # Workstation records are grouped at canvas acquisition. Each row ends in a repetition count.
    groups = desktop['groups']
    lab_rows = [r for r in desktop['rows'] if r[0] == 'laboratory' and 26 <= r[1] <= 34]
    assert len(lab_rows) >= 4 and len({tuple(r[2:6]) for r in lab_rows}) == 1
    for phase, sec, w, h, ci, li, count in desktop['rows']:
        assert (w, h) == (1614, 650) and count > 0
        assert len(groups[ci]) == 10 and len(groups[li]) == 39
        assert all(isinstance(dims, list) for _, _, dims in groups[ci] + groups[li])
    print('Workstation acquisitions with matching dispatch signatures near crossing', sum(r[-1] for r in lab_rows))


def bindings(ops, desktop):
    # The two interleaved destination textures form independent mip chains.
    assert len(ops) == 10
    assert [op['args'] for op in ops] == [entry[2] for entry in desktop['groups'][desktop['rows'][0][4]]]
    source = ops[0]['source'][0]
    assert (source['format'], source['width'], source['height']) == ('rgba16float', 1614, 650)
    assert len({source['tex'], ops[0]['target'][0]['tex'], ops[2]['target'][0]['tex']}) == 3
    for indices, offset in [([0, 1, 3, 5, 7, 9], 0), ([2, 4, 6, 8], 1)]:
        prior = source
        for level, i in enumerate(indices):
            op = ops[i]
            assert op['source'] == [prior] and len(op['target']) == 1
            prior = op['target'][0]
            assert (prior['tex'], prior['format'], prior['level']) == (
                ops[indices[0]]['target'][0]['tex'], 'rgba16float', level)
            assert [prior[k] for k in ('width', 'height')] == [
                source[k] >> (level + offset) for k in ('width', 'height')]
    print('Logical bytes read by first 2x2 history downsample',
          ops[1]['target'][0]['width'] * ops[1]['target'][0]['height'] * 4 * 8)


if __name__ == '__main__':
    if not __debug__:
        raise SystemExit('Please run without -O to enable verification.')
    with ZipFile(root / 'workstation.zip') as z:
        build = json.loads(z.read('public/build.json'))
    with ZipFile(root / 's25.zip') as z:
        assert z.testzip() is None
        compare(json.loads(z.read('comparison.json')), build)
        desktop = json.loads(z.read('desktop-commands.json'))
        examine(json.loads(z.read('stock-profile.json')), desktop)
        bindings(json.loads(z.read('copy-bindings.json'))['ops'], desktop)
        coverage = json.loads(z.read('point-counts.json'))
        for phase in phases[:2]:
            subset = [r for r in coverage if r['phase'] == phase]
            print(phase, len(subset), 'desktop frames, mean point visits %.3f, max %d' %
                  (sum(r['visits'] for r in subset) / sum(r['samples'] for r in subset),
                   max(r['maxPoint'] for r in subset)))
