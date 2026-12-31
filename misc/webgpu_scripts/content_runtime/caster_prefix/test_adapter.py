"""No renderer is required for the geometry and registration checks."""
import base64,struct,unittest
from adapter import encode,pack
T=struct.pack('<12f',-1,0,0,3,0,1,0,4,0,0,1,10)
def row(name='Tree0',shadow=1):
 return [name,shadow,2,base64.b64encode(T*2).decode(),.5,0,0,1,2,3,1]
class Test(unittest.TestCase):
 def test_bounding(self):
  a,b,c=encode([row(),row('Tree1',0)])
  self.assertEqual(c,T*2)
  self.assertEqual(len(a),2)
  self.assertEqual(len(b),48)
  for ll,yy,zz,hh,yy2,zz2 in struct.iter_unpack('<6h',b):
   self.assertLess(ll/128,1.5);self.assertGreater(hh/128,3.5)
   self.assertLess(yy/128,2);self.assertGreater(yy2/128,6)
   self.assertLess(zz/128,7);self.assertGreater(zz2/128,13)
 def test_unsupported(self):
  for i,v in [(1,3),(2,0),(3,'broken'),(4,float('nan')),(5,400),(8,-1)]:
   a=row();a[i]=v
   with self.assertRaises(ValueError):encode([a])
  with self.assertRaises(ValueError):encode([row(),row()])
 def test_off(self):
  spec,_,raw=encode([row(),row('Tree1',0)],False)
  self.assertFalse(raw);self.assertEqual(len(spec),1)
 def test_emit(self):
  for s in pack([row()]):self.assertNotIn('@@',s)
if __name__=='__main__':unittest.main()
