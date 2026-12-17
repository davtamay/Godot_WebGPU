"""Audit WebGPU Forward+ velocity, subsurface sampling, and recorded fallbacks offline."""
from hashlib import sha256
import json
from pathlib import Path
import struct
import sys
from zipfile import ZipFile

if not __debug__:
    raise RuntimeError("Use Python with assertions enabled.")
ROOT = Path(__file__).resolve().parent
BROWSER = '159.0.8154.59'
CLEAR = '239a66982e4e008a821b1a23ba2cd6f0d30173a92a9273ff5757bfc2efd0e502'
FALLBACK = '5fe9441a7849191a'
TICKS = [1, 2, 92, 119, *range(120, 128)]


def digest(data):
    return sha256(data).hexdigest()


def half(word):
    return struct.unpack('<e', struct.pack('<H', word))[0]


def key(body, pipeline):
    value = 14695981039346656037
    for i, k in enumerate(('vertex', 'fragment')):
        code = body['modules'][pipeline['desc'][k]['module']['m']]
        for x in i.to_bytes(4, 'little') + code.encode():
            value = ((value ^ x) * 1099511628211) % (1 << 64)
    return f'{value:x}'


def check_frame(frame):
    scene, tick = frame['scene'].split('/')
    targets = 1 if scene.startswith('plain') else 3 if scene == 'specular' else 2
    assert len(frame['draws']) == 1 and frame['attachments'] == targets
    assert len(frame['hdr']) == 64 and frame['center'][0] != frame['center'][1]
    if targets == 1:
        assert 'motion' not in frame
    else:
        assert not frame['draws'][0]['shared']
        v = frame['motion']
        assert len(v['hdr']) == 64 and v['hdr'] != CLEAR
        x, y, z, w = map(half, v['center'][0])
        # A world-unit step divided by the horizontal span of the orthographic camera.
        expected = {120: -1, 122: 1, 124: -1, 126: 1}.get(int(tick), 0) * 0.125 / (4 * 2118 / 853)
        assert abs(x - expected) < 0.000008 and abs(y) < 0.000001 and (z, w) == (0, 1)
    if targets == 3:
        assert frame['specular']['center'][0] != frame['specular']['center'][1]
        assert frame['specular']['hdr'] not in (frame['hdr'], frame['motion']['hdr'])


def scattering(state):
    assert len(state['scatter']) == 4
    for call in state['scatter']:
        assert call['label'] == 'SubsurfaceScatteringShaderRD'
        assert call['size'] == [265, 107, 1]
        for source, texture, sampler, mode in [('source', 'float', 'filtering', 'linear'),
                                               ('depth', 'unfilterable-float', 'non-filtering', 'nearest')]:
            group = call[source]
            assert group['samplers'] == [[mode, mode]]
            assert group['layout'][:2] == [{'slot': 0, 'texture': texture}, {'slot': 1, 'sampler': sampler}]


