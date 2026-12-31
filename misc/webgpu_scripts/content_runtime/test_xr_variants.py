"""CPU-only pack validation, no game fixture required."""
from hashlib import sha256
import json
import unittest
from xr_variants import rebind_variants


def encode(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":")).encode()


def digest(data):
    return sha256(data).hexdigest()


class Variants(unittest.TestCase):
    def setUp(self):
        self.h = dict(version=1, engine="abc", canvas="rgba8unorm", features=[])
        self.capture = self.h.copy()
        self.desc = dict(vertex=dict(module=dict(m=0), constants={"1": 42}),
                         fragment=dict(module=dict(m=1), targets=[dict(format="rgba8unorm")]),
                         layout=dict(p=0), multisample=dict(count=4))
        self.row = dict(group="zone", kind="render", desc=self.desc)
        self.source = dict(modules=["shaderV", "shaderF"], bgls=[[1]], pls=[[dict(g=0)]],
                           pipelines=[self.row])
        self.dest = dict(modules=["shaderF", "shaderV"], bgls=[[2], [1]], pls=[[], [dict(g=1)]],
                         pipelines=[dict(desc={}), dict(group="zone", desc={"old": True})])
        self.trim = dict(modules=[], pipelines=[None, {"old": True}])

    def bind(self, **overrides):
        pack = b"\n".join(map(encode, (self.h, self.dest, self.trim)))
        rec = encode(self.capture) + b"\n" + encode(self.source)
        profile = dict(engine="abc", group="zone", rows=[[0, digest(encode(self.row))]],
                       pack=digest(pack), recording=digest(rec), wasm=digest(b"wasm"))
        profile.update(overrides)
        return rebind_variants(pack, rec, b"wasm", profile)

    def test_exact_references(self):
        _, body, trim = map(json.loads, self.bind().splitlines())
        row = body["pipelines"].pop(1)
        self.assertEqual(body, self.dest)
        self.assertIsNone(trim["pipelines"].pop(1))
        self.assertEqual(trim, self.trim)
        self.desc["layout"]["p"] = 1
        self.desc["vertex"]["module"]["m"] = 1
        self.desc["fragment"]["module"]["m"] = 0
        self.assertEqual(row, self.row)

    def test_pins(self):
        for field in ("engine", "pack", "recording", "wasm", "group"):
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.bind(**{field: "wrong"})
        for rows in ([], [[0, "wrong"]], [[-1, "x"]], [[True, "x"]], [[0, digest(encode(self.row))]] * 2):
            self.assertRaises(ValueError, self.bind, rows=rows)

    def test_blank_opt_in(self):
        self.capture["engine"] = ""
        self.assertRaises(ValueError, self.bind)
        self.bind(allow_blank_recording_engine=True)
        for key, value in (("canvas", "other"), ("engine", "different")):
            self.capture = dict(self.h, **{key: value})
            self.assertRaises(ValueError, self.bind, allow_blank_recording_engine=True)

    def test_invalid_rows(self):
        for change in (lambda: self.row.update(group="other"), lambda: self.row.update(kind="compute"),
                       lambda: self.dest["pipelines"].reverse(),
                       lambda: self.desc.update(layout="auto"), lambda: self.desc.pop("fragment"),
                       lambda: self.desc["vertex"].update(module={"m": -1}),
                       lambda: self.source["pls"][0][0].update(g=True),
                       lambda: self.dest["modules"].append("shaderV"),
                       lambda: self.dest["modules"].pop(), lambda: self.dest["pls"].pop(),
                       lambda: self.dest["bgls"].pop(), lambda: self.trim["pipelines"].pop()):
            self.setUp()
            change()
            self.assertRaises(ValueError, self.bind)


if __name__ == "__main__":
    unittest.main()
