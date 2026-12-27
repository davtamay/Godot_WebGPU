import copy
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('startup', Path(__file__).with_name('prepare-startup.py'))
startup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(startup)
ENGINE = '1' * 40


def recording(swap=False):
    modules = ['shader A', 'shader B']
    if swap:
        modules.reverse()
    body = {'modules': modules, 'bgls': [[{'binding': 0, 'visibility': 4, 'buffer': {'type': 'storage'}}]],
            'pls': [[{'g': 0}]], 'pipelines': [{'kind': 'compute', 'desc': {
                'layout': {'p': 0}, 'compute': {'module': {'m': int(swap)}, 'constants': {'m': 7, 'p': 3, 'g': 8}}}}]}
    header = {'version': 1, 'engine': ENGINE, 'features': ['shader-f16'], 'canvas': 'bgra8unorm'}
    return {'pack': json.dumps(header) + '\n' + json.dumps(body), 'keys': '# engine ' + ENGINE + '\n0123 abcd 00000001\nstandby:4567\n'}


class Workflow(unittest.TestCase):
    def test_content_export_declarations_preserve_other_presets(self):
        text='[preset.0]\nname="Web"\nplatform="Web"\ninclude_filter="keep.txt"\nexclude_filter="tools/*"\n[preset.0.options]\ncompression/mode=0\n'
        content={'include_runtime':['generated/world.json'],'source_only':['zones/source.tscn']}
        changed=startup.preset_options(text,'Web',{},include_keys=True,content=content)
        self.assertIn('include_filter="keep.txt,webgpu_pipelines.keys,generated/world.json"',changed)
        self.assertIn('exclude_filter="tools/*,zones/source.tscn"',changed)
        self.assertEqual(changed,startup.preset_options(changed,'Web',{},include_keys=True,content=content))
        for path in ['../escape','C:/file','*','safe,other']:
            with self.assertRaises(ValueError):startup.preset_options(text,'Web',{},content={'source_only':[path]})

    def test_bake_renderer_matches_web(self):
        self.assertEqual(startup.rendering_method('[rendering]\nrenderer/rendering_method="forward_plus"\nrenderer/rendering_method.web="mobile"\n'), 'mobile')
        self.assertEqual(startup.rendering_method('[rendering]\nrenderer/rendering_method="mobile"\n'), 'mobile')
        self.assertEqual(startup.rendering_method('config_version=5\n'), 'forward_plus')
        with self.assertRaises(ValueError):
            startup.rendering_method('[rendering]\nrenderer/rendering_method.web="gl_compatibility"\n')

    def test_early_start(self):
        self.assertTrue(startup.starts_early('const GODOT_CONFIG = {"mainPackScene":9,"mainPackStart":4096};'))
        self.assertFalse(startup.starts_early('const GODOT_CONFIG = {"mainPackScene":0,"mainPackStart":0};'))
        self.assertFalse(startup.starts_early('const GODOT_CONFIG = {};'))

    def test_invalid_profiles(self):
        for profile in [[], [{'name': 'same'}, {'name': 'same'}], [{'name': 'x', 'actions': [{'type': 'eval'}]}],
                        [{'name': 'x', 'actions': [{'type': 'tap', 'x': 1, 'y': 2}]}],
                        [{'name': 'x', 'actions': [{'type': 'screenshot'}]}],
                        [{'name': 'x', 'actions': [{'type': 'screenshot', 'name': '../x'}]}],
                        [{'name': n, 'actions': [{'type': 'screenshot', 'name': 'same'}]} for n in 'xy']]:
            with self.assertRaises(ValueError):
                startup.validate_profile(profile)
        startup.validate_profile([{'name': 'x', 'touch': True, 'actions': [{'type': 'tap', 'x': 1, 'y': 2}, {'type': 'screenshot', 'name': 'menu'}]}])

    def test_export_problems(self):
        bus = '\x1b[1mERROR: Error opening D-Bus connection: none\x1b[0m\n   at: read_setting (platform/linuxbsd/freedesktop_portal_desktop.cpp:131)\n'
        self.assertIsNone(startup.export_problem('Exporting\n' + bus + 'Done\n'))
        for line in ['ERROR: Cannot open file.\n   at: open (core/io/file_access.cpp:1)', 'ERROR: No source', '  SCRIPT ERROR: x', 'excluding shader \'X\'']:
            self.assertEqual(startup.export_problem(bus + line + '\n' + bus), line.split('\n')[0])

    def test_semantic_merge(self):
        merged = startup.merge_recordings([recording(), recording(True)], ENGINE)
        body = json.loads(merged['pack'].split('\n')[1])
        self.assertEqual(len(body['pipelines']), 1)
        self.assertEqual(body['pipelines'][0]['desc']['compute']['constants'], {'m': 7, 'p': 3, 'g': 8})
        self.assertEqual(merged['keys'].count('0123'), 1)
        self.assertEqual(merged['keys'].count('standby:4567'), 1)
        self.assertEqual(startup.merge_recordings([merged, merged], ENGINE), merged)

    def test_reject_incompatible_and_broken(self):
        original = recording()
        for key, value in [('engine', '2' * 40), ('version', 2), ('canvas', 'rgba8unorm'), ('features', [])]:
            broken = copy.deepcopy(original)
            header, body = broken['pack'].split('\n')
            header = json.loads(header)
            header[key] = value
            broken['pack'] = json.dumps(header) + '\n' + body
            with self.assertRaises(ValueError):
                startup.merge_recordings([original, broken], ENGINE)
        for reference in [-1, 2, True, '0']:
            broken = copy.deepcopy(original)
            header, body = broken['pack'].split('\n')
            body = json.loads(body)
            body['pipelines'][0]['desc']['compute']['module']['m'] = reference
            broken['pack'] = header + '\n' + json.dumps(body)
            with self.assertRaises(ValueError):
                startup.merge_recordings([broken], ENGINE)
        broken = copy.deepcopy(original)
        broken['keys'] = '# engine ' + '2' * 40 + '\n0123\n'
        with self.assertRaises(ValueError):
            startup.merge_recordings([broken], ENGINE)
        with self.assertRaises(ValueError):
            startup.merge_recordings([], ENGINE)
        broken = copy.deepcopy(original)
        broken['keys'] = '# engine ' + ENGINE + '\n0123 wrong description\n'
        with self.assertRaises(ValueError):
            startup.merge_recordings([broken], ENGINE)

    def test_preset_isolation(self):
        text = '[preset.0]\nname="Native"\nplatform="Windows Desktop"\n[preset.0.options]\nx=true\n[preset.1]\nname="Web"\nplatform="Web"\n[preset.1.options]\ncompression/mode=0\nother=true\n'
        changed = startup.preset_options(text, 'Web', {'compression/mode': 2, 'progressive_web_app/enabled': True})
        self.assertEqual(text.split('[preset.1.options]')[0], changed.split('[preset.1.options]')[0])
        self.assertIn('compression/mode=2\nother=true', changed)
        self.assertIn('progressive_web_app/enabled=true', changed)
        with_keys = startup.preset_options(text, 'Web', {}, include_keys=True)
        self.assertIn('include_filter="webgpu_pipelines.keys"', with_keys)
        self.assertEqual(startup.preset_options(with_keys, 'Web', {}, include_keys=True), with_keys)
        self.assertEqual(text.split('[preset.1]')[0], with_keys.split('[preset.1]')[0])
        with self.assertRaises(ValueError):
            startup.preset_options(text, 'Native', {})

    def test_source_inventory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'game.gd').write_text('original')
            (root / '.godot').mkdir()
            (root / '.godot' / 'cache').write_text('ignored')
            before = startup.inventory(root)
            self.assertEqual(set(before), {'game.gd'})
            (root / 'game.gd').write_text('changed')
            self.assertNotEqual(startup.inventory(root), before)


if __name__ == '__main__':
    unittest.main()
