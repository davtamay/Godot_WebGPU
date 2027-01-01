"""Standalone test for opt-in shader pack restoration."""
import json
import unittest
try:
    from .reviewed_lighting import specialize, digest
except ImportError:
    from reviewed_lighting import specialize, digest


def make(source, *, other_kind="fragment", module=0):
    stages = [{"fragment":{"entryPoint":"main","m":module}},
              {other_kind:{"entryPoint":"main","m":module}}]
    pipe = {"kind":"render","desc":{"fragment":{"entryPoint":"main"}}}
    return b"\n".join(json.dumps(obj).encode() for obj in (
        {"engine":"fixture","version":1}, {"pipelines":[pipe,pipe]},
        {"pipelines":stages,"modules":[source,"unmodified"]}))


class ReviewedLightingTest(unittest.TestCase):
    def setUp(self):
        self.before, self.after = make("a\r\nb"), make("new")
        self.pack = make("a\nb")

    def call(self, *, pack=None, **kwargs):
        source = self.pack if pack is None else pack
        approved = tuple(map(digest,(source,self.before,self.after)))
        args = dict(approved=approved, enabled=True, flat=True, single_level=True,
                    same_lighting=True, slots=(0,1))
        return specialize(source, self.before, self.after, **(args | kwargs))

    def test_only_reviewed_sources_change(self):
        rebuilt = self.call()
        self.assertEqual(rebuilt.splitlines()[:2], self.pack.splitlines()[:2])
        self.assertEqual(json.loads(rebuilt.splitlines()[2]), json.loads(self.after.splitlines()[2]))

    def test_unapproved_or_partial(self):
        self.assertEqual(specialize(self.pack,self.before,self.after), self.pack)
        for key in ("enabled", "flat", "single_level", "same_lighting"):
            self.assertEqual(self.call(**{key:False}), self.pack)
        for slots in [(0,), (0,0), (0,2), (0,True), (-1,1)]:
            self.assertEqual(self.call(slots=slots), self.pack)
        self.assertEqual(self.call(approved=("x",)*3), self.pack)
        for blob in (make("changed"),make("a\nb",other_kind="vertex"),
                     make("a\nb",module=-1), b"invalid"):
            self.assertEqual(self.call(pack=blob),blob)


if __name__ == "__main__":
    unittest.main()
