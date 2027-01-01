"""Run with python -m unittest test_foliage_coverage."""
import unittest
import numpy as np
from foliage_coverage import masks, repay_area


class CardTest(unittest.TestCase):
    def setUp(self):
        self.p = np.array([[0,0,0],[4,0,0],[4,4,0],[0,4,0],[5,2,0]], float)
        self.u = self.p[:, :2]/4
        self.f = np.array([[0,1,2],[0,2,3]])
        self.t = np.array([[0,1,2],[0,2,3],[1,4,2]])
        self.frame = np.eye(4,2)
        self.img = [np.array([[255,0]],np.uint8)]

    def test_texture(self):
        for tri in (self.f,self.f[:,::-1],np.repeat(self.f, 3, 0)):
            out = masks(self.p,self.u,tri,self.img,.5,self.frame,4)
            self.assertTrue(out[:,:,:2].all())
            self.assertFalse(out[:,:,2:].any())
        self.assertTrue(masks(self.p,self.u+1,self.f,self.img,.5,self.frame,4).any())
        self.assertFalse(masks(self.p,self.u+1,self.f,self.img,.5,self.frame,4,False).any())
        self.assertFalse(masks(self.p,self.u,self.f,self.img,.5,self.frame*0,4).any())

    def test_budget_and_missing_groups(self):
        out = repay_area(self.p,self.u,self.t,self.f,.01)
        self.assertAlmostEqual(np.linalg.norm(out-self.p,axis=1).max(),.01)
        np.testing.assert_array_equal(repay_area(self.p,self.u,self.t,self.f,0),self.p)
        with self.assertRaises(ValueError):
            repay_area(np.vstack((self.p,self.p+8)),np.vstack((self.u,self.u)),
                       np.vstack((self.t,self.t+5)),self.f,.01)
        with self.assertRaises(ValueError):
            repay_area(self.p,self.u,self.t,self.f,-1)
        with self.assertRaises(ValueError):
            masks(self.p,self.u,-self.f,self.img,.5,self.frame,4)

    def test_churn(self):
        from foliage_coverage import transition
        ref = np.ones((1,2,1,1,4),bool)
        out = ref.copy()
        out[0,0,0,0,0] = False
        stats = transition(ref, out)
        self.assertEqual(stats['lost'], [12.5])
        self.assertEqual(stats['churn'], [25.])
        out[0,1,0,0,0] = False
        self.assertEqual(transition(ref, out)['churn'], [0.])
        with self.assertRaises(ValueError):
            transition(~ref, ref)
