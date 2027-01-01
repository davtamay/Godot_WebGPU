import unittest
try:
    from .shared_ranges import plan, digest
except ImportError:
    from shared_ranges import plan, digest


class SharedRangesTest(unittest.TestCase):
    def setUp(self):
        self.a, self.b = b"1234abcd", b"abcd1234"
        self.args = dict(pins=(digest(self.a), digest(self.b)), limit=4, counts=(2, 2), enabled=True)
        self.anchors = [(0, 4, 2), (2, 6, 2)]

    def run_plan(self, **overrides):
        return plan(self.a, self.b, self.anchors, **(self.args | overrides))

    def test_reconstruction(self):
        result = self.run_plan()
        self.assertEqual(result["shared"], 4)
        assets = result["assets"]
        self.assertEqual(assets[0]["parts"][0], assets[1]["parts"][1])
        self.assertIsNone(self.run_plan(enabled=False))
        self.assertIsNone(self.run_plan(limit=3))

    def test_reject(self):
        with self.assertRaises(ValueError):
            self.run_plan(pins=self.args["pins"][::-1])
        for span in ((0,0,4), (0,4,6), (-1,4,1), (1,5,1)):
            with self.assertRaises(ValueError):
                plan(self.a,self.b,[*self.anchors,span],**self.args)


if __name__ == "__main__":
    unittest.main()
