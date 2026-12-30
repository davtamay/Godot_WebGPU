"""CPU-only checks for conservative static mesh and MultiMesh export experiments."""
import unittest
import numpy as np
from multimesh_buffers import unpack_scene
from batch_partition import balanced, observations, cost, fit
from visibility_replay import visible, replay
from leaf_lod import boundary, simplify

CAM=dict(position=[0,0,0],yaw=0.,pitch=0.,aspect=1.,fov=90.,near=1.,far=10.,width=100,threshold=1.)
BOXES=np.array([[0,0,-2,.01,.01,.01],[3,0,-3,.1,.1,.1],[4,0,-2,.1,.1,.1],[0,0,2,.1,.1,.1]])
LODS=np.array([[0,100],[.02,50],[.08,25]])
FAN=[0,1,2,0,2,3,0,3,4,0,4,1]
VERTS=[[x,y,0,x,y,0,0,1] for x,y in [(.5,.5),(0,0),(1,0),(1,1),(0,1)]]

class Geometry(unittest.TestCase):
    def test_edges_and_behind_eye(self):
        mask=visible(BOXES,CAM,True)
        self.assertEqual(mask.tolist(),[True,True,False,False])
        counts,active=cost(BOXES,np.ones(len(BOXES)),observations([CAM]),LODS)
        np.testing.assert_array_equal(mask,active[0])
        self.assertEqual(counts.tolist(),[[50,25,0,0]])

    def test_membership(self):
        views=observations([CAM,dict(CAM,yaw=np.pi)])
        for k in range(1,5):
            ids=balanced(BOXES,k,views,LODS)
            np.testing.assert_array_equal(np.sort(np.concatenate(ids)),np.arange(4))
            self.assertEqual(len(ids),k)
        with self.assertRaises(ValueError):balanced(BOXES,5,views,LODS)

    def test_broad_and_fine(self):
        group=dict(rows=BOXES,parent=fit(BOXES),triangles=[4,2],shadow=1)
        frame=replay([group],[CAM])[0]
        self.assertEqual((frame['triangles'],frame['indirect'],frame['indirect_shadow_off']),(24,12,24))
        with self.assertRaises(ValueError):replay([dict(group,parent=BOXES[0])],[CAM])

    def test_flat_uv_disk(self):
        result=simplify(VERTS,FAN,.01,.05)
        self.assertEqual(len(result['indices']),6)
        self.assertEqual(boundary(np.reshape(result['indices'],(-1,3))),boundary(np.reshape(FAN,(-1,3))))
        self.assertEqual(result['bound'],[0.,0.])

    def test_fold_seam_and_displacement(self):
        for axis in (2,3,5):
            v=np.array(VERTS,dtype=float)
            v[0,axis]+=1.
            self.assertEqual(simplify(v,FAN,.01,.05)['indices'],FAN)
        self.assertEqual(simplify(VERTS+[VERTS[0]],FAN,.01,.05)['indices'],FAN)
        self.assertEqual(simplify(VERTS,[1,2,3,1,3,4],.01,.05)['indices'],[1,2,3,1,3,4])

    def test_invalid(self):
        with self.assertRaises(ValueError):simplify(VERTS,FAN+[0,1,2],.01,.05)
        with self.assertRaises(ValueError):simplify(VERTS,FAN,0.,.05)
        with self.assertRaises(ValueError):unpack_scene(b'not a scene')

if __name__=='__main__':
    unittest.main()
