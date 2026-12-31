"""Run with the reviewed export directory. Optional second argument is Tint."""
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from single_sun import optimize, specialize, REVIEWED, digest


def verify_loop(source, result):
    """Compare both guards and follow symbolic carry assignments through each exit."""
    lines = [r.strip() for r in source.splitlines()]
    a, b = [k for k, r in enumerate(lines) if ' * 464u);' in r]
    def guard(i):
        offset, ix = re.findall(r'v_\d+', lines[i])
        assert lines[i-1] == f'if (({ix} < 1u)) {{'
        end = next(k for k in range(i, len(lines)) if ' = (52u + ' in lines[k])
        rows = lines[i:end]
        d = int(offset[2:])
        norm = {f'v_{d+j}': f'temp{j}' for j in range(8)}
        norm[ix] = 'sun'
        return [re.sub(r'v_\d+', lambda m: norm.get(m[0], m[0]), r) for r in rows], end
    first, _ = guard(a)
    second, end = guard(b)
    bindings = dict(re.findall(r'let (v_\d+) = (v_\d+);', '\n'.join(lines[lines.index('loop {', a+1):b])[-240:]))
    tail = lines.index('break;', b)
    update = lines.index('continuing {', tail)
    merge = lines[update+1:lines.index('}', update)-1]
    exit_lines = lines[lines.index('continue;', end)+2:tail]
    assert len(exit_lines) in (2, 3)
    def copy(row):
        return re.fullmatch(r'(?:let )?(v_\d+) = (v_\d+);', row).groups()
    assignments = [copy(row) for row in exit_lines]
    for dest, value in assignments:
        assert f'{dest} = {bindings[value]};' in result
    for k in reversed([k for k,r in enumerate(second) if r == 'continue;']):
        writes = second[k-len(exit_lines):k]
        state = dict(bindings)
        for row in writes + merge:
            dest, val = copy(row)
            state[dest] = state[val]
        for _, val in assignments:
            assert state[bindings[val]] == bindings[val]
        del second[k-len(exit_lines):k]
    assert first == second
    for row in merge:
        assert row in result
    slot, _, shadow = re.findall(r'v_\d+', next(r for r in lines if re.fullmatch(r'v_\d+\[v_\d+\] = v_\d+;', r)))
    for row in lines[end:lines.index('continue;', end)]:
        assert re.sub(slot+r'\[v_\d+\]', shadow, row) in result
    # Confirm the full live PCF accumulation, material samples, derivatives,
    # discard and coverage are unchanged. The second PCF loop is unreachable.
    match = re.search(r'(\d+)u >> \(\(23u \+ ', source)
    assert ((int(match[1]) >> 23) & 1) == 0
    for token in ('textureSampleBias(', 'textureSampleLevel(', 'dpdx(', 'dpdy(', 'discard;'):
        assert [r for r in lines if token in r] == [r.strip() for r in result.splitlines() if token in r]
    pc = next(i for i,r in enumerate(lines) if 'textureSampleCompare(' in r)
    assert ' < 8u)' in '\n'.join(lines[pc-16:pc])
    assert all(line in result for line in lines[pc-16:pc+6])
    assert result.count('textureSampleCompare(') == 1
    assert result.count('instances.rows[') == source.count('instances.rows[') - 2


def run(export, tint=None):
    assert __debug__
    pack = (Path(export)/'index.pipelines.pack').read_bytes()
    on = dict(enabled=True, immersive=False)
    for policy in ({}, dict(enabled=True), dict(immersive=False), dict(enabled=True, immersive=True)):
        assert optimize(pack, **policy) == pack
    assert optimize(b'broken', **on) == b'broken'
    result = optimize(pack, **on)
    assert result != pack and optimize(result, **on) == result
    assert result.splitlines()[:2] == pack.splitlines()[:2]
    h, b, t = pack.splitlines()
    base, trim = map(json.loads, (b, t))
    new = json.loads(result.splitlines()[2])
    assert new['pipelines'] == trim['pipelines']
    changed = []
    for i, (before, after) in enumerate(zip(trim['modules'], new['modules'], strict=True)):
        if before == after:
            continue
        changed.append(i)
        verify_loop(before, after)
        assert specialize(before + '\n') == before + '\n'
        assert specialize(before.replace(' < 1u)', ' < 2u)')) != after
        if tint:
            with tempfile.TemporaryDirectory() as d:
                for src in (before, after):
                    f = Path(d) / 'in.wgsl'
                    f.write_bytes(src.encode())
                    subprocess.run([tint, '--format', 'spirv', '-o', str(f.with_suffix('.spv')), str(f)], check=True)
    assert {digest(trim['modules'][n].encode()) for n in changed} == REVIEWED
    refs = [(i,r) for i,r in enumerate(trim['pipelines']) if (r or {}).get('fragment',{}).get('m') in changed]
    def altered():
        return b'\n'.join((h, json.dumps(base).encode(), json.dumps(trim).encode()))
    for i, r in refs:
        base['pipelines'][i]['desc']['fragment']['constants']['1'] = 0
    assert optimize(altered(), **on) == altered()
    base = json.loads(b)
    for i, r in refs:
        r['vertex'] = r['fragment']
    assert optimize(altered(), **on) == altered()
    print('PASS', len(changed), 'reviewed variants,', len(refs), 'pipelines,', len(pack) - len(result), 'raw bytes saved')
    if tint:
        print('Tint compiled both stages in all pairs')


if __name__ == '__main__':
    run(*sys.argv[1:])
