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

    def test_incomplete_metric_does_not_create_a_paired_tail(self):
        a = dict(self.a, samples=[dict(row, gpu_ms=2) for row in self.a["samples"]])
        b = dict(a, build="b", samples=[dict(row, gpu_ms=3) for row in a["samples"]])
        for missing in (1, 99, 100):
            sparse = dict(b, samples=b["samples"][missing:] + self.a["samples"][:missing])
            report = compare([a, b, a, sparse])
            self.assertEqual(report["measurements"][3]["gpu_ms"]["n"], 100 - missing)
            self.assertEqual(report["incomplete_metrics"]["gpu_ms"], [100, 100, 100, 100 - missing])
            for stat in ("p50", "p95", "p99", "peak"):
                self.assertIsNone(report["paired_delta_B_minus_A"]["gpu_ms." + stat])
            self.assertEqual(report["paired_delta_B_minus_A"]["frame_ms.p95"]["n"], 2)
        self.assertEqual(compare([a, b])["paired_delta_B_minus_A"]["gpu_ms.p99"]["median"], 1)

    def test_equal_sparse_counts_are_still_incomplete(self):
        rows = [dict(row, gpu_ms=4) for row in self.a["samples"]]
        a = dict(self.a, samples=rows[:99] + self.a["samples"][-1:])
        b = dict(self.a, samples=self.a["samples"][:1] + rows[1:])
        for pair in ([a, b], [a, a]):
            self.assertIsNone(compare(pair)["paired_delta_B_minus_A"]["gpu_ms.peak"])
        self.assertNotIn("gpu_ms", compare([self.a, self.a])["incomplete_metrics"])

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
