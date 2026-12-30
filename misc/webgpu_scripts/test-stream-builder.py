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

    def test_profiled_batches_only_split_between_atomic_roots(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            plan = self.fixture(root, '[node name="Child" type="Node3D" parent="Box3"]\n')
            plan['settings'] = dict(admission_mode='combined', upload_budget_bytes=100, max_wait_frames=5)
            area = plan['areas']['area']
            area['cell_size'] = 1000
            area['upload_bytes_by_root'] = {f'Box{i}': cost for i, cost in enumerate([0, 40, 60, 110, 20, 50, 40])}
            builder.build(root, plan, 'generated')
            world = json.loads((root/'generated/world.json').read_text())
            report = json.loads((root/'generated/provenance.json').read_text())['admission']
            self.assertEqual(report['mode'], 'combined')
            self.assertEqual(len(report['oversized']), 1)
            self.assertEqual(len(report['unknown']), 1)
            cells = world['cells']
            oversized = cells[report['oversized'][0]]
            self.assertEqual(oversized['paths'], ['Box3', 'Box3/Child'])
            self.assertEqual(oversized['upload_bytes'], 110)
            self.assertEqual(cells[report['unknown'][0]]['paths'], ['Box7'])
            self.assertNotIn('upload_bytes', cells[report['unknown'][0]])
            self.assertTrue(any(c['paths'] == ['Box1', 'Box2'] and c['upload_bytes'] == 100 for c in cells.values()))
            self.assertEqual(sum(len(c['paths']) for c in cells.values()), 9)
            self.assertEqual(sum(c.get('upload_bytes', 0) for c in cells.values()), 320)
            self.assertNotIn('upload_bytes_by_root', world['areas']['area'])
            self.assertEqual(world['settings'], plan['settings'])
            for mode in ('time','bytes'):
                plan['settings']['admission_mode'] = mode
                builder.build(root, plan, mode)
                other = json.loads((root/mode/'world.json').read_text())['cells']
                for key in cells:
                    self.assertEqual(cells[key]['paths'], other[key]['paths'])
                    self.assertEqual(cells[key].get('upload_bytes'), other[key].get('upload_bytes'))

    def test_invalid_admission_configuration_rejected_before_writes(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            plan = self.fixture(root)
            for settings in (dict(admission_mode='unknown'), dict(admission_mode='bytes'),
                             dict(upload_budget_bytes=0), dict(upload_budget_bytes=True),
                             dict(max_wait_frames=1.5), dict(max_wait_frames=601)):
                plan['settings'] = settings
                with self.assertRaises(ValueError): builder.build(root, plan, 'generated')
            plan['settings'] = dict(admission_mode='time')
            for hints in ({'Missing': 1}, {'Box0': -5}, {'Box0': True}, {'Box0': 2**32+1}):
                plan['areas']['area']['upload_bytes_by_root'] = hints
                with self.assertRaises(ValueError): builder.build(root, plan, 'generated')
            self.assertFalse((root/'generated').exists())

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
