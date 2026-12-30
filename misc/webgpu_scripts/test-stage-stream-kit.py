#!/usr/bin/env python3
"""Smoke-test the current kit's tool selection against a previous pinned Windows kit.

Run with the previous kit directory. No editor or template is repackaged.
The production stager still requires a clean build of the current revision.
"""
import hashlib
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
import zipfile


def smoke(kit):
    stage = runpy.run_path(str(Path(__file__).with_name('stage-reusable-webgpu.py')))
    hashes = dict(line.split('  ', 1)[::-1] for line in (kit / 'SHA256SUMS').read_text().splitlines())

    def checked(path):
        if hashlib.sha256(path.read_bytes()).hexdigest() != hashes[path.relative_to(kit).as_posix()]:
            raise RuntimeError(f'Kit checksum mismatch for {path}')
        return path

    head = checked(kit / 'BUILD.txt').read_text().splitlines()[1]
    template, = (kit / 'editor_data/export_templates').glob('*/web_release.zip')
    editor = checked(kit / 'godot.windows.editor.x86_64.exe')
    with zipfile.ZipFile(checked(template)) as archive:
        loader = archive.read('godot.js')
        if archive.testzip() or head.encode() not in archive.read('godot.wasm') or head.encode() not in editor.read_bytes():
            raise RuntimeError('Previous kit and pinned revision differ')
        for api in (b'verifyWebGPUZone', b'claimVerifiedPack'):
            if api not in loader:
                raise RuntimeError(f'Missing template capability {api}')

    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        for rel, src in stage['kit_sources']().items():
            dest = root / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dest)
        tools = root / stage['TOOLS']
        project = root / 'project'
        project.mkdir()
        (project / 'project.godot').write_text('config_version=5\n')
        subprocess.run([sys.executable, '-B', tools / 'install-world-stream.py', project], cwd=root, check=True)
        for item in ('stream_slice.gd', 'stream_content.gd', 'stream_world.gd', 'world.gd'):
            if not (project / 'addons/world_stream' / item).is_file():
                raise RuntimeError(f'Incomplete installation of {item}')
        # Exercise the selected files without allowing fallback to the source tree.
        test = tools / 'test-partition-content.py'
        shutil.copyfile(Path(__file__).with_name(test.name), test)
        subprocess.run([sys.executable, '-B', test], cwd=root, check=True)
        subprocess.run([sys.executable, '-B', tools / 'render_quality/test_render_quality.py'], cwd=root, check=True)
        if not (tools / 'render_quality/README.md').is_file():
            raise RuntimeError('Missing fidelity documentation')
        print(f'PASS kit tools and previous runtime capabilities at {head}')


if __name__ == '__main__':
    smoke(Path(sys.argv[1]).resolve(strict=True))
