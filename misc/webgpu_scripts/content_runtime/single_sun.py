"""Optional offline specialization of already-trimmed Tint fragment stages.
Unknown shaders, immersive exports and non-opted-in callers pass through.
"""
import hashlib
import json
import re


def digest(b):
    return hashlib.sha256(b).hexdigest()


# Exact reviewed WGSL, independent of material values, file paths and draw IDs.
REVIEWED = {
    '4aba791caa35c62e14cac9b683afdd73e9a3c832d871f1ca42de1503be592d7f',
    '3fa5529dc55736b55585c30be7556a24a3204649c4a91bed904c43ea9a6cf3e9',
    '420260201e59d2fe17d0b3e4599443e1c38c8ac6f45a2dc50111ef00ab555838',
    'a25f1160c4a831dbd1ba086ed10160dc1e5016a68203fdc8e7674cd02e7108f0',
    '735e3ff81985958bbb0c22e765844cba5629dcfc7c75f52e25e3e59c94c224ba',
    '931f2740aebdea2eea54ee0171b68b29afcaa04ae2cbfa0f291d8ebfcc8d5c6a',
    '2bed5fd03721175f29bd20cc4f7447d2559761313212f845d412d044fa37088d',
    '112b99e575ec26414b5a2dbec15962be945aef0007d339e588706188a23451c3',
    '69c047bd75170280ff97508a6a06628a49d36eff37a53e066a3f1be07559cfeb',
}


def _require(condition):
    if not condition:
        raise ValueError('Unexpected Tint one-light loop form')


def _fuse(src):
    # The first loop writes shadow[0]. The immediately following loop reads
    # only that slot. Both check exactly the same instance mask and bake mode.
    lines = src.splitlines()
    def find(start, pattern):
        return next(k for k in range(start, len(lines)) if re.fullmatch(pattern, lines[k]))
    s, l = [i for i, r in enumerate(lines) if r.endswith(' * 464u);')]
    first = s - 6
    opaque = lines[first] == "  {"
    if opaque:
        lines = ["    " + r for r in lines]
    _require(lines[first] == '      {')
    shadow_end = find(s, r'            v_\d+\[v_\d+\] = v_\d+;')
    slot, ix, shadow = re.findall(r'v_\d+', lines[shadow_end])
    _require(lines[s - 1].strip() == f'if (({ix} < 1u)) {{')
    between = find(shadow_end, '      }') + 1
    carry = find(between, '      [{]') + 1
    second = find(carry, '        loop [{]')
    counter = lines[second - 1].strip().split()[0]
    jx = re.findall(r'v_\d+', lines[l - 1])[0]
    _require(lines[l - 1].strip() == f'if (({jx} < 1u)) {{')
    _require(counter + ' = 0u;' == lines[second - 1].strip())
    _require(lines[s - 4].strip().endswith(' = 0u;'))
    _require(src.count(slot + '[') == 2)
    tail = find(l, '          } else [{]')
    update = find(tail, '          continuing [{]') + 1
    finish = find(update, '          }')
    _require(lines[finish - 1].strip() == f'{counter} = ({jx} + 1u);')
    _require(lines[tail - 1].strip() == 'continue;')
    # Alias the exit operands back to their loop-carried variables so both
    # masked-off (initial) and enabled (updated) contributions are identical.
    aliases = dict(re.findall(r'let (v_\d+) = (v_\d+);', '\n'.join(lines[second + 1:l])))
    exits = [re.sub(r'(?<= = )v_\d+', lambda m: aliases[m[0]], r) for r in lines[tail+1:update] if ' = ' in r]
    _require(len(exits) in (2, 3))
    # Keep the first eligibility tests. The second skip arms simply copy the
    # initial diffuse, specular and optional alpha inputs to the carry.
    pred1, pred2 = [k for k in range(s, s + 32) if lines[k].strip() == 'continue;']
    start = find(l, r'            let v_\d+ = \(52u \+ v_\d+\);')
    offset = lines[l].strip().split()[1]
    gate = lines[s:pred1-1] + ['            if !' + lines[pred1-1].strip()[3:]]
    gate += lines[pred1+2:pred2-1] + ['            if !' + lines[pred2-1].strip()[3:]]
    # With a single iteration, bit 23 decides whether the second PCF branch
    # can execute. Drop it only for reviewed no-blend profiles.
    body = lines[pred2+2:shadow_end]
    a, = [k for k,r in enumerate(body) if ' >> ((23u + ' in r]
    flag, mask, shift = re.fullmatch(
        r'\s*let (v_\d+) = \(\(\((\d+)u >> \(\(23u \+ (v_\d+)\) & 31u\)\) & 1u\) != 0u\);', body[a]).groups()
    _require(shift == ix and int(mask) & (1 << 23) == 0)
    b = body.index(f'              if ({flag}) {{')
    end = body.index('              } else {', b)
    body[a] = f'              let {flag} = false;'
    body[b:end+3] = [body[end+1]]
    # Keep every live PCF tap and every material and BRDF expression intact.
    shading = '\n'.join(lines[start:tail-1]).replace(f'{slot}[{jx}]', shadow)
    _require(shading.count(shadow + ',') == 1)
    result = lines[:first] + lines[between:second] + lines[second+1:l-1]
    result += [f'            let {ix} = 0u;'] + gate + body
    result += [f'            let {offset} = 0u;', shading] + lines[update:finish-1]
    result += ['            }', '            }'] + exits + lines[finish+2:]
    result = [r for r in result if not (slot + ' : array<f16, 8u>' in r or slot + ' = array<f16, 8u>' in r)]
    if opaque:
        result = [r[4:] for r in result]
    out = '\n'.join(result) + '\n'
    _require(out.count('textureSampleCompare(') == 1 and out.count(' < 8u)') == src.count(' < 8u)') - 1)
    _require(out.count('loop {') == src.count('loop {') - 3)
    return out


