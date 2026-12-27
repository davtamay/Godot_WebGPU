#!/usr/bin/env python3
"""Ship ship_fixture, and check that releases nobody should ship are refused.

    ship-web-smoke.py <new output dir> [--only NAME] <options for ship-web.py: --editor, --template, ...>

complete      passes, twice; the second time no template is built, and it is a PWA that also has to
              start without a network
incomplete    the route stays in the menu: both scenes it misses are named, and the script line
              that creates a class by a computed name
broken        a script that does not load: it is named, for what it uses cannot be known

No refused release may leave an export or start a template build.
"""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
LINE = 'res://level.gd: var node: Node = ClassDB.instantiate(kind)'


def complete(project, routes):
    pass


def installable(project, routes):
    presets = project / 'export_presets.cfg'
    text = presets.read_text(encoding='utf-8')
    presets.write_text(text.replace('[preset.0.options]\n', '[preset.0.options]\n\nprogressive_web_app/enabled=true\n', 1), encoding='utf-8')


def incomplete(project, routes):
    route = routes['routes'][0]
    route['actions'] = route['actions'][:1]
    del routes['creates']


def broken(project, routes):
    (project / 'broken.gd').write_text('extends Node\n\nfunc _ready() -> void:\n\tnot a script\n', encoding='utf-8')


CASES = {
    'complete': (complete, None),
    'complete again': (installable, None),
    'incomplete': (incomplete, ['res://level.tscn: no route shows this scene', 'res://crate.tscn: no route shows this scene', LINE]),
    'broken': (broken, ['res://broken.gd']),
}


def play(name, output, options):
    change, reasons = CASES[name]
    folder = output / name.replace(' ', '-')
    project = folder / 'game'
    shutil.copytree(HERE / 'ship_fixture', project, ignore=shutil.ignore_patterns('.godot', 'routes.json'))
    routes = json.loads((HERE / 'ship_fixture/routes.json').read_text(encoding='utf-8'))
    change(project, routes)
    (folder / 'routes.json').write_text(json.dumps(routes), encoding='utf-8')
    code = subprocess.run([sys.executable, HERE / 'ship-web.py', '--project', project, '--routes', folder / 'routes.json',
                           '--output', folder / 'release', *options]).returncode
    report = json.loads((folder / 'release/report.json').read_text(encoding='utf-8'))
    if reasons is None:
        problems = [] if code == 0 and (folder / 'release/export/game.html').is_file() else ['it was refused']
        sizes = report.get('download', {})
        if not problems and sizes['shipped']['game.wasm'] > 0.9 * sizes['full']['game.wasm']:
            problems.append('the engine is hardly smaller than the full one')
        if not problems and not any('may warn' in w['text'] for w in report.get('warnings', [])):
            problems.append('the report does not have the warning of the game')
        if name == 'complete again' and not problems and not (folder / 'release/export/game.service.worker.js').is_file():
            problems.append('it is no PWA')
        if name == 'complete again' and report.get('template', {}).get('from') != 'cached':
            problems.append('the template was not taken from the cache')
    else:
        problems = [f'the reason does not name {reason}' for reason in reasons if reason not in report.get('reason', '')]
        if code == 0 or (folder / 'release/export').exists():
            problems.append('it was shipped')
        if 'template' in report:
            problems.append('a template was made for it')
    return problems


def main():
    output, options = Path(sys.argv[1]).resolve(), sys.argv[2:]
    names = list(CASES)
    if options[:1] == ['--only']:
        names, options = [options[1]], options[2:]
    failed = False
    for name in names:
        print(f'\n=== {name}', flush=True)
        started = time.monotonic()
        problems = play(name, output, options)
        failed |= bool(problems)
        print(f"=== {name}: {'FAILED, ' + '; '.join(problems) if problems else 'as it should be'} ({time.monotonic() - started:.0f} s)", flush=True)
    return failed


if __name__ == '__main__':
    if len(sys.argv) < 4:
        sys.exit(__doc__)
    sys.exit(main())
