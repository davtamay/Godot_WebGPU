#!/usr/bin/env python3
"""Install a complete opt-in World Streaming add-on into a Godot project."""
import argparse
from pathlib import Path
import shutil
import tempfile

ROOT = Path(__file__).resolve().parent


def install(project):
    project = project.resolve(strict=True)
    if not (project / 'project.godot').is_file():
        raise ValueError('Select a Godot project directory')
    parent = project / 'addons'
    if parent.is_symlink():
        raise ValueError('Expected a project-local addons folder')
    parent.mkdir(exist_ok=True)
    target = parent / 'world_stream'
    if target.exists() or target.is_symlink():
        raise FileExistsError(f'Preserving existing add-on at {target}')
    with tempfile.TemporaryDirectory(dir=parent) as temporary:
        staged = Path(temporary) / 'world_stream'
        staged.mkdir()
        for name in ('plugin.cfg', 'plugin.gd', 'exporter.gd', 'world.gd', 'stream_gpu_bridge.gd', 'plan.gd', 'gate.gd', 'interior_light.gd', 'bake.py'):
            shutil.copyfile(ROOT / 'world_stream_addon' / name, staged / name)
        for name in ('stream_content.gd', 'stream_world.gd', 'stream_slice.gd', 'host_work_budget.gd', 'adaptive_detail.gd'):
            shutil.copyfile(ROOT / 'content_runtime' / name, staged / name)
        (staged / 'content_runtime').mkdir()
        for name in ('measure_stream_bounds.gd', 'check_stream_fidelity.gd'):
            shutil.copyfile(ROOT / 'content_runtime' / name, staged / 'content_runtime' / name)
        shutil.copyfile(ROOT / 'build-stream-world.py', staged / 'build-stream-world.py')
        staged.rename(target)
    return target


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('project', type=Path)
    print(install(cli.parse_args().project))
