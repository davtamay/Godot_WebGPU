#!/usr/bin/env python3
import argparse
import json
from pathlib import Path

root = Path(__file__).resolve().parent
parser = argparse.ArgumentParser(description='Package the optional exact WebGPU pack loader as an ES module.')
parser.add_argument('output', type=Path)
args = parser.parse_args()
worker = (root / 'codec.js').read_text().rstrip() + '\n' + (root / 'worker-tail.js').read_text().strip()
with args.output.open('x', encoding='utf8', newline='\n') as f:
    f.write((root / 'loader.js').read_text())
    f.write('\nexport function createVerifiedPackLoader(options) {\n')
    f.write('  return makeChain({ ...options, source: ' + json.dumps(worker) + ' });\n}\n')
