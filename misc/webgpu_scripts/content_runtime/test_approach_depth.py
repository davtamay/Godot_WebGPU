import unittest

from approach_depth import depth_table


def sample():
    return {"layout": [[]], "vertex": {"module": "A", "entryPoint": "vs"},
            "depthStencil": {"format": "depth16unorm"}}


class ApproachDepth(unittest.TestCase):
    def test_sharing(self):
        src = sample()
        rows = [src, dict(src, label="duplicate"), dict(src, primitive={"cullMode": "back"})]
        out = depth_table(rows)
        self.assertEqual(src, sample())
        self.assertEqual(len(out["rows"]), 2)
        self.assertEqual(out["modules"], ["A"])
        self.assertEqual(out["layouts"], [[[]]])

    def test_invalid(self):
        for desc in (dict(sample(), fragment={"targets": [{}]}), dict(sample(), layout="auto"),
                     dict(sample(), vertex={}), dict(sample(), depthStencil={"format": "rg16float"})):
            with self.assertRaises(ValueError):
                depth_table([desc])

    def test_bounds(self):
        with self.assertRaises(ValueError):
            depth_table([])
        with self.assertRaises(ValueError):
            depth_table(dict(sample(), multisample={"mask": i}) for i in range(25))


if __name__ == "__main__":
    unittest.main()
