"""Exercise the packet builder independently of the platform shader tools."""
from hashlib import sha256
import json
from pathlib import Path
import unittest
from unittest.mock import patch

from repeat_fragments import attach


def packet(value):
    raw = json.dumps(value)
    return {"sha": sha256(raw.encode()).hexdigest(), "data": raw}


class RepeatFragments(unittest.TestCase):
    def setUp(self):
        item = {"kind": "render", "desc": {"fragment": {"module": {"m": 0}, "entryPoint": "main"}}}
        self.pack = b"\n".join(json.dumps(x).encode() for x in [
            {}, {"modules": ["original"], "pipelines": [item, item]},
            {"pipelines": [None, {"fragment": {"m": 0}}]},
        ])
        self.plan = packet({"base": sha256(self.pack).hexdigest(), "v": 1, "count": 2, "rows": [item]})

    def test_generator(self):
        def compile_fragment(group, tools):
            for i, row in enumerate(group["rows"]):
                self.assertEqual(row["d"]["fragment"]["module"], 0)
                group["trim"].append("same")
                row["stages"]["fragment"] = {"m": i, "entryPoint": "fs"}

        with patch("repeat_fragments.runpy.run_path", return_value={"trim_fragments": compile_fragment}):
            result = attach(self.pack, self.plan, [0, 2], Path("."))
        self.assertNotIn("fragments", self.plan)
        supplement = result["fragments"]
        artifact = json.loads(supplement["data"])
        self.assertEqual(artifact["modules"], ["same"])
        self.assertEqual(artifact["covered"], self.plan["sha"])
        self.assertEqual(supplement["sha"], sha256(supplement["data"].encode()).hexdigest())
        self.assertEqual([x["index"] for x in artifact["rows"]], [0, 2])
        self.assertEqual([x["m"] for x in artifact["rows"]], [0, 0])

    def test_bad_selector(self):
        for indices in [[], [0, 0], [False], [-1], [3], [1], list(range(17))]:
            with self.subTest(indices=indices), self.assertRaises(ValueError):
                attach(self.pack, self.plan, indices, Path("."))

    def test_changed_source(self):
        with self.assertRaises(ValueError):
            attach(self.pack + b" ", self.plan, [0], Path("."))
        with self.assertRaises(ValueError):
            attach(self.pack, dict(self.plan, data="{}"), [0], Path("."))

    def test_missing_output(self):
        with patch("repeat_fragments.runpy.run_path", return_value={"trim_fragments": lambda *args: None}):
            with self.assertRaises(ValueError):
                attach(self.pack, self.plan, [0], Path("."))


if __name__ == "__main__":
    unittest.main()
