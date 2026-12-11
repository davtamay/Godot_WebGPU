#!/usr/bin/env python3
"""Reject an engine-only test export whose PWA runtime pin is stale."""
import hashlib
import json
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
worker = (root / 'game.service.worker.js').read_text(encoding='utf-8')
match = re.search(r'^const CONFIG = (.*);$', worker, re.M)
if not match:
    raise SystemExit('Partitioned service-worker CONFIG not found')
config = json.loads(match[1])
runtime = config['runtime']
data = (root / runtime['file']).read_bytes()
actual = {'sha256': hashlib.sha256(data).hexdigest(), 'bytes': len(data)}
errors = [f"runtime {key}: manifest={runtime.get(key)} actual={value}"
          for key, value in actual.items() if runtime.get(key) != value]
html = (root / config['page']).read_text(encoding='utf-8')
loader = json.loads(re.search(r'const GODOT_CONFIG = (.*);', html)[1])
if loader['fileSizes'].get(runtime['file']) != len(data):
    errors.append('Loader WASM size does not match the runtime')
for name in (config['page'], 'game.service.worker.js'):
    for suffix in ('.br', '.gz'):
        if (root / (name + suffix)).exists():
            errors.append(f'Transformed shell has an unchecked compressed variant: {name}{suffix}')
result = {'passed': not errors, 'root': str(root), 'runtime': actual, 'errors': errors}
print(json.dumps(result, indent=2))
raise SystemExit(1 if errors else 0)
