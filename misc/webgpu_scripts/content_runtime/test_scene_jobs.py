"""Build-time layout and optional transport tests. Uses the same v4 pack fixture as test_layout."""
import json
from pathlib import Path
import tempfile
import unittest
from scene_jobs import jobs
from test_layout import pack
from encode_delivery import prepare, sha

class SceneCases(unittest.TestCase):
    def setUp(self):
        self.root=pack({'shared.ctex': b'12'})
        self.members={
            'item.jpg.import': b'[remap]\ntype="CompressedTexture2D"\npath.etc2="res://shared.ctex"\n',
            'view.tscn.remap': b'[remap]\npath="res://scene.scn"\n',
            'scene.scn': b'scene',
            'light.lmbake': b'xyz'
        }

    def test_order_and_sizes(self):
        result=jobs(pack(self.members), self.root, 'view.tscn', ['light.lmbake'])
        self.assertEqual(result,[['res://item.jpg',2],['res://light.lmbake',3],['res://view.tscn',5]])

    def test_missing_dependency(self):
        with self.assertRaises(ValueError):
            jobs(pack(self.members), b'', 'view.tscn')

    def test_duplicates(self):
        with self.assertRaises(ValueError):
            jobs(pack(self.members), self.root, 'view.tscn',['view.tscn'])

    def test_bad_order_paths(self):
        with self.assertRaises(ValueError):
            jobs(pack(self.members), self.root, '../view.tscn')

    def test_codec(self):
        import brotli
        with tempfile.TemporaryDirectory() as root:
            root=Path(root)
            web=root/'web'
            web.mkdir()
            payload=bytes(50000)
            for path in ('data.pck','data.pck.gz','data.pck.br','data.zip'):
                (web/path).write_bytes(payload)
            index=prepare(web,root/'br')
            self.assertEqual(list(index),['data.pck'])
            self.assertEqual(index,json.loads((root/'br/representations.json').read_bytes()))
            row=index['data.pck']
            self.assertEqual(row['sha256'],sha(payload))
            self.assertEqual(brotli.decompress((root/'br'/(row['br']+'.br')).read_bytes()),payload)
            with self.assertRaises(ValueError):
                prepare(web,root/'br')
            with self.assertRaises(ValueError):
                prepare(web,web/'nested')

if __name__=='__main__':unittest.main()
