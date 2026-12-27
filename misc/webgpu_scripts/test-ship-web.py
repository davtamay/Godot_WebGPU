import argparse
import ast
import importlib.util
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

spec = importlib.util.spec_from_file_location('ship', Path(__file__).with_name('ship-web.py'))
ship = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ship)

COMMIT = '0123456789abcdef0123456789abcdef01234567'
PRESETS = ('[preset.0]\n\nname="Other"\nplatform="Web"\n\n[preset.0.options]\n\nvariant/thread_support=true\n\n'
           '[preset.1]\n\nname="Web"\nplatform="Web"\n\n[preset.1.options]\n\nvariant/thread_support=false\nprogressive_web_app/enabled=true\nfast_start/enabled=true\n')


def template(path, commit=COMMIT):
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, 'w') as archive:
        archive.writestr('godot.wasm', b'\0asm ' + b'f' * 40 + b' ' + commit.encode())
    return path


class Ship(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.project, self.editor = self.root / 'game', self.root / 'tools/godot'
        self.project.mkdir()
        self.editor.parent.mkdir()
        for name in ('godot', 'tint-trim', 'spirv-opt', 'tint-trim.exe', 'spirv-opt.exe'):
            (self.editor.parent / name).touch()
        (self.project / 'project.godot').write_text('[rendering]\nrenderer/rendering_method="mobile"\n')
        (self.project / 'export_presets.cfg').write_text(PRESETS)
        (self.root / 'routes.json').write_text(json.dumps([{'name': 'all', 'actions': [{'type': 'screenshot', 'name': 'one'}]}]))
        patch = mock.patch.object(ship.subprocess, 'check_output', lambda *a, **k: 'Vulkan\n4.9.dev.custom_build.012345678\n')
        patch.start()
        self.addCleanup(patch.stop)
        patch = mock.patch.dict(ship.os.environ)
        patch.start()
        self.addCleanup(patch.stop)
        ship.os.environ.pop('GODOT_WEBGPU_TRIM_TOOLS', None)

    def release(self, **options):
        values = {'project': self.project, 'routes': self.root / 'routes.json', 'editor': self.editor, 'output': self.root / 'out', 'template': None,
                  'preset': 'Web', 'pwa': False, 'engine': 'profiled', **options}
        return ship.Release(argparse.Namespace(**values))

    def test_finds_the_template_of_the_editor(self):
        template(self.editor.parent / 'editor_data/export_templates/4.9.dev/web_release.zip')
        wanted = template(self.editor.parent / 'editor_data/export_templates/4.9.dev/web_nothreads_release.zip')
        template(self.editor.parent / 'godot.web.template_release.wasm32.nothreads.zip', 'e' * 40)
        release = self.release()
        release.prepare()
        self.assertEqual((release.full, release.engine, release.threads, release.pwa), (wanted.resolve(), COMMIT, 'no', True))
        self.assertIn('Fast Start', release.report['notes'][0])
        with self.assertRaisesRegex(ship.Refused, 'No release template'):
            self.release(template=template(self.root / 'other.zip', 'e' * 40)).prepare()

    def test_refuses_before_any_work(self):
        full = template(self.root / 'full.zip')
        (self.editor.parent / 'spirv-opt').unlink()
        (self.editor.parent / 'spirv-opt.exe').unlink()
        with self.assertRaisesRegex(ship.Refused, 'spirv-opt must be'):
            self.release(template=full).prepare()
        (self.root / 'routes.json').write_text('[{"name": "all"}]')
        with self.assertRaisesRegex(ship.Refused, 'screenshot'):
            self.release(template=full).prepare()

    def test_names_every_missing_package(self):
        with mock.patch.object(ship.importlib.util, 'find_spec', lambda name: None), self.assertRaisesRegex(ship.Refused, 'pip install pillow brotli zstandard'):
            self.release(template=template(self.root / 'full.zip')).prepare()

    def test_knows_the_packages_its_scripts_import(self):
        # Follows the scripts by the names of their files, as they start and load each other.
        waiting, seen, packages = ['ship-web.py'], set(), set()
        while waiting:
            name = waiting.pop()
            if name in seen:
                continue
            seen.add(name)
            source = (ship.HERE / name).read_text(encoding='utf-8')
            waiting += [f for f in re.findall(r'[\w-]+\.(?:py|sh)\b', source) if (ship.HERE / f).is_file() and not f.startswith(('test-', 'ship-web-smoke'))]
            if not name.endswith('.py'):
                continue
            for node in ast.walk(ast.parse(source)):
                modules = [a.name for a in node.names] if isinstance(node, ast.Import) else [node.module] if isinstance(node, ast.ImportFrom) and node.module else []
                for module in (m.partition('.')[0] for m in modules):
                    if (ship.HERE / (module + '.py')).is_file():
                        waiting.append(module + '.py')
                    elif module not in sys.stdlib_module_names:
                        packages.add(module)
        self.assertLessEqual({'prepare-startup.py', 'shader_dictionary.py', 'profile_helper.py', 'compare-pictures.py'}, seen)
        self.assertEqual(packages, set(ship.PACKAGES))
        guide = (ship.HERE.parents[1] / 'docs/webgpu-shipping.md').read_text(encoding='utf-8')
        self.assertEqual(set(re.search(r'`pip install ([^`]+)`', guide)[1].split()), set(ship.PACKAGES.values()))

    def test_untrimmed_shaders_are_refused(self):
        self.assertIn('8 of 9', ship.check_trimmed('x\nWebGPU: trimmed 8 of 9 recorded shaders to what the game uses, 361 to 56 KB.\n'))
        with self.assertRaises(ship.Refused):
            ship.check_trimmed('The recorded shaders are exported with all their code')

    def test_last_error(self):
        thrown = ('file:///x/capture-startup.mjs:120\n            throw error;\n            ^\n\nError: The page reported 9 different errors, first: '
                  'WARNING: Attempting to fallback to the Mobile renderer.\n    at file:///x/capture-startup.mjs:99:9\n\nNode.js v22.24.0\n')
        self.assertIn('first: WARNING: Attempting', ship.last_error(thrown, 1))
        self.assertIn('memory', ship.last_error('', -9))
        self.assertEqual(ship.last_error('', 1), 'no output')

    def test_error_of_a_step(self):
        for number, (name, text) in enumerate({'record': 'PASS: record', 'verify': 'Error: Route "race" took longer than 9 s\n    at x.mjs:1\n'}.items()):
            (self.root / f'{name}.log').write_text(text)
            ship.os.utime(self.root / f'{name}.log', (number, number))
        failed = "    raise CalledProcessError(retcode)\nsubprocess.CalledProcessError: Command '['node']' "
        self.assertEqual(ship.step_error(self.root, failed + 'returned non-zero exit status 1.'), 'verify: Error: Route "race" took longer than 9 s')
        self.assertIn('memory', ship.step_error(self.root, failed + 'died with <Signals.SIGKILL: 9>.'))
        problem = 'ValueError: Export diagnostics failed, prepare-export.log: ERROR: Condition "_ptr != nullptr" is true.'
        self.assertEqual(ship.step_error(self.root, 'Traceback:\n' + problem + '\n'), problem)

    def test_keep_file(self):
        self.assertEqual(ship.keep_file('# ours\nDecal # for the floor', ['Decal', 'FogVolume']), '# ours\nDecal # for the floor\nFogVolume\n')
        self.assertEqual(ship.keep_file('', ['Decal']), '\nDecal\n')

    def test_weights_are_remembered(self):
        import brotli
        (self.root / 'game.wasm').write_bytes(b'engine' * 99)
        (self.root / 'game.js').write_bytes(b'x' * 50)
        (self.root / 'game.js.br').write_bytes(b'123')
        notes = self.root / 'cache/sizes.json'
        first = ship.weigh(self.root, {'game.wasm', 'game.js', 'missing'}, notes)
        self.assertEqual(first, {'game.js': 3, 'game.wasm': len(brotli.compress(b'engine' * 99))})
        with mock.patch.object(brotli, 'compress', side_effect=AssertionError):
            self.assertEqual(ship.weigh(self.root, {'game.wasm', 'game.js'}, notes), first)

    def test_requested_files(self):
        self.assertEqual(ship.requested([{'resources': [{'name': 'game.wasm'}, {'name': 'game.pck.gz'}]}]), {'game.html', 'game.wasm', 'game.pck'})
        # With threads a worker downloads the pack, and the page's list does not have it.
        self.assertEqual(ship.requested([{'resources': [{'name': 'game.wasm'}], 'startup': {'downloads': [{'file': 'game.pck'}]}}, {'resources': [], 'startup': None}]),
                         {'game.html', 'game.wasm', 'game.pck'})

    def test_computed_names_are_safe_with_the_full_engine(self):
        def found():
            return {'failures': ['res://a.gd: x\n    can create a class that the project does not name', 'res://b.tscn: no route shows this scene'], 'keep_classes': []}
        for engine, expected in (('full', 1), ('profiled', 2)):
            release = self.release(engine=engine)
            release.reference, release.routes, release.stage_dir = [[], []], {}, self.project
            with mock.patch.object(ship.coverage, 'check', lambda *a: found()), self.assertRaisesRegex(ship.Refused, 'b.tscn') as error:
                release.check_coverage()
            self.assertEqual(str(error.exception).count('\n- '), expected)

    def test_refuses_pictures_that_prove_nothing(self):
        from PIL import Image
        release = self.release()
        for name, colour in (('first', (0, 0, 0)), ('second', (0, 0, 0))):
            (release.output / 'reference' / name).mkdir(parents=True)
            Image.new('RGB', (64, 36), colour).save(release.output / 'reference' / name / 'menu.png')
        with self.assertRaisesRegex(ship.Refused, 'prove nothing:\n- menu: the full build shows one colour only'):
            release.check_reference()
        ship.write_report(self.root / 'report.md', {'project': '/x/game', 'status': 'failed', 'reason': 'why', 'seconds': {}, 'pictures': release.report['pictures']})
        self.assertIn('| menu | - | 0.0% | the full build shows one colour only |', (self.root / 'report.md').read_text())

    def shipped(self, **replaced):
        """A release whose long steps are replaced; each one that ran is listed."""
        ran = []
        release = self.release(template=template(self.root / 'full.zip'))
        release.report['coverage'] = {'scenes': {'shown': 1, 'exported': 1, 'unvisited': {}}, 'creates': {}, 'warnings': []}
        for name in ('export_full', 'play_full', 'check_reference', 'check_coverage', 'detect', 'template', 'prepare_startup', 'compare', 'measure'):
            def step(*_, name=name):
                ran.append(name)
                if name == 'prepare_startup':
                    (release.output / 'prepare/export').mkdir(parents=True)
                replaced.get(name, lambda: None)()
            setattr(release, name, step)
        return release, ran

    def test_full_engine_under_a_profile_is_refused(self):
        full = template(self.root / 'full.zip')
        release = self.release(template_from='auto', source=None, repository=None, cache=None)
        release.full, release.engine, release.threads = full, COMMIT, 'no'
        for commit, refused in ((COMMIT, True), ('01234567', False)):
            found = {'path': template(self.root / 'cache/template.zip', commit), 'key': 'k', 'from': 'cache'}
            with mock.patch.object(ship.templates, 'get', lambda *a: found):
                if refused:
                    with self.assertRaisesRegex(ship.Refused, 'leaves nothing out'):
                        release.template({})
                else:
                    self.assertEqual(release.template({}), found['path'])

    def test_letters_the_console_does_not_have(self):
        western = {**ship.os.environ, 'PYTHONIOENCODING': 'cp1252'}
        code = '''
import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('ship', sys.argv[1])
ship = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ship)
def passes(release):
    release.output.mkdir()
    assert release.run([sys.executable, '-c', 'print(chr(0x732b))'], 'child.log') == (0, chr(0x732b) + chr(10))
    release.report.update(status='passed')
ship.Release.ship = passes
sys.argv = ['ship-web.py', '--project', sys.argv[2], '--routes', 'r', '--editor', sys.argv[2], '--output', sys.argv[3]]
ship.main()
'''
        project = self.root / 'größe 猫'
        project.mkdir()
        done = subprocess.run([sys.executable, '-c', code, str(ship.HERE / 'ship-web.py'), str(project), str(self.root / 'aus 猫')],
                              env=western, capture_output=True, text=True, encoding='cp1252')
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn('größe \\u732b: fit to ship', done.stdout)

    def test_no_export_unless_everything_passed(self):
        release, ran = self.shipped()
        release.ship()
        self.assertTrue((release.output / 'export').is_dir())
        self.assertEqual((release.report['status'], len(ran)), ('passed', 9))

        def refuse():
            raise ship.Refused('no')
        for name, steps in (('check_reference', 3), ('check_coverage', 4), ('compare', 8)):
            ship.shutil.rmtree(self.root / 'out')
            release, ran = self.shipped(**{name: refuse})
            with self.assertRaises(ship.Refused):
                release.ship()
            self.assertFalse((release.output / 'export').exists())
            self.assertEqual(len(ran), steps)

        ship.shutil.rmtree(self.root / 'out')
        release, ran = self.shipped(measure=lambda: (self.project / 'new.gd').touch())
        with self.assertRaisesRegex(ship.Refused, 'changed meanwhile'):
            release.ship()
        self.assertFalse((release.output / 'export').exists())

    def test_report(self):
        report = {'project': '/x/game', 'status': 'passed', 'seconds': {'Copy': 1.2}, 'gpu': 'test', 'trimmed': 'trimmed 8 of 9',
                  'download': {'full': {'game.wasm': 7280000}, 'shipped': {'game.wasm': 5210000, 'game.pipelines.pack': 40000}},
                  'first_picture': {'all': [2000, 1000]}, 'pictures': {'menu': {'different': 0.0001, 'moving': 0, 'passed': True}, 'end': {'passed': False, 'reason': 'sizes'}},
                  'coverage': {'scenes': {'shown': 1, 'exported': 2, 'unvisited': {'res://credits.tscn': 'only text'}}, 'creates': {'res://a.gd: x': ['Decal']}, 'warnings': []},
                  'template': {'from': 'cached', 'key': 'a' * 64}, 'warnings': [{'text': 'USER WARNING: Low\nbattery', 'count': 3}]}
        ship.write_report(self.root / 'report.md', report)
        text = (self.root / 'report.md').read_text()
        for part in ('5.21 MB', '-27.9%', 'only text', 'Decal', '0.010%', '| sizes |', '2.0 s | 1.0 s', 'cached', '- USER WARNING: Low battery (3 times)'):
            self.assertIn(part, text)
        ship.write_report(self.root / 'report.md', {'project': '/x/game', 'status': 'failed', 'reason': 'why', 'seconds': {}})
        self.assertIn('REFUSED\n\nwhy', (self.root / 'report.md').read_text())


if __name__ == '__main__':
    unittest.main()
