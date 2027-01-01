"""CPU-only checks with a synthetic export. No Godot installation needed."""
import json
import tempfile
import unittest
from pathlib import Path
from sync_render_group_counts import bind,sha,setting,verified_counts

class CountBindingTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder=Path(tmp.name)
        self.header={'version':1,'engine':'test'}
        self.pack=json.dumps(self.header).encode()+b'\n{}'
        (self.folder/'index.pipelines.pack').write_bytes(self.pack)
        self.plan={'v':1,'base':sha(self.pack),'groups':{}}
        self.keys={'lobby':'lobbyRows','5':'gardenRows'}
        self.cfg='window.lobbyRows=1;\r\nwindow.gardenRows=7;\r\n'
        for key,n in [('lobby',2),('5',1)]:
            self.group={'v':1,'base':sha(self.pack),'header':self.header,'group':key,
                        'layouts':[[]],'modules':['vs','fs'],'trim':['trim'],
                        'rows':[{'d':{'layout':0,'vertex':{'module':0},'fragment':{'module':1},'case':i},
                                 'stages':{'fragment':{'m':0}}}for i in range(n)]}
            self.publish()
    def publish(self):
        data=json.dumps(self.group).encode()
        self.plan['groups'][self.group['group']]={'sha':sha(data),'bytes':len(data)}
        self.path=self.folder/('group-'+sha(data)+'.json')
        self.path.write_bytes(data)
    def apply(self):
        return bind(self.cfg+'window.__godotRenderGroups='+json.dumps(self.plan)+';\r\n',self.folder,self.keys)
    def test_correct_and_idempotent(self):
        fixed,stats=self.apply()
        self.assertEqual(stats,{'lobby':(1,2),'5':(7,1)})
        self.assertEqual(setting(fixed,'lobbyRows')[1],2)
        self.assertEqual(fixed.count('\r\n'),3)
        self.assertEqual(bind(fixed,self.folder,self.keys)[0],fixed)
    def test_all_groups(self):
        read=lambda k:(self.folder/k).read_bytes()
        self.assertEqual(verified_counts(self.plan,read,self.pack),{'lobby':2,'5':1})
        with self.assertRaises(ValueError):verified_counts(self.plan,read,self.pack+b' ')
        self.group['rows']*=129
        self.publish()
        with self.assertRaises(ValueError):verified_counts(self.plan,read,self.pack)
        self.plan['groups']['5']['sha']='../not-a-group'
        with self.assertRaises(ValueError):verified_counts(self.plan,read,self.pack)

    def test_changed_content(self):
        self.path.write_bytes(b'corrupted')
        with self.assertRaises(ValueError):self.apply()
    def test_bad_group_reference(self):
        self.group['rows'][0]['d']['vertex']['module']=-1
        self.publish()
        with self.assertRaises(ValueError):self.apply()
    def test_stale_base(self):
        self.group['base']='b'*64
        self.publish()
        with self.assertRaises(ValueError):self.apply()
    def test_bad_pack(self):
        (self.folder/'index.pipelines.pack').write_bytes(self.pack+b' ')
        with self.assertRaises(ValueError):self.apply()
    def test_repeated_property(self):
        self.cfg+='window.lobbyRows=2;\n'
        with self.assertRaises(ValueError):self.apply()
    def test_ambiguous_mapping(self):
        self.keys['5']='lobbyRows'
        with self.assertRaises(ValueError):self.apply()
    def test_bad_path(self):
        self.plan['groups']['5']['sha']='../other'
        with self.assertRaises(ValueError):self.apply()
if __name__=='__main__':unittest.main()
