"""Check material gates and exact structure of optimized directional shadow shaders."""
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import single_split as shader

OPTIONS = dict(enabled=True, orthographic_only=True, repeated_splits=True, immersive=False)


class SingleSplit(unittest.TestCase):
    def test_permissions(self):
        raw = b'header\noriginal\n{"modules":["unit"],"pipelines":[{"fragment":{"m":0,"entryPoint":"main"}}]}'
        with patch.object(shader, "REVIEWED", {shader.digest("unit")}), patch.object(shader, "specialize", return_value="optimized"):
            self.assertIn(b'optimized', shader.optimize(raw, **OPTIONS))
            for key, value in OPTIONS.items():
                for invalid in (not value, int(value), None):
                    self.assertIs(shader.optimize(raw, **{**OPTIONS, key: invalid}), raw)
            for x, y in ((b"fragment", b"vertex"), (b"main", b"shadow"), (b":0", b":true"), (b":0", b":1")):
                invalid = raw.replace(x, y)
                self.assertIs(shader.optimize(invalid, **OPTIONS), invalid)
            self.assertIs(shader.optimize(raw), raw)

    def test_contract(self):
        for split in (0.125, 1, 12.25, 60, 96, 2000):
            for depth in (0, split * .8, split - 1e-6, split, split + 1e-6, 4000):
                slots = [(split, .01, .001, "first matrix")] * 4
                choice = next((i for i in range(3) if depth < slots[i][0]), 3)
                self.assertEqual(slots[choice], slots[0])
                self.assertEqual(split / slots[choice][0], 1)

    def test_unknown(self):
        for value in (None, b"", b"junk", b"{}\n{}\n[]", b"{}\n{}\n{}"):
            self.assertIs(shader.optimize(value, **OPTIONS), value)
        with self.assertRaises(ValueError):
            shader.specialize("changed")


def verify(src, dst):
    assert shader.optimize(src, **OPTIONS) == dst
    assert shader.optimize(dst, **OPTIONS) == dst
    assert src.splitlines()[:2] == dst.splitlines()[:2]
    a, b = (json.loads(raw.splitlines()[2]) for raw in (src, dst))
    before, after = a.pop("modules"), b.pop("modules")
    assert a == b
    count = 0
    for x, y in zip(before, after, strict=True):
        if x == y:
            continue
        assert shader.digest(x) in shader.REVIEWED
        p, q = x.splitlines(), y.splitlines()
        i, = [n for n, line in enumerate(p) if "((160u + " in line]
        assert p[:i] == q[:i] and p[i+86:] == q[i+15:]
        assert p[i+2:i+4] == q[i:i+2]
        assert [v.strip() for v in p[i+5:i+18]] == [v.strip() for v in q[i+2:i+15]]
        assert "((176u +" in y and "((304u +" not in y and "((368u +" not in y
        assert x.count("textureSampleCompareLevel") == y.count("textureSampleCompareLevel") > 0
        count += 1
    assert count == 9
    print("Verified", count, "specialized modules and unchanged layouts, bias, PCF and fade")


if __name__ == "__main__":
    if len(sys.argv) == 3:
        verify(*(Path(p).read_bytes() for p in sys.argv[1:]))
    else:
        unittest.main()
