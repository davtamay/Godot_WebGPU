import importlib.util
from pathlib import Path
import struct
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('coverage', Path(__file__).with_name('route-coverage.py'))
coverage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(coverage)

ROUTE = [{'name': 'all'}]
MENU = '[gd_scene format=3]\n\n[node name="Menu" type="Control"]\n'
BASE = '[gd_scene format=3]\n\n[node name="Enemy" type="Node3D"]\n'
BOSS = ('[gd_scene format=3]\n\n[ext_resource type="Script" path="res://boss.gd" id="1_a"]\n'
        '[ext_resource type="PackedScene" uid="uid://x" path="res://enemy.tscn" id="2_b"]\n\n'
        '[node name="Boss" instance=ExtResource("2_b")]\nscript = ExtResource("1_a")\n')
HOLDER = ('[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://enemy.tscn" id="1"]\n\n'
          '[node name="Level" type="Node3D"]\n\n[node name="Enemy" parent="." instance=ExtResource("1")]\n')


def pack(path, files):
    directory, content = b'', b''
    for name, data in files.items():
        encoded = name.encode()
        encoded += b'\0' * (-len(encoded) % 4)
        directory += struct.pack('<I', len(encoded)) + encoded + struct.pack('<QQ', len(content), len(data)) + bytes(20)
        content += data
    start = 112
    head = b'GDPC' + struct.pack('<IIII', 3, 4, 8, 0) + struct.pack('<IQQ', 0, start, start + len(content))
    path.write_bytes(head.ljust(start, b'\0') + content + struct.pack('<I', len(files)) + directory)


class Coverage(unittest.TestCase):
    def check(self, sources, scenes, routes=None, extra=None, loaded=(), classes=('Node3D',)):
        with tempfile.TemporaryDirectory() as folder:
            project = Path(folder)
            files = dict(extra or {})
            for name, text in sources.items():
                (project / name).write_text(text, encoding='utf-8')
                files[name + '.remap' if name.endswith('.tscn') else name] = b''
            pack(project / 'game.pck', files)
            return coverage.check(project / 'game.pck', project, [{'scenes': list(scenes), 'classes': list(classes), 'loaded': list(loaded)}],
                                  routes or ROUTE)

    def test_missed_scene(self):
        report = self.check({'menu.tscn': MENU, 'credits.tscn': MENU}, ['res://menu.tscn'])
        self.assertFalse(report['passed'])
        self.assertEqual(report['failures'], ['res://credits.tscn: no route shows this scene'])
        waived = {'routes': ROUTE, 'unvisited': {'res://credits.tscn': 'only text'}}
        report = self.check({'menu.tscn': MENU, 'credits.tscn': MENU}, ['res://menu.tscn'], waived)
        self.assertTrue(report['passed'])
        self.assertEqual(report['scenes'], {'exported': 2, 'shown': 1, 'unvisited': {'res://credits.tscn': 'only text'}})

    def test_stale_waiver(self):
        for scene in ['res://menu.tscn', 'res://gone.tscn']:
            report = self.check({'menu.tscn': MENU}, ['res://menu.tscn'], {'routes': ROUTE, 'unvisited': {scene: 'was long'}})
            self.assertFalse(report['passed'])

    def test_inherited_scene_covers_its_base(self):
        self.assertTrue(self.check({'enemy.tscn': BASE, 'boss.tscn': BOSS}, ['res://boss.tscn'])['passed'])
        # An instance further down is no base: its own entry counts.
        self.assertFalse(self.check({'enemy.tscn': BASE, 'level.tscn': HOLDER}, ['res://level.tscn'])['passed'])

    def test_imported_scene(self):
        extra = {'car.glb.import': b'[remap]\n\nimporter="scene"\ntype="PackedScene"\n', 'icon.png.import': b'[remap]\ntype="CompressedTexture2D"\n'}
        self.assertEqual(self.check({}, [], extra=extra)['failures'], ['res://car.glb: no route shows this scene'])
        self.assertTrue(self.check({}, ['res://car.glb'], extra=extra)['passed'])

    def test_extension(self):
        self.assertFalse(self.check({}, [], extra={'a.gdextension': b''})['passed'])

    def test_computed_classes(self):
        safe = ['var a = ClassDB.instantiate("Decal")', "ClassDB.instantiate(&'Decal')", 'if ClassDB.class_exists(kind): pass',
                '# ClassDB.instantiate(kind)', 'print("ClassDB.instantiate(kind)")', 'ClassDB.get_inheriters_from_class(kind)',
                'var text := """\nClassDB.instantiate(kind)\n"""', 'file.get_var()', 'if script.source_code == "": pass']
        for line in safe:
            self.assertEqual(coverage.computed_classes(line), [], line)
        for line in ['var a = ClassDB.instantiate(kind)', 'ClassDB.instantiate("GPU" + kind)', 'var make = ClassDB.instantiate', 'var db = ClassDB',
                     'ClassDB.call("instantiate", kind)', 'str_to_var(text)', 'ProjectSettings.load_resource_pack(path)', 'file.get_var(true)',
                     'script.source_code = text', 'JSON.to_native(data, true)']:
            self.assertEqual(coverage.computed_classes('extends Node\n\t' + line + ' # why'), [line + ' # why'])

    def test_creates(self):
        source = {'spawner.gd': 'extends Node\nfunc make(kind):\n\treturn ClassDB.instantiate(kind)\n'}
        report = self.check(source, [])
        self.assertEqual(len(report['failures']), 1)
        self.assertIn('res://spawner.gd: return ClassDB.instantiate(kind)', report['failures'][0])
        listed = {'routes': ROUTE, 'creates': {'res://spawner.gd: return ClassDB.instantiate(kind)': ['Decal']}}
        report = self.check(source, [], listed)
        self.assertTrue(report['passed'])
        self.assertEqual(report['keep_classes'], ['Decal', 'Node3D'])
        self.assertFalse(self.check({}, [], listed)['passed'])
        inside = '[gd_scene format=3]\n\n[sub_resource type="GDScript" id="1"]\nscript/source = "extends Node\nvar a = ClassDB.instantiate(\\"a\\" + b)\n"\n\n[node name="A" type="Node"]\n'
        self.assertIn('res://a.tscn: var a = ClassDB.instantiate("a" + b)', self.check({'a.tscn': inside}, ['res://a.tscn'])['failures'][0])
        self.assertTrue(self.check({'plugin.gd': '@tool\nextends EditorPlugin\nvar db = ClassDB\n'}, [])['passed'])

    def test_unloaded_resource_is_a_note(self):
        report = self.check({'a.tres': '', 'b.tres': ''}, [], loaded=['res://a.tres'])
        self.assertTrue(report['passed'])
        self.assertEqual(report['warnings'], ['res://b.tres: no route loaded it'])

    def test_routes_file(self):
        for value in [[], {'routes': ROUTE, 'ignore': {}}, {'routes': ROUTE, 'unvisited': {'res://a.tscn': ' '}},
                      {'routes': ROUTE, 'creates': {'a': 'Decal'}}, {'routes': ROUTE, 'creates': {'a': ['no class']}}]:
            with self.assertRaises(ValueError):
                coverage.load_routes(value)


if __name__ == '__main__':
    unittest.main()
