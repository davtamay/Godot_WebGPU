import unittest
from compare import compare,summary,KEYS

class CompareTests(unittest.TestCase):
    def setUp(self):
        self.a={k:0 for k in KEYS}
        self.a.update(schema_version=1,frames=100,build='a',engine='godot',telemetry=True,
                      samples=[{'frame_ms':i,'gpu_ms':None} for i in range(1,101)])
    def test_units(self):
        self.assertEqual(summary(self.a)['frame_ms'],dict(n=100,peak=100,p50=50,p95=95,p99=99))
    def test_delta(self):
        b=dict(self.a,build='b',samples=[dict(frame_ms=2) for _ in range(100)])
        d=compare([self.a,b]*3)['paired_delta_B_minus_A']
        self.assertEqual(d['frame_ms.p95']['median'],-93)
        self.assertIsNone(d['gpu_ms.p95'])
    def test_rejections(self):
        for b in [dict(self.a,frames=2),dict(self.a,seed=5),dict(self.a,samples=[dict(frame_ms=float('nan'))]*100)]:
            with self.assertRaises(ValueError):compare([self.a,b])
        with self.assertRaises(ValueError):compare([self.a])
    def test_missing_tail(self):
        for row in ({}, {"frame_ms": None}, None):
            b = dict(self.a, samples=self.a["samples"][:-1] + [row])
            with self.assertRaises(ValueError):
                compare([self.a, b])

    def test_frame_sequence(self):
        rows = [dict(row, frame=i) for i, row in enumerate(self.a["samples"])]
        self.assertEqual(summary(dict(self.a, samples=rows))["frame_ms"]["peak"], 100)
        for last in (dict(frame=98, frame_ms=1), dict(frame=100, frame_ms=1), dict(frame_ms=1)):
            with self.assertRaises(ValueError):
                summary(dict(self.a, samples=rows[:-1] + [last]))

    def test_workload_metadata(self):
        from compare import MATCH_FIELDS
        for key in MATCH_FIELDS:
            a = dict(self.a, **{key: "A"})
            b = dict(self.a, **{key: "B"})
            self.assertIn(key, compare([self.a, self.a])["unreported_settings"])
            self.assertEqual(compare([a, a])["matched_settings"][key], "A")
            for pair in ([a, b], [self.a, a], [a, self.a], [a, a, a, b]):
                with self.assertRaisesRegex(ValueError, "Unmatched " + key):
                    compare(pair)

if __name__=='__main__': unittest.main()
