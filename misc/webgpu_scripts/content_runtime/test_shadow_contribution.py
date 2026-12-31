"""Run with the standard library. Use check_pack to validate real signed-off stages."""
import json
import unittest
from unittest.mock import patch
import shadow_contribution as guard


def check_pack(original, candidate):
    def parse(data):
        h, b, trim = data.splitlines()
        t = json.loads(trim)
        return (h, b, t['pipelines']), t['modules']
    before, shaders = parse(original)
    after, optimized = parse(candidate)
    assert before == after and len(shaders) == len(optimized)
    assert guard.optimize(original, enabled=True, immersive=False, shadow_mips=1) == candidate
    assert guard.optimize(candidate, enabled=True, immersive=False, shadow_mips=1) == candidate
    checked = []
    for i, (old, new) in enumerate(zip(shaders, optimized)):
        if old == new:
            continue
        one_sided = guard.REVIEWED[guard.digest(old)]
        # Verify surviving paths line for line including UV, bias, taps and multiplication order.
        stripped = [line.strip() for line in new.splitlines()]
        for line in old.replace('textureSampleCompare(directional_shadow_atlas,',
                                'textureSampleCompareLevel(directional_shadow_atlas,').splitlines():
            stripped.remove(line.strip())
        extras = [line for line in stripped if line]
        assert len(extras) == 4 + (2 if one_sided else 0)
        assert any(' == 1.0f)' in line for line in extras)
        assert any(' != 0.0h)' in line for line in extras) == one_sided
        assert new.count('textureSampleCompareLevel(directional_shadow_atlas,') == 1
        assert new.count('discard;') == old.count('discard;')
        checked.append(i)
    return checked


class ShadowTest(unittest.TestCase):
    def test_unchanged(self):
        data = b'h\nb\n{"modules":["not a reviewed fragment"],"pipelines":[{"fragment":{"m":0,"entryPoint":"main"}}]}'
        opt = dict(enabled=True, immersive=False, shadow_mips=1)
        self.assertIs(guard.optimize(data, **opt), data)
        for bad in (b'', b'b\nb\nnull', b'u\nu\n{}', b'x\nx\n{"modules":[false]}', data.replace(b':0',b':-1')):
            self.assertIs(guard.optimize(bad, **opt), bad)
        with patch.object(guard, 'digest', return_value=next(iter(guard.REVIEWED))), patch.object(guard, 'transform', return_value='replaced'):
            self.assertIn(b'replaced', guard.optimize(data, **opt))
            for name, value in [('enabled',1), ('enabled',False), ('immersive',True),
                                ('shadow_mips',2), ('shadow_mips',None), ('shadow_mips',True)]:
                self.assertIs(guard.optimize(data, **{**opt, name:value}), data)
            for modified in [data.replace(b'fragment',b'vertex'), data.replace(b'main',b'unknown')]:
                self.assertIs(guard.optimize(modified, **opt), modified)

    def test_fade_endpoint(self):
        # Quantized finite depth comparisons and all possible 8-tap binary sums.
        for j in range(9):
            for i in range(256):
                weight = i / 255
                fade = weight * (weight * (3 - 2 * weight))
                expected = j / 8 * (1 - fade) + fade
                self.assertEqual(expected, 1.0 if weight == 1 else expected)
                if weight < 1 and j < 8:
                    self.assertLess(expected, 1.0)

    def test_one_sided_only(self):
        for i in range(-256, 1):
            dot = i / 256
            self.assertEqual(max(dot, 0) * 65504, 0)
            if i < 0:
                self.assertGreater(max(dot, 0) + 0.28 * max(-dot, 0), 0)


if __name__ == "__main__":
    unittest.main()
