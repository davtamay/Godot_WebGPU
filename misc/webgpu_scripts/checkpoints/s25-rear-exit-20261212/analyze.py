"""Attribute marked rear-exit game intervals to observed browser and Wasm boundaries."""
import argparse
from bisect import bisect_right
import json
from math import dist
from pathlib import Path
from statistics import median


def clipped(spans, start, end):
    return [(max(start, a), min(end, b)) for a, b in spans if a < end and b > start]


def duration(spans):
    """Union length, including overlapping or nested records only once."""
    total = 0
    last = float('-inf')
    for a, b in sorted(spans):
        total += max(0, b - max(a, last))
        last = max(last, b)
    return total


def intersection(left, right):
    return [piece for a, b in left for piece in clipped(right, a, b)]


def runs(data):
    assert data['version'] == 1
    result = {}
    for role in ('control', 'trace'):
        run = data[role]
        assert run['role'] == role and run['id'] == data['id']
        game = run['game']
        assert game['engine'] == '58abe1ba3dde203c63107b024b653b51865aa628' and game['renderer'] == 'webgpu'
        assert game['profile'] == 'Stress 4x' and game['tier'] == 'high' and game['fidelity']['msaa'] == 4
        assert game['fidelity']['ssil'] and game['fidelity']['spot_shadows']
        assert game['fidelity'] == data['control']['game']['fidelity']
        rows = [dict(zip(game['columns'], r, strict=True)) for r in game['rows']]
        before, after = run['anchor_ms']
        assert before <= after and all(game['marked_us'] - 8000000 <= r['us'] <= game['marked_us'] for r in rows)
        assert all(a['us'] < b['us'] for a, b in zip(rows, rows[1:]))
        mid = (before + after) / 2
        for r in rows:
            r['at'] = mid + (r['us'] - game['marked_us']) / 1000
        intervals = [(a,b) for a,b in zip(rows,rows[1:])]
        windows = {'history':intervals, 'last_two_seconds':[(a,b) for a,b in intervals if a['at'] >= mid-2000],
                   'rear_at_speed':[(a,b) for a,b in intervals if -96 <= b['pz'] <= -83 and
                                    -96 <= a['pz'] <= -83 and min(a['horizontal_speed'], b['horizontal_speed']) >= 6.8]}
        assert all(windows.values()), 'Missing a matched rear-exit sprint'
        def cadence(pairs):
            ms = [b['at'] - a['at'] for a,b in pairs]
            return {'intervals':len(ms), 'sample_ms':sum(ms), 'fps':1000*len(ms)/sum(ms), 'median_ms':median(ms),
                    'max_ms':max(ms), 'over_50_ms':sum(t > 50 for t in ms), 'content_blocked_intervals':sum(a['content_blocked'] or b['content_blocked'] for a,b in pairs)}
        quality = []
        if game['browser']['visibility'] != 'visible' or any(t >= mid-8000 and t <= after for t,_ in game['browser']['visibility_events']):
            quality.append('browser visibility changed')
        if run['backing_px'] != [822,1502]:
            quality.append('viewport differs from the original phone capture')
        result[role] = {'end_xz':[rows[-1]['px'],rows[-1]['pz']], 'backing_px':run['backing_px'],
                        'anchor_width_ms':after-before, 'cadence':{k:cadence(v) for k,v in windows.items()},
                        'optional_player_marks_before_cutoff_ms':[mid-t for t in run['user_marks_ms']], 'conditions':quality}
        if role == 'control':
            assert 'engine_calls_ms' not in run and 'raf' not in run
            continue
        assert not any(run['loss']) and run['track_queue'] is False
        boundary = [tuple(call) for call in run['engine_calls_ms']]
        raf = [(r['start'], r['end']) for r in run['raf']]
        assert all(a <= b for a,b in boundary+raf) and all(a[1] <= b[0] for a,b in zip(boundary,boundary[1:]))
        assert all(any(x <= a and b <= y for x,y in raf) for a,b in boundary), 'Native callback outside recorded browser callback'
        api = {k:[(p['start'],p['end']) for r in run['raf'] for p in r[k]] +
                 [(p['start'],p['end']) for p in run['other_api'] if p['kind'] == k] for k in ['acquire','submit']}
        # The engine timer reading occurs inside a synchronous JS -> Godot call.
        # Check the inferred offset against every independently recorded Wasm boundary.
        begins = [a for a,_ in boundary]
        radius = (after-before)/2 + .01
        def host(t):
            idx = bisect_right(begins, t) - 1
            if idx >= 0 and boundary[idx][0] <= t <= boundary[idx][1]:
                return idx
            return None
        hosts = [host(r['at']) for r in rows]
        robust = [idx is not None and boundary[idx][0] <= r['at']-radius and r['at']+radius <= boundary[idx][1] for idx,r in zip(hosts,rows)]
        covered = {r['us']:ok for r,ok in zip(rows,robust)}
        if not all(robust): quality.append(f'{len(robust)-sum(robust)} game samples lack an unambiguous clock match')
        def explain(a,b):
            left,right = a['at'],b['at']
            game_calls = clipped(boundary,left,right)
            callbacks = clipped(raf,left,right)
            gpu_api = {k:duration(intersection(game_calls,spans)) for k,spans in api.items()}
            in_engine = duration(game_calls)
            in_browser = duration(callbacks)
            pieces = {'outside_observed_raf': right-left-in_browser, 'raf_outside_godot':in_browser-in_engine,
                      'godot_other':in_engine-sum(gpu_api.values()), 'canvas_acquire_in_godot':gpu_api['acquire'],
                      'queue_submit_in_godot':gpu_api['submit']}
            assert min(pieces.values()) >= -.001 and abs(sum(pieces.values()) - (right-left)) < .001
            return {'ms':right-left, 'ends_before_mark_ms':mid-right, 'end_xz':[b['px'],b['pz']],
                    'clock_match':covered[a['us']] and covered[b['us']], 'ms_by_boundary':pieces,
                    'engine_callbacks_touched':len(game_calls),
                    'long_task_overlap_ms':duration(clipped([(t['start'],t['start']+t['duration']) for t in run['long_tasks']],left,right))}
        groups = {}
        for label, pairs in windows.items():
            details = sorted((explain(a,b) for a,b in pairs),key=lambda d:-d['ms'])
            groups[label] = {'over_50_ms':[d for d in details if d['ms']>50], 'largest':details[0]}
        result[role]['attribution'] = groups
        marks = []
        for t in run['user_marks_ms']:
            pairs = [(a,b) for a,b in intervals if t-2000 <= a['at'] and b['at'] <= t]
            marks.append({'before_automatic_mark_ms':mid-t, 'full_two_seconds_available':rows[0]['at'] <= t-2000,
                          'largest_preceding_interval':explain(*max(pairs,key=lambda ab:ab[1]['at']-ab[0]['at'])) if pairs else None})
        result[role]['optional_player_mark_attribution'] = marks
        result[role]['unambiguous_game_clock_matches'] = [sum(robust),len(robust)]
    result['endpoint_separation_m'] = dist(result['control']['end_xz'],result['trace']['end_xz'])
    result['paired_conditions'] = {'same_viewport':result['control']['backing_px']==result['trace']['backing_px'],
                                   'both_end_within_3m_of_original':all(dist(result[k]['end_xz'], [5.614,-94.902]) <= 3 for k in ['control','trace'])}
    result['limits'] = ('The control runs first. Browser and API durations are main-thread wall times. '
                        'Time outside observed animation callbacks includes unobserved browser work and scheduling. '
                        'The native boundary includes Godot frame-pacing early returns. The probe does not measure GPU execution, physical presentation or individual shaders.')
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('capture', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    report = runs(json.loads(args.capture.read_bytes()))
    args.output.write_text(json.dumps(report, indent=2)+'\n', encoding='utf8')
