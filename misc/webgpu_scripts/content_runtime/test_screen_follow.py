import hashlib
import json
import unittest

from screen_follow import annotate


class ScreenFollowTest(unittest.TestCase):
    def setUp(self):
        def entry(target):
            return {"kind": "render", "desc": {"vertex": {}, "layout": {"p": 0}, "fragment": {"targets": [{"format": target}]}}}

        items = [entry("r16float") for _ in range(5)] + [entry("bgra8unorm")]
        self.pack = (json.dumps({"canvas": "bgra8unorm"}) + "\n" + json.dumps({"pipelines": items})).encode()
        base = hashlib.sha256(self.pack).hexdigest()
        data = json.dumps({"base": base, "rows": [{}], "v": 1, "count": len(items)})
        self.packet = {"data": data, "sha": hashlib.sha256(data.encode()).hexdigest()}
        self.a = {"base": base, "canvas": "bgra8unorm", "workers": 8, "requests": [1, 1, 1, 0, 0, 0, 1]}
        self.b = dict(self.a, requests=[1, 0, 0, 1, 0, 0, 1])

    def test_union_and_canvas_exclusion(self):
        packet = annotate(self.pack, self.packet, [self.a, self.b])
        self.assertEqual(hashlib.sha256(packet["data"].encode()).hexdigest(), packet["sha"])
        self.assertEqual(json.loads(packet["data"])["after"]["order"], [4])
        self.assertNotIn("after", json.loads(self.packet["data"]))

    def test_keep_route_dependencies(self):
        packet = annotate(self.pack, self.packet, [self.a, self.b], demand_only=True)
        after = json.loads(packet['data'])["after"]
        self.assertTrue(after["demandOnly"])
        self.assertEqual(after["order"], [4])

    def test_bad_evidence(self):
        for change in ({"workers": 4}, {"canvas": "rgba8unorm"}, {"base": "stale"}, {"requests": [1]},
                       {"requests": [0] * 7}, {"requests": [-1] * 7}, {"requests": [True] * 7}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                annotate(self.pack, self.packet, [self.a, dict(self.b, **change)])

    def test_budget_and_integrity(self):
        with self.assertRaises(ValueError):
            annotate(self.pack, self.packet, [self.b])
        with self.assertRaises(ValueError):
            annotate(self.pack, dict(self.packet, sha="stale"), [self.a])
        with self.assertRaises(ValueError):
            annotate(self.pack + b"\n", self.packet, [self.a])


if __name__ == "__main__":
    unittest.main()
