"""Unit tests and paired export checks for fully_rough."""
import json
import math
import struct
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import fully_rough as rough

OPT = dict(enabled=True, nonnegative_limiter=True, immersive=False)


def f16(x):
    return struct.unpack('e', struct.pack('e', x))[0]


class SpecializationTests(unittest.TestCase):
    def test_finite_roughness_endpoint(self):
        for amount in (0, .01, .25, 1, 4):
            for limit in (0, .01, .18, .5, 1):
                for dot in (0, 1e-6, .0031, .5, 1, 4, 8):
                    variance = min(f16(2 * f16(f16(amount) * f16(dot))), f16(limit))
                    value = f16(math.sqrt(min(1.0, f16(1 + variance))))
                    layer = math.sqrt(value) * 7
                    self.assertEqual((value, math.trunc(layer), layer % 1), (1, 7, 0))

    def test_decline_unsafe(self):
        packet = b'header\nbase\n{"modules":["demo"],"pipelines":[{"fragment":{"m":0,"entryPoint":"main"}}]}'
        self.assertIs(rough.optimize(packet, **OPT), packet)
        with patch.object(rough, 'REVIEWED', {rough.digest('demo')}), patch.object(rough, 'specialize', return_value='ok'):
            self.assertIn(b'"ok"', rough.optimize(packet, **OPT))
            for key, value in [('immersive', True), ('enabled', False), ('nonnegative_limiter', False),
                               ('nonnegative_limiter', 1)]:
                self.assertIs(rough.optimize(packet, **{**OPT, key:value}), packet)
            for bad in [b'bad', packet.replace(b':0', b':1'), packet.replace(b':0', b':false'),
                        packet.replace(b'fragment', b'vertex'), packet.replace(b'main', b'start')]:
                self.assertIs(rough.optimize(bad, **OPT), bad)


def verify(before, after):
    assert rough.optimize(before, **OPT) == after
    assert rough.optimize(after, **OPT) == after
    assert before.splitlines()[:2] == after.splitlines()[:2]
    a, b = (json.loads(raw.splitlines()[2]) for raw in (before, after))
    assert a['pipelines'] == b['pipelines']
    changed = []
    for i, (x, y) in enumerate(zip(a['modules'], b['modules'])):
        if x == y:
            continue
        assert rough.digest(x) in rough.REVIEWED
        assert x.count('radiance_octmap,') == 2 and y.count('radiance_octmap,') == 1
        assert x.startswith(y[:y.index('      let godotFullRoughness')])
        assert x[x.index(' = v.inner[172u]'):] == y[y.index(' = v.inner[172u]'):]
        changed.append(i)
    print('Verified stages', changed, 'bytes', len(before)-len(after))
    return changed


if __name__ == '__main__':
    if len(sys.argv) == 3:
        assert len(verify(*(Path(p).read_bytes() for p in sys.argv[1:]))) == 6
    else:
        unittest.main()
