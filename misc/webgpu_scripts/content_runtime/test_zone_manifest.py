"""Exercise the immutable streaming index export using synthetic blocks."""
import copy
from hashlib import sha256
import json
import unittest

from zone_manifest import verified_literal


def digest(b):
    return sha256(b).hexdigest()


class Index(unittest.TestCase):
    def setUp(self):
        bodies = [b"trees", b"stone", b"trees"]
        self.blocks = {digest(b): b for b in bodies}
        self.zone = {"size": sum(map(len, bodies)), "sha": digest(b"".join(bodies)),
                     "parts": [{"n": len(b), "h": digest(b)} for b in bodies]}
        self.data = {"zones": [None, self.zone]}

    def verify(self, obj):
        raw = json.dumps(obj).encode()
        return verified_literal(raw, digest(raw), self.blocks.__getitem__)

    def test_order_repeat_and_embedded_slot(self):
        self.assertEqual(json.loads(self.verify(self.data)), self.data)
        other = copy.deepcopy(self.data)
        other["zones"][1]["parts"].reverse()
        other["zones"][1]["parts"].append(other["zones"][1]["parts"].pop(0))
        with self.assertRaises(ValueError):
            self.verify(other)

    def test_pinned_input_and_cap(self):
        raw = json.dumps(self.data).encode()
        for pin, cap in [(digest(raw), len(raw)-1), (digest(b"different"), len(raw))]:
            with self.assertRaises(ValueError):
                verified_literal(raw, pin, lambda _: self.fail("unexpected block read"), max_bytes=cap)

    def test_no_executable_fields_or_invalid_paths(self):
        for text in (b'{"zones":[],"zones":[]}', b'{"zones":[null],"__proto__":{}}'):
            with self.assertRaises(ValueError):
                verified_literal(text, digest(text), None)
        for value in ("../../block", "</script>", "A"*64, False, None):
            self.zone["parts"][0]["h"] = value
            with self.assertRaises(ValueError):
                self.verify(self.data)

    def test_lengths_hashes_and_schema(self):
        for key, value in [("size", True), ("size", 16), ("size", 14), ("size", 15.0),
                           ("sha", "0"*64), ("parts", []), ("extra", "unsafe")]:
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                self.verify({"zones": [dict(self.zone, **{key: value})]})
        for obj in ({"zones": []}, {"zones": [None]}, {"zones": [False, self.zone]}, {"zones": None}):
            with self.assertRaises(ValueError):
                self.verify(obj)

    def test_bad_block_or_missing_block(self):
        key = self.zone["parts"][0]["h"]
        for bad in [b"other", b"shorter", 0, None]:
            self.blocks[key] = bad
            with self.assertRaises(ValueError):
                self.verify(self.data)
        del self.blocks[key]
        with self.assertRaises(KeyError):
            self.verify(self.data)


if __name__ == "__main__":
    unittest.main()
