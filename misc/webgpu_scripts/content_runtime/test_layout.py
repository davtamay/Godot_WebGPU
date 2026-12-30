import unittest
from defer_pck import *
from alias_zone import reuse

def pack(rows):
    t=bytearray(struct.pack('<4sIIIIII',b'GDPC',4,4,9,0,2,0))
    t.extend(bytes(104-len(t)))
    t.extend(struct.pack('<I',len(rows)))
    chunks={}
    body=bytearray()
    for k,val in rows.items():
        if val not in chunks:
            chunks[val]=len(body)
            body.extend(val)
            body.extend(bytes(-len(body)%16))
        name=k.encode();name+=bytes(-len(name)%4)
        t+=struct.pack('<I',len(name))+name+struct.pack('<QQ16sI',chunks[val],len(val),hashlib.md5(val).digest(),0)
    t+=bytes(-len(t)%16)
    struct.pack_into('<QQ',t,24,len(t),104)
    return bytes(t+body)

class Cases(unittest.TestCase):
    def setUp(self):
        self.game=pack({'late':b'delayed','shared':b'shared','early':b'boot','also':b'shared'})
        self.tex=b'GST2'+bytes(91)
        self.core=pack({'.godot/imported/core.ctex':self.tex})
        self.rec=b'[remap]\ntype="CompressedTexture2D"\npath.etc2="res://.godot/imported/extra.ctex"\n'
        self.zone=pack({'.godot/imported/extra.ctex':self.tex,'extra.jpg.import':self.rec,'scene.tscn':b'scene'})

    def test_reorder_alias(self):
        result,m=layout(self.game,['late','shared'])
        _,r=directory(result)
        self.assertEqual(r['shared'][1],r['also'][1])
        self.assertLess(r['shared'][1],m['mainPackScene'])
        self.assertEqual(r['late'][1],m['mainPackScene'])
        self.assertEqual(m['verifiedSceneBytes'],len(result))
        self.assertEqual(m['mainPackParts'],[sha(result)])

    def test_bad_hash(self):
        game=bytearray(self.game);game[directory(self.game)[1]['early'][1]]^=1
        with self.assertRaisesRegex(ValueError,'checksum'): layout(bytes(game),['late'])

    def test_unsupported(self):
        for game in [self.game[:70],self.game[:20]+bytes(4)+self.game[24:],b'not a PCK']:
            with self.assertRaises(ValueError): layout(game,['late'])
        for names in [['invalid'],[],['shared']]:
            with self.assertRaises(ValueError):layout(self.game,names)

    def test_zone_exact(self):
        zone,r=reuse(self.core,self.zone,len(self.core))
        self.assertEqual(r['aliases'][0]['paths'],['res://extra.jpg'])
        self.assertNotIn('.godot/imported/extra.ctex',directory(zone)[1])
        self.assertIn(b'path.etc2="res://.godot/imported/core.ctex"',zone)
        self.assertIn('scene.tscn',directory(zone)[1])

    def test_not_resident(self):
        self.assertEqual(reuse(self.core,self.zone,1)[0],self.zone)

    def test_different_bytes(self):
        other=pack({'.godot/imported/core.ctex':self.tex[:-1]+b'b'})
        self.assertEqual(reuse(other,self.zone,len(other))[0],self.zone)

    def test_collision(self):
        other=pack({'.godot/imported/extra.ctex':self.tex})
        with self.assertRaisesRegex(ValueError,'collision'):reuse(other,self.zone,len(other))

    def test_no_redirect(self):
        incomplete=pack({'.godot/imported/extra.ctex':self.tex})
        self.assertEqual(reuse(self.core,incomplete,len(self.core))[0],incomplete)

    def test_bad_type(self):
        other=pack({'.godot/imported/extra.ctex':self.tex,'extra.jpg.import':self.rec.replace(b'CompressedTexture2D',b'Texture3D')})
        with self.assertRaisesRegex(ValueError,'Unexpected type'):reuse(self.core,other,len(self.core))

if __name__=='__main__':unittest.main()