def specialize(src):
    if not isinstance(src, str) or digest(src.encode()) not in REVIEWED:
        return src
    return _fuse(src)


def optimize(pack, *, enabled=False, immersive=None):
    """Return pack bytes, modifying only opted-in reviewed fragment trims."""
    if enabled is not True or immersive is not False or not isinstance(pack, bytes):
        return pack
    try:
        first, full, third = pack.splitlines()
        head, base, trim = map(json.loads, (first, full, third))
        if head['version'] != 1 or 'shader-f16' not in head['features']:
            return pack
        if not all(isinstance(v, list) for o in (trim, base) for v in (o['pipelines'], o['modules'])):
            return pack
        rows = trim['pipelines']
        if len(rows) != len(base['pipelines']):
            return pack
        eligible, other = set(), set()
        for i, row in enumerate(rows):
            for stage, spec in (row or {}).items():
                n = spec['m']
                if type(n) is not int or not 0 <= n < len(trim['modules']):
                    return pack
                good = stage == 'fragment' and spec['entryPoint'] == 'main' and base['pipelines'][i]['kind'] == 'render'
                shader = trim['modules'][n]
                if good and digest(shader.encode()) in REVIEWED:
                    frag = base['pipelines'][i]['desc']['fragment']
                    idx = frag['module']['m']
                    if type(idx) is not int or not 0 <= idx < len(base['modules']):
                        return pack
                    constant = frag['constants']['1']
                    good = (isinstance(base['modules'][idx], str) and frag['entryPoint'] == 'main'
                            and type(constant) is int and f'({constant}u >> ((23u + ' in shader)
                (eligible if good else other).add(n)
        changed = False
        for n in eligible - other:
            old = trim['modules'][n]
            new = specialize(old)
            if new != old:
                trim['modules'][n] = new
                changed = True
        if changed:
            return b'\n'.join((first, full, json.dumps(trim, separators=(',', ':')).encode()))
    except (KeyError, TypeError, ValueError, AttributeError, IndexError, StopIteration):
        pass
    return pack
