import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

spec = importlib.util.spec_from_file_location('template', Path(__file__).with_name('profiled-template.py'))
template = importlib.util.module_from_spec(spec)
spec.loader.exec_module(template)

ENGINE = 'a' * 40
PROFILE = {'type': 'build_profile', 'disabled_classes': ['Decal', 'FogVolume'], 'disabled_build_options': {'disable_xr': True, 'module_csg_enabled': False}}
HOW = {'emscripten': '6.0.12', 'flags': 'platform=web'}


def fill(folder, job, engine=None):
    with zipfile.ZipFile(folder / 'template.zip', 'w') as archive:
        archive.writestr('godot.wasm', b'\0asm' + (engine or job['engine']).encode())
    (folder / 'template.zip.build').write_text(json.dumps(job['profile']))
    (folder / 'template.json').write_text(json.dumps({'key': job['key'], 'threads': job['threads'], 'sha256': template.digest(folder / 'template.zip')}))


class Template(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.cache = Path(temporary.name) / 'cache'
        self.local = mock.Mock(side_effect=lambda folder, job, source, logs: fill(folder, job))
        self.ci = mock.Mock(side_effect=lambda folder, job, repository, ref: fill(folder, job))
        for name, value in (('build_local', self.local), ('build_ci', self.ci)):
            setattr(self, name, getattr(template, name))
            patch = mock.patch.object(template, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        patch = mock.patch.object(template, 'recipe', lambda: HOW)
        self.recipe = template.recipe
        patch.start()
        self.addCleanup(patch.stop)

    def get(self, profile=PROFILE, **options):
        return template.get(profile, ENGINE, 'no', cache=self.cache, repository='o/r', **options)

    def test_key(self):
        same = {'type': 'build_profile', 'disabled_classes': ['FogVolume', 'Decal'], 'disabled_build_options': {'module_csg_enabled': False, 'disable_xr': True}}
        key = template.describe(PROFILE, ENGINE, 'no', HOW)
        self.assertEqual(template.describe(same, ENGINE, 'no', HOW), key)
        others = [template.describe({**PROFILE, 'disabled_classes': ['Decal']}, ENGINE, 'no', HOW),
                  template.describe({**PROFILE, 'disabled_build_options': {}}, ENGINE, 'no', HOW),
                  template.describe(PROFILE, 'b' * 40, 'no', HOW), template.describe(PROFILE, ENGINE, 'yes', HOW),
                  template.describe(PROFILE, ENGINE, 'no', {**HOW, 'emscripten': '6.0.13'}),
                  template.describe(PROFILE, ENGINE, 'no', {**HOW, 'flags': 'platform=web lto=full'})]
        self.assertEqual(len({key, *others}), 7)
        for bad in ({}, {**PROFILE, 'disabled_classes': ['a b']}, {**PROFILE, 'disabled_build_options': {'target=x': True}},
                    {**PROFILE, 'disabled_build_options': {'target': 'editor'}}):
            with self.assertRaises(ValueError):
                template.describe(bad, ENGINE, 'no', HOW)

    def test_recipe_is_readable(self):
        how = self.recipe()
        self.assertRegex(how['emscripten'], r'^\d+\.\d+\.\d+$')
        self.assertIn('webgpu=yes', how['flags'])

    def test_unchanged_profile_builds_nothing(self):
        self.assertEqual(self.get()['from'], 'local')
        again = self.get()
        self.assertEqual(again['from'], 'cache')
        self.assertEqual((self.local.call_count, self.ci.call_count), (1, 0))
        self.assertEqual(sorted(p.name for p in self.cache.iterdir()), [again['key']])
        self.get({**PROFILE, 'disabled_classes': ['Decal']})
        self.assertEqual(self.local.call_count, 2)

    def test_damaged_entry_is_replaced(self):
        path = self.get()['path']
        path.write_bytes(path.read_bytes()[:-9])
        self.assertEqual(self.get()['from'], 'local')
        self.assertEqual(self.get()['from'], 'cache')

    def test_next_provider(self):
        self.local.side_effect = template.Unavailable('no compiler')
        self.assertEqual(self.get()['from'], 'ci')
        with self.assertRaisesRegex(RuntimeError, 'no compiler'):
            self.get({**PROFILE, 'disabled_classes': []}, provider='local')

    def test_failed_build_is_not_hidden(self):
        # Falling back to CI would hide a broken compiler behind a slow success.
        self.local.side_effect = subprocess.CalledProcessError(1, 'bash')
        with self.assertRaises(subprocess.CalledProcessError):
            self.get()
        self.ci.assert_not_called()
        self.assertEqual(list(self.cache.iterdir()), [])

    def test_wrong_template_is_refused(self):
        self.local.side_effect = lambda folder, job, source, logs: fill(folder, job, 'b' * 40)
        with self.assertRaisesRegex(RuntimeError, 'another engine commit'):
            self.get()
        self.assertEqual(list(self.cache.iterdir()), [])

    def test_local_needs_the_very_commit(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder)
            git = lambda *args: subprocess.check_output(['git', '-C', folder, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', *args], text=True)
            git('init', '-q')
            (source / 'main.cpp').write_text('1')
            git('add', '.')
            git('commit', '-qm', 'one')
            job = {**HOW, 'engine': ENGINE, 'threads': 'no', 'profile': PROFILE}
            with self.assertRaisesRegex(template.Unavailable, 'not at the editor'):
                self.build_local(source, job, source, source)
            job['engine'] = git('rev-parse', 'HEAD').strip()
            with mock.patch.object(template, 'emscripten_version', lambda: '1.0.0'):
                with self.assertRaisesRegex(template.Unavailable, '1.0.0 is installed'):
                    self.build_local(source, job, source, source)
            (source / 'main.cpp').write_text('2')
            with self.assertRaisesRegex(template.Unavailable, 'not committed'):
                self.build_local(source, job, source, source)

    def test_one_build_at_a_time(self):
        code = ('import importlib.util, pathlib, sys\n'
                'spec = importlib.util.spec_from_file_location("template", sys.argv[1])\n'
                'template = importlib.util.module_from_spec(spec)\n'
                'spec.loader.exec_module(template)\n'
                'with template.alone(pathlib.Path(sys.argv[2])):\n'
                '    print("in", flush=True)\n')
        with tempfile.TemporaryDirectory() as folder:
            with template.alone(Path(folder)):
                other = subprocess.Popen([sys.executable, '-c', code, template.__file__, folder], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                self.assertIn('Waiting for another build', other.stderr.readline())
                self.assertIsNone(other.poll())
            self.assertEqual(other.communicate(timeout=30)[0], 'in\n')

    def github(self, artifacts, events=None, runs=()):
        """Answers of the GitHub API; `runs` are what each look at the workflow's runs finds."""
        calls, runs = [], list(runs)

        def gh(*args, **options):
            calls.append((args, options))
            path = args[2] if args[0] == '-X' else args[0]
            if path.endswith('/dispatches'):
                return b''
            if '/artifacts?' in path:
                return json.dumps({'artifacts': artifacts() if callable(artifacts) else artifacts}).encode()
            if path.endswith('/zip'):
                data = io.BytesIO()
                with zipfile.ZipFile(data, 'w') as archive:
                    for name in template.FILES:
                        archive.writestr(name, name)
                return data.getvalue()
            if '/workflows/' in path:
                found = runs.pop(0) if len(runs) > 1 else runs[0]
                if found is None:
                    raise subprocess.CalledProcessError(1, 'gh', stderr=b'HTTP 502')
                return json.dumps({'workflow_runs': found}).encode()
            if '/actions/runs/' in path:
                return json.dumps({'event': (events or {}).get(int(path.rsplit('/', 1)[1]), 'workflow_dispatch')}).encode()
            return b'{"default_branch": "main"}'

        patch = mock.patch.object(template, 'gh', gh)
        patch.start()
        self.addCleanup(patch.stop)
        return calls

    def artifact(self, number, run, head=1, expired=False):
        return {'id': number, 'expired': expired, 'workflow_run': {'id': run, 'repository_id': 1, 'head_repository_id': head}}

    def test_artifacts_of_strangers_are_ignored(self):
        self.github([self.artifact(1, 11, head=2), self.artifact(2, 12), self.artifact(3, 13, expired=True), self.artifact(4, 14)], {12: 'pull_request'})
        self.assertEqual(template.find_artifact('o/r', 'k'), 4)

    def test_failed_download(self):
        error = subprocess.CalledProcessError(1, 'gh', stderr=b'Get "https://host/a.zip?sig=secret&x=1": Forbidden\n')
        with mock.patch.object(template, 'gh', side_effect=error), self.assertRaisesRegex(RuntimeError, 'cannot be downloaded.*a.zip": Forbidden') as raised:
            template.download(Path(), 'o/r', 1)
        self.assertNotIn('secret', str(raised.exception))

    def test_ci(self):
        job = {'key': 'k' * 64, 'engine': ENGINE, 'threads': 'no', 'profile': PROFILE}
        run = lambda number, status, conclusion=None: {'id': number, 'display_title': 'Template ' + job['key'], 'status': status, 'conclusion': conclusion, 'html_url': f'u{number}'}
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(template.time, 'sleep'):
            folder = Path(folder)
            build = lambda: self.build_ci(folder, job, 'o/r')
            asked = lambda calls: [json.loads(o['input']) for _, o in calls if 'input' in o]

            calls = self.github([self.artifact(5, 15)])
            build()
            self.assertEqual(asked(calls), [])
            self.assertTrue((folder / 'template.zip').is_file())

            # An older run that failed does not count for the new one.
            looks = iter([[], [self.artifact(6, 16)]])
            calls = self.github(lambda: next(looks), runs=[[run(1, 'completed', 'failure')], [run(1, 'completed', 'failure')], [run(2, 'queued')], [run(2, 'completed', 'success')]])
            build()
            sent = asked(calls)
            self.assertEqual((len(sent), sent[0]['ref'], json.loads(sent[0]['inputs']['profile'])), (1, 'main', PROFILE))

            # One that is under way is joined, also through a failed request.
            looks = iter([[], [self.artifact(6, 16)]])
            calls = self.github(lambda: next(looks), runs=[[run(3, 'in_progress')], None, [run(3, 'completed', 'success')]])
            build()
            self.assertEqual(asked(calls), [])

            self.github([], runs=[[], [run(4, 'completed', 'failure')]])
            with self.assertRaisesRegex(RuntimeError, 'failure.*u4'):
                build()


if __name__ == '__main__':
    unittest.main()
