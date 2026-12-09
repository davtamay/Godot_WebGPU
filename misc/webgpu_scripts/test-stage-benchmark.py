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


if __name__ == '__main__':
    unittest.main()
