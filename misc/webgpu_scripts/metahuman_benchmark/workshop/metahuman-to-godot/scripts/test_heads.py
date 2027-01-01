from heads import *
import tempfile,unittest

UE=Path.home()/'Documents/CoolGuyExport/SKM_CoolGuy_FaceMesh.glb'

class TestHeads(unittest.TestCase):
    def setUp(self):
        self.area=tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parent)
        self.addCleanup(self.area.cleanup)
        self.tmp=Path(self.area.name)
        self.source=self.tmp/'alternate.glb'
        self.out=self.tmp/'overlay'
        self.ue=Glb(UE)
        self.base=Glb(PROJECT/'coolguy.glb')

    def test_reference(self):
        result=convert(PROJECT,UE,None,self.out,'test_actor')
        self.assertTrue(result['identity_geometry'])
        self.assertEqual((self.out/'actors/test_actor/coolguy.glb').read_bytes(),self.base.blob)
        self.assertIn('res://tex/skin_normal.png',(self.out/'actors/test_actor/skin_fast.tres').read_text())
        with self.assertRaises(ValueError): convert(PROJECT,UE,None,self.out,'test_actor')

    def test_shift(self):
        # Artificial geometry control to exercise a distinct head without a second UE export.
        for idx,prim in enumerate(self.ue.face()):
            pt=self.ue.attr(prim,'POSITION')
            pt[:,0]*=1.03
            pt[:,1]+=.118
            pt[:,2]+=.015
        self.ue.save(self.source)
        result=convert(PROJECT,self.source,None,self.out,'test_actor')
        self.assertFalse(result['identity_geometry'])
        self.assertAlmostEqual(result['eye_offset_m'][1],-.118,places=5)
        path=self.out/'actors/test_actor'
        other=Glb(path/'coolguy.glb')
        self.assertEqual(self.base.doc['skins'],other.doc['skins'])
        self.assertEqual(self.base.doc['nodes'],other.doc['nodes'])
        self.assertEqual(self.base.doc['animations'],other.doc['animations'])
        for n,p in self.base.meshes().items():
            self.assertTrue(np.array_equal(self.base.arr(p['indices']),other.arr(p['indices'])))
            for k in p['attributes']:
                before,after=self.base.attr(p,k),other.attr(p,k)
                if k not in ('NORMAL','TANGENT','POSITION') or n in ('Body','Shirt','Shorts'):
                    self.assertTrue(np.array_equal(before,after),[n,k])
                if k=='POSITION' and n in SLOTS:
                    seam=before[:,1]<1.604
                    self.assertTrue(np.array_equal(before[seam],after[seam]))
                    self.assertGreater(np.linalg.norm(before-after),.0001)
        for n in ['Hair','Eyebrows','Mustache']:self.assertGreater(result['changed'][n],0)
        for res in path.glob('*.t*'):
            for dep in re.findall(r'path="res://([^"]+)"',res.read_text()):
                self.assertTrue((self.out/dep).is_file()or(PROJECT/dep).is_file(),dep)

    def test_uv(self):
        self.ue.attr(self.ue.face()[0],'TEXCOORD_0')[0,0]+=.01
        self.ue.save(self.source)
        with self.assertRaisesRegex(ValueError,'UV layout'):convert(PROJECT,self.source,None,self.out,'test_actor')
        self.assertFalse(self.out.exists())

    def test_indices(self):
        a=self.ue.arr(self.ue.face()[1]['indices'])
        a[0]=a[1]
        self.ue.save(self.source)
        with self.assertRaisesRegex(ValueError,'triangle'):convert(PROJECT,self.source,None,self.out,'test_actor')

    def test_paths(self):
        for n in ['../bad','../../tex','bad:a']:
            with self.assertRaises(ValueError):convert(PROJECT,UE,None,self.out,n)
        with self.assertRaisesRegex(ValueError,'outside'):convert(PROJECT,UE,None,PROJECT/'invalid-overlay','invalid')
        with self.assertRaisesRegex(ValueError,'Missing'):convert(PROJECT,UE,self.tmp,self.out,'test_actor')
        self.assertFalse(self.out.exists())

if __name__=='__main__':
    unittest.main()
