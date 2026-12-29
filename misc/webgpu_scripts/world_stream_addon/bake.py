"""Explicit editor build operation. Never perform this work on export or import."""
import argparse
from pathlib import Path
import subprocess
import sys

TOOLS = Path(__file__).resolve().parent


def invoke(argv, directory, marker):
    proc = subprocess.run(argv, cwd=directory, capture_output=True, text=True, timeout=180)
    output = proc.stdout + proc.stderr
    if proc.returncode or marker not in output or 'ERROR:' in output:
        raise RuntimeError(output[-3000:])
    print(proc.stdout.strip())


def bake(project, plan, editor):
    project = project.resolve(strict=True)
    plan = plan.resolve(strict=True)
    if not plan.is_relative_to(project) or not (project / 'project.godot').is_file() or plan.suffix != '.json':
        raise ValueError('Expected a project-local JSON build plan')
    # Never replace previously verified output, even on failure.
    target = 'stream'
    serial = 1
    while (project / target).exists() or (project / target).is_symlink():
        serial += 1
        target = f'stream_{serial}'
    invoke([sys.executable, '-I', '-B', TOOLS / 'build-stream-world.py', project, plan, target,
            '--editor', editor], project, 'STREAM_BOUNDS ')
    manifest = 'res://' + target + '/world.json'
    invoke([editor, '--headless', '--path', project, '--script', TOOLS / 'content_runtime' / 'check_stream_fidelity.gd',
            '--', manifest, plan], project, 'STREAM_FIDELITY ')
    print('Verified world manifest', manifest)


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('project', type=Path)
    cli.add_argument('plan', type=Path)
    cli.add_argument('editor', type=Path)
    args = cli.parse_args()
    bake(args.project, args.plan, args.editor.resolve(strict=True))
