#!/usr/bin/env python3
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('builder', Path(__file__).with_name('build-stream-world.py'))
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)

SCENE = '''[gd_scene format=4]

[ext_resource type="Texture2D" path="res://paint.png" id="tex"]

[sub_resource type="StandardMaterial3D" id="mat"]
albedo_texture = ExtResource("tex")
roughness = 0.37

[sub_resource type="BoxMesh" id="mesh"]
size = Vector3(1, 2, 3)
material = SubResource("mat")

[node name="Area" type="Node3D"]

'''


class BuilderTest(unittest.TestCase):
    def fixture(self, root, suffix=''):
        scene = SCENE + ''.join(f'[node name="Box{i}" type="MeshInstance3D" parent="."]\ntransform = Transform3D(1,0,0,0,1,0,0,0,1,0,0,{-i*10})\nmesh = SubResource("mesh")\n\n' for i in range(8)) + suffix
        (root/'area.tscn').write_text(scene)
        return {'application':'fixture','max_unit_nodes':4,'areas':{'area':{'scene':'res://area.tscn','bounds':[[-10,-10,-90],[10,10,10]],'private_resources':['paint.png']}}}

    def test_nodes_properties_shared_identity_and_dependencies(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary);plan=self.fixture(root)
            before=(root/'area.tscn').read_bytes()
            result=builder.build(root,plan,'generated')
            self.assertEqual((root/'area.tscn').read_bytes(),before)
            self.assertEqual(result['original_nodes'],8)
            self.assertLessEqual(result['max_unit_nodes'],4)
            world=json.loads((root/'generated/world.json').read_text())
            self.assertEqual(sum(c['nodes'] for c in world['cells'].values()),8)
            self.assertTrue(all('area_asset_00' in c['dependencies'] for c in world['cells'].values()))
            resources=list((root/'generated/area/resources').glob('*.tres'))
            self.assertEqual(len(resources),2,'shared mesh/material must be externalized once')
            self.assertIn('roughness = 0.37',(root/'generated/area/resources/mat.tres').read_text())
            with self.assertRaises(ValueError):builder.build(root,plan,'generated')

    def test_cross_unit_path_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary);plan=self.fixture(root,'[node name="Follower" type="Node3D" parent="."]\nnode = NodePath("../Box0")\n')
            with self.assertRaisesRegex(ValueError,'Cross-unit'):builder.build(root,plan,'generated')

    def test_oversize_atomic_tree_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary);plan=self.fixture(root)
            with (root/'area.tscn').open('a') as file:
                for i in range(5):file.write(f'[node name="Child{i}" type="Node3D" parent="Box0"]\n\n')
            with self.assertRaisesRegex(ValueError,'Atomic subtree'):builder.build(root,plan,'generated')

    def test_unsafe_or_local_resources_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary);plan=self.fixture(root)
            with self.assertRaises(ValueError):builder.build(root,plan,'../outside')
            source=root/'area.tscn';source.write_text(source.read_text().replace('roughness = 0.37','resource_local_to_scene = true'))
            with self.assertRaisesRegex(ValueError,'local-to-scene'):builder.build(root,plan,'generated')


if __name__=='__main__':unittest.main()
