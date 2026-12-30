import hashlib
import json
import runpy
import unittest
from pathlib import Path


order = runpy.run_path(str(Path(__file__).with_name("order-webgpu-xr-group.py")))["order_group"]


class GroupOrder(unittest.TestCase):
    def setUp(self):
        source = [{"kind": "render", "id": i, "group": g} for i, g in enumerate(["", "a", "b", "a", "a"])]
        self.raw = b"\n".join(json.dumps(s).encode() for s in (
            {"version": 1}, {"pipelines": source, "modules": ["same"]}, {"pipelines": [0, None, 2, 3, 4]},
        ))
        self.profile = {"pack": hashlib.sha256(self.raw).hexdigest(), "details": [
            {"kind": "render", "index": i, "elapsed_ms": ms} for i, ms in [(1, 0), (3, 21), (4, 21)]
        ]}

    def test_stable_slots(self):
        h, original, trimmed = map(json.loads, order(self.raw, self.profile, "a").splitlines())
        self.assertEqual(h, {"version": 1})
        self.assertEqual(original["modules"], ["same"])
        self.assertEqual([r["id"] for r in original["pipelines"]], [0, 3, 2, 4, 1])
        self.assertEqual(trimmed["pipelines"], [0, 3, 2, 4, None])

    def test_reject_stale(self):
        for group in ("", "b", "c"):
            with self.assertRaises(ValueError):
                order(self.raw, self.profile, group)
        with self.assertRaises(ValueError):
            order(self.raw + b"\n", self.profile, "a")

    def test_bad_measurement(self):
        for field, bad in [("kind", "compute"), ("index", 4), ("index", -1), ("index", True),
                           ("elapsed_ms", float("nan")), ("elapsed_ms", -1)]:
            with self.subTest(field=field, bad=bad), self.assertRaises(ValueError):
                profile = json.loads(json.dumps(self.profile))
                profile["details"][0][field] = bad
                order(self.raw, profile, "a")


if __name__ == "__main__":
    unittest.main()