def verify(z):
    def read(path):
        return json.loads(z.read(path))

    heads = {}
    packs = {}
    for folder in ('motion-fix', 'depth'):
        manifest = read(folder+'/native-build.json')
        heads[folder] = manifest
        patch = 'motion' if folder == 'motion-fix' else 'depth'
        assert digest(z.read(folder+'/'+patch+'.patch')) == manifest['delta']
        assert manifest['on']['index.wasm'] == manifest['off']['index.wasm']
        assert manifest['on']['index.pck'] != manifest['off']['index.pck']
        for target in ('editor', 'web'):
            assert b'scons: done building targets.' in z.read(patch+'-'+target+'.log')
        packs[folder] = {}
        for arm in ('on', 'off'):
            base = folder+'/'+arm
            body = json.loads(z.read(base+'.pack').split(b'\n', 1)[1])
            shaders = [key(body, p) for p in body['pipelines'] if len(p['desc'].get('fragment', {}).get('targets', [])) == 2]
            assert 'a44d318e1e62dc07' in shaders
            keys = z.read(base+'.keys').decode().splitlines()
            assert len(keys)-2 == len(body['pipelines'])
            assert (FALLBACK in shaders) == (folder == 'depth')
            assert any(line.startswith('b24a68036e0090c1 '+FALLBACK+' ') for line in keys) == (folder == 'depth')
            data = z.read(base+'.shipped-pack')
            assert digest(data) == read(folder+'/prepared.json')[arm]['index.pipelines.pack']
            packs[folder][arm] = {'pipelines': len(body['pipelines']), 'bytes': len(data)}
    assert heads['depth']['delta'] == 'f3bc729bd5d8d3141f3178e5cdde1d314131b4d1cf0588e8a4bb2e174775033e'
    assert heads['motion-fix']['beforeTemplate'] == '28e35738cc52ecb009e78660b433190e82aa265f92dfd2d91158d9f313ef30e4'
    assert heads['depth']['template'] == '610d0e096360339cbd2c218e07c8edc8493179ff18e26b3ed8fa69e9e728f29a'
    omitted = read('depth/omit-build.json')
    full = read('depth/prepared.json')
    for arm in ('on', 'off'):
        assert omitted[arm]['index.pck'] != full[arm]['index.pck']
        for file in ('index.js', 'index.wasm', 'index.pipelines.pack'):
            assert omitted[arm][file] == full[arm][file]
    prior = read('motion-fix/basic.json')
    assert prior['pinned'] == heads['motion-fix']
    before = prior['arms']['before']
    assert all('fewer output components' in e for e in before['errors']) and before['errors']
    assert all(f['motion']['hdr'] == CLEAR for f in before['state']['frames'] if 'motion' in f)
    failed = read('motion-fix/specular.json')
    assert failed['pinned'] == heads['motion-fix']
    for row in failed['arms'].values():
        assert 'Depth24PlusStencil8' in row['errors'][0] and 'Float' in row['errors'][0]
    summary = {'packs': packs, 'runs': {}}
    still = ['taa', 'plain', 'again']
    cold = ['plain','taa','plain2','again']
    sss = still + ['specular','restored']
    def images(frames):
        return [(f['hdr'], f.get('motion'), f.get('specular')) for f in frames]

    references = {}
    for folder, run, labels in [
        ('depth','stable',still), ('depth','specular',sss), ('depth','record',cold),
        ('depth','warm',cold), ('depth','omit',cold), ('depth','repeat',cold),
        ('motion-fix','record',cold), ('motion-fix','warm',cold), ('depth','automatic',cold),
    ]:
        path = folder+'/'+run
        data = read(path+'.json')
        assert data['browser'] == BROWSER
        if run == 'automatic':
            assert data['pinned']['on'] == read('prepared-fallback/report.json')['export_sha256']
        elif run in ('warm', 'repeat', 'omit'):
            assert data['pinned'] == read(folder+('/omit-build.json' if run == 'omit' else '/prepared.json'))
        else:
            assert data['pinned'] == heads[folder]
        assert ('nocompileskip' in data['query']) == (run == 'specular' or path == 'depth/record')
        arms = ['on'] if run == 'automatic' else ['off','on'] if run in ('omit','repeat') else ['on','off']
        assert list(data['arms']) == arms
        summary['runs'][path] = {}
        for arm in arms:
            row = data['arms'][arm]
            state = row['state']
            assert not row['errors'] and not state['errors']
            frames = state['frames']
            assert [f['scene'] for f in frames] == [f'{label}/{t}' for label in labels for t in TICKS]
            scheduled = [label for label in labels for _ in range(130)]
            passes = state['passes'][:len(scheduled)]
            assert [p['phase'] for p in passes] == scheduled
            assert all(p['outputs'] == (1 if p['phase'].startswith('plain') else 3 if p['phase']=='specular' else 2) for p in passes)
            assert all(p['n'] in (0,1) for p in passes)
            holes = [i for i, p in enumerate(passes) if not p['n']]
            if path == 'motion-fix/record':
                assert holes == list(range(130,130 + (63 if arm == 'on' else 66)))
                assert [f['scene'] for f in frames if not f['draws']] == ['taa/1', 'taa/2']
            elif run == 'omit' or path == 'motion-fix/warm':
                assert holes == [130]
            else:
                assert not holes
            if run in ('warm','repeat','omit','automatic'):
                assert row['stats']['failed'] == 0 and row['stats']['compiled'] >= 9
            for f in frames:
                if f['draws']:
                    check_frame(f)
                else:
                    assert path == 'motion-fix/record' and f['scene'] in ('taa/1','taa/2')
            if path == 'motion-fix/record':
                for i, f in enumerate(frames):
                    if f['draws']:
                        assert images([f])[0] == references['plain'][i]
            if run == 'specular':
                scattering(state)
                assert images(frames)[:36] == references['taa']
            if run == 'stable':
                assert [f['hdr'] for f in frames] == [f['hdr'] for f in before['state']['frames']]
            if path != 'motion-fix/record':
                assert images(frames) == references.setdefault('specular' if run=='specular' else labels[0], images(frames))
            summary['runs'][path][arm] = {'passes': len(passes), 'missing': len(holes), 'images': len(frames)}
    report = read('prepared-fallback/report.json')
    assert report['status'] == 'passed' and report['source_unchanged']
    assert report['template_sha256'] == heads['depth']['template']
    assert report['profile'] == read('fallbacks.json')
    for mode in ('record', 'prepare', 'verify'):
        scenario, = read('prepared-fallback/'+mode+'.json')
        assert not scenario['errors']
        assert ('nocompileskip' in scenario['query']) == (mode == 'record')
        assert ('recordpipelines' in scenario['query']) == (mode != 'verify')
        if mode == 'record':
            assert FALLBACK in scenario['recording']['keys']
        if mode == 'verify':
            assert scenario['stats']['failed'] == 0 and scenario['stats']['compiled'] >= 12
    summary['automatic'] = {'pack': report['export_sha256']['game.pipelines.pack'], 'prepared': scenario['stats']['compiled']}
    game = read('depth/candidate-back-live.json')
    assert game['complete'] and not game['errors'] and game['visible'] == 'visible'
    assert game['build'] == read('depth/game-build.json')
    assert game['build']['changes'] == heads['depth']['delta']
    assert game['build']['candidate']['index.wasm'] == heads['depth']['on']['index.wasm']
    assert game['audit']['deviceLost'] is None and not game['audit']['errors'] and game['audit']['shared'] == 20
    event = game['events'][-1]
    assert event['event'] == 'mission_complete' and event['saved'] == 6 and event['disabled'] == 64
    assert game['ready']['quality'] == 'high' and 90 <= event['seconds'] < 91
    r = game['reports'][0]
    assert digest(json.dumps(r['metadata']['fidelity'], sort_keys=True).encode()) == 'b19c68277e27f79c1b3d39e9c928d1422185e0a3f7d538080e726099ef16d277'
    peak = max(r['phases'][k]['max_ms'] for k in ('forest','laboratory','extraction'))
    tail = game['tailFrames']
    assert len(tail)>1300 and tail[-1]-tail[0] > 25000
    summary['mission'] = {'saved':event['saved'], 'postWarmupMaxMs':peak, 'warmupMaxMs':r['phases']['warmup']['max_ms'],
                          'tailCallbackMaxMs':round(max(b-a for a,b in zip(tail,tail[1:])),3)}
    for name in ('forward-draw-metadata','forward-motion-output','pipeline-pack','pipeline-preparation','push-constant-overflow',
                 'bundle-buffer-lifetime','uniform-set-lifetime','shader-dictionary','shader-dictionary-lifetime'):
        assert ('Passed '+name+'\n') in z.read('depth-tests.log').decode().replace('\r','')
    assert b'OK' in z.read('depth-profile.log')
    return summary


if __name__ == '__main__':
    path = ROOT/'evidence.zip'
    with ZipFile(path) as z:
        assert z.testzip() is None
        result = verify(z)
    result['archiveSha256'] = digest(path.read_bytes())
    out = ROOT/'results.json'
    if sys.argv[1:] == ['--write']:
        out.write_bytes((json.dumps(result, indent=2)+'\n').encode())
    elif sys.argv[1:]:
        raise SystemExit('Usage: python verify.py [--write]')
    assert result == json.loads(out.read_bytes())
    print('Verified motion, subsurface filtering, fallback controls, prepared export and full High mission.')
