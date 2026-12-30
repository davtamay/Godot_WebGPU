import unittest
from xr_review import review
class Review(unittest.TestCase):
    def setUp(self):
        self.base=dict(reason='end',scene=0,binding='webgpu',rate=72,frames=55,intervals=54,elapsed=1000,missed=0,peak=19.5,p95=19.3,badClock=0,noTarget=0,stereo=55,bytes=dict(wasm=9,textures=15))
    def test_drift(self):
        r=review([self.base])
        self.assertEqual(r['windows'][0]['rate_fraction'],0.75)
        self.assertEqual(r['windows'][0]['interval_misses'],0)
    def test_unknown(self):
        r=review([dict(self.base,rate=None,missed=None)])
        self.assertIsNone(r['windows'][0]['rate_fraction'])
        self.assertIsNone(r['windows'][0]['interval_misses'])
    def test_windows(self):
        r=review([self.base,dict(self.base,scene=1,rate=90,missed=8,bytes=dict(wasm=11))])
        self.assertEqual(r['peakBytesByCounter'],dict(wasm=11,textures=15))
        self.assertEqual(r['zones']['1']['late_intervals_estimate'],8)
        self.assertEqual(r['totals']['stereo'],110)
    def test_single(self):
        r=review([dict(self.base,intervals=0,elapsed=0,missed=None,frames=1,stereo=1,peak=None,p95=None)])
        self.assertIsNone(r['windows'][0]['callback_hz'])
    def test_invalid(self):
        for d in [dict(stereo=56),dict(elapsed=float('nan')),dict(frames=-1),dict(rate=14),dict(peak=10),dict(rate='72')]:
            with self.assertRaises(ValueError):review([dict(self.base,**d)])
if __name__=='__main__':unittest.main()
