#!/usr/bin/env python3
"""Staging must preserve native bytes and reject stale or failed evidence."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name('stage-benchmark.py')


class StageBenchmarkTest(unittest.TestCase):
    def test_validated_bytes_and_rejections(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            workflow = root / 'workflow'
            export = workflow / 'export'
            export.mkdir(parents=True)
            original = b'<html>unchanged native export</html>'
            (export / 'game.html').write_bytes(original)
            report = {'status': 'passed', 'source_unchanged': True, 'engine': 'a' * 40,
                      'export_sha256': {'game.html': hashlib.sha256(original).hexdigest()}}
            (workflow / 'report.json').write_text(json.dumps(report))
            benchmark = root / 'benchmark.json'
            benchmark.write_text(json.dumps({'passed': True, 'source': str(export), 'export_sha256': report['export_sha256']}))
            output = root / 'phone'
            command = [sys.executable, str(SCRIPT), str(workflow), str(benchmark), str(output),
                       '--title', '<safe>', '--forward-prefix', '</script><script>bad()</script>']
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((output / 'native/game.html').read_bytes(), original)
            page = (output / 'index.html').read_text()
            self.assertIn('&lt;safe&gt;', page)
            self.assertNotIn('<script>bad()', page)
            self.assertEqual(page.count('</script>'), 1)
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
            command[4] = str(root / 'changed')
            (export / 'game.html').write_text('changed')
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
            self.assertFalse((root / 'changed').exists())
            (export / 'game.html').write_bytes(original)
            benchmark.write_text(json.dumps({'passed': False, 'source': str(export)}))
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
            self.assertFalse((root / 'changed').exists())
            benchmark.write_text(json.dumps({'passed': True, 'source': str(export), 'export_sha256': {}}))
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
            benchmark.write_text(json.dumps({'passed': True, 'source': str(root / 'other-export')}))
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)

    def test_partitioned_bundles_bound_to_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            workflow, export = root / 'workflow', root / 'content'
            workflow.mkdir()
            (export / 'objects').mkdir(parents=True)
            (export / 'game.html').write_text('partitioned shell')
            (export / 'objects/abc.pck').write_bytes(b'bundle')
            hashes = {p.relative_to(export).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest() for p in export.rglob('*') if p.is_file()}
            native = {'game.html': 'original'}
            (workflow / 'report.json').write_text(json.dumps({'status': 'passed', 'source_unchanged': True, 'engine': 'a' * 40, 'export_sha256': native}))
            partition = {'native_workflow': str(workflow), 'native_export_sha256': native, 'engine': 'a' * 40,
                         'resource_bytes_preserved': True, 'export_sha256': hashes}
            (root / 'content-partition.json').write_text(json.dumps(partition))
            benchmark = root / 'benchmark.json'
            benchmark.write_text(json.dumps({'passed': True, 'source': str(export), 'export_sha256': hashes}))
            command = [sys.executable, str(SCRIPT), str(workflow), str(benchmark), str(root / 'phone'), '--content-export', str(export)]
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((root / 'phone/native/objects/abc.pck').read_bytes(), b'bundle')
            self.assertTrue((root / 'phone/observer.worker.js').is_file())
            self.assertFalse(json.loads((root / 'phone/benchmark-manifest.json').read_text())['native_files_unmodified'])
            partition['diagnostics'] = {'gpu_profile': True}
            (root / 'content-partition.json').write_text(json.dumps(partition))
            command[4] = str(root / 'diagnostic')
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
            self.assertFalse((root / 'diagnostic').exists())
            benchmark.write_text(json.dumps({'passed': True, 'source': str(export), 'export_sha256': hashes,
                                            'messages': [{'text': 'GPU PROFILE (total 12.0ms): '}]}))
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            manifest = json.loads((root / 'diagnostic/benchmark-manifest.json').read_text())
            self.assertEqual(manifest['diagnostics'], {'gpu_profile': True})
            self.assertIn('GPU PROFILE (total ', (root / 'diagnostic/index.html').read_text())
            self.assertIn('\\t-', (root / 'diagnostic/index.html').read_text())
            (export / 'objects/abc.pck').write_bytes(b'changed bundle')
            command[4] = str(root / 'stale')
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
            self.assertFalse((root / 'stale').exists())


if __name__ == '__main__':
    unittest.main()
