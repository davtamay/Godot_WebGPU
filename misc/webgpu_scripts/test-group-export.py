#!/usr/bin/env python3
"""Checks use an isolated recording and local stand-ins for the two external tools."""
import hashlib
import json
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch

api = runpy.run_path(str(Path(__file__).with_name("prepare-webgpu-groups.py")))


class GroupExport(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.header = dict(version=1, canvas="bgra8unorm", features=[], engine="a" * 40)
        self.body = dict(modules=["vertex", "fragment" * 16], bgls=[[]], pls=[[dict(g=0)]], pipelines=[])
        self.record = self.root / "capture"
        self.pack = self.root / "pack"
        self.write(self.pack)
        self.body["pipelines"].append(dict(group="hall", kind="render", desc=dict(
            vertex=dict(module=dict(m=0), entryPoint="vert"), layout=dict(p=0),
            fragment=dict(module=dict(m=1), entryPoint="fragment_main", constants={"0": 7}))))
        self.write(self.record)
        for tool in ("tint-trim", "spirv-opt"):
            (self.root / tool).touch()

    def write(self, path):
        path.write_text(json.dumps(self.header) + "\n" + json.dumps(self.body))

    def export(self, name, optimize=True, existing=()):
        out = self.root / name
        manifest = api["build"](self.record, self.pack, out, None, self.root if optimize else None, existing)
        sha = manifest["groups"]["hall"]["sha"]
        path = out / ("group-" + sha + ".json")
        self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), sha)
        return path, json.loads(path.read_bytes())

    def test_optional_fragment_preserves_original(self):
        def fake(cmd, cwd, **kwargs):
            if "source.wgsl" in cmd:
                self.assertIn("0=7", cmd)
            if "small.wgsl" in cmd:
                (cwd / "small.wgsl").write_text("@fragment fn f() {}")
        with patch("subprocess.run", side_effect=fake) as tool:
            baseline = self.export("baseline", False)[1]
            tool.assert_not_called()
            group = self.export("optimized")[1]
        self.assertEqual(group["modules"], baseline["modules"])
        self.assertEqual(group["rows"][0]["d"], baseline["rows"][0]["d"])
        self.assertEqual(group["rows"][0]["stages"], {"fragment": dict(m=0, entryPoint="f")})

    def test_failed_trim_preserves_full_group(self):
        with patch("subprocess.run", side_effect=subprocess.TimeoutExpired("tool", 30)):
            self.assertEqual(self.export("a")[1], self.export("b", False)[1])

    def test_unsupported_override_is_untouched(self):
        self.body["pipelines"][0]["desc"]["fragment"]["constants"] = {"0": 0.25}
        self.write(self.record)
        with patch("subprocess.run") as tool:
            self.assertFalse(self.export("a")[1]["trim"])
            tool.assert_not_called()

    def test_reuse_requires_matching_pack_distinct_name_and_hash(self):
        companion = self.export("a", False)[0]
        with self.assertRaises(ValueError):
            self.export("b", False, [companion])
        self.body["pipelines"].clear()
        self.write(self.record)
        self.export("c", False, [companion])
        original = self.pack.read_bytes()
        self.pack.write_bytes(original + b"\n")
        with self.assertRaises(ValueError):
            self.export("d", False, [companion])
        self.pack.write_bytes(original)
        companion.write_bytes(companion.read_bytes() + b" ")
        with self.assertRaises(ValueError):
            self.export("e", False, [companion])


if __name__ == "__main__":
    unittest.main()
