import json
import hashlib
import unittest
from split_launch_manifest import split_manifest


class SplitManifestTest(unittest.TestCase):
    def setUp(self):
        self.source = b'{"hot":{"id":2},"index":{"a":3,"b":4},"cold":{"arbitrary":[1,2]}}'
        self.spec = dict(keep=("hot",), archive=("cold",),
                         subsets={"index": (("a", "b"), ("a",))})

    def test_explicit_opt_in(self):
        for flag in (False, None, "true", 1):
            self.assertEqual(split_manifest(self.source, enabled=flag), (self.source, None))

    def test_round_trip(self):
        live, (name, full) = split_manifest(self.source, enabled=True, **self.spec)
        self.assertEqual(full, self.source)
        self.assertEqual(name, "launch-authoring-" + hashlib.sha256(full).hexdigest() + ".json")
        self.assertEqual(json.loads(live), {"hot": {"id": 2}, "index": {"a": 3}})
        self.assertEqual(json.loads(full)["cold"], {"arbitrary": [1, 2]})

    def test_fail_closed(self):
        for data in (self.source.replace(b'"hot"', b'"new"'),
                     self.source.replace(b'"b":4', b'"c":4'),
                     self.source.replace(b'"b":4', b'"b":4,"a":5'),
                     self.source.replace(b'"b":4', b'"b":4,"c":5'),
                     self.source.replace(b'"b":4', b'"b":NaN'),
                     self.source.replace(b'"b":4', b'"b":9007199254740993'),
                     self.source.replace(b'"id"', b'"__proto__"')):
            with self.assertRaises(ValueError):
                split_manifest(data, enabled=True, **self.spec)

    def test_disallow_key_overlap(self):
        with self.assertRaises(ValueError):
            split_manifest(self.source, enabled=True, keep=("hot", "index"),
                           archive=("cold", "index"))


if __name__ == "__main__":
    unittest.main()
