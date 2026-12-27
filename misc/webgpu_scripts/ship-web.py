#!/usr/bin/env python3
"""Make the release export of a web game, or say why it is not fit to ship.

    ship-web.py --project <dir> --routes <routes.json> --editor <godot> --output <new dir>

1. Exports the project with the full engine and plays the routes on it, twice.
2. Stops if the routes left out a scene, or a script can create a class nobody named.
3. Scans the project for the classes it uses, adds those the routes used, and gets the
   template without the others (profiled-template.py: cache, this machine, or GitHub).
4. Records pipelines, trims their shaders, compresses, and plays the routes on the result.
5. Compares its screenshots with the full engine's.

Only a release that passed all of it is at <new dir>/export. report.md says what it weighs and
what was not tested; report.json has every number. The project itself is not changed. Needs
Chrome, Node with Playwright (--playwright-root), and the Python packages in PACKAGES.
docs/webgpu-shipping.md explains the routes file and each reason to refuse.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import zipfile

HERE = Path(__file__).resolve().parent
PACKAGES = {'PIL': 'pillow', 'brotli': 'brotli', 'zstandard': 'zstandard'}  # Module and what pip calls it, for every script this one runs.


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


sys.path.insert(0, str(HERE))
coverage = load('route_coverage', 'route-coverage.py')
startup = coverage.startup
templates = load('profiled_template', 'profiled-template.py')


class Refused(Exception):
    """The game, its routes or this machine is not ready for a release."""


def preset_setting(text, preset, key):
    """An option of a preset as it is in export_presets.cfg, None if it is not there."""
    for match in re.finditer(r'^\[preset\.(\d+)\]\n(.*?)(?=^\[|\Z)', text, re.M | re.S):
        if f'name={json.dumps(preset)}' in match[2].splitlines():
            options = re.search(r'^\[preset\.' + match[1] + r'\.options\]\n(.*?)(?=^\[|\Z)', text, re.M | re.S)
            found = options and re.search(r'^' + re.escape(key) + r'=(.*)$', options[1], re.M)
            return found and found[1]
    return None


def find_template(editor, version, threads):
    """Where the full release template of an editor can be, best first."""
    suffix = '' if threads == 'yes' else '.nothreads'
    yield editor.parent / f'godot.web.template_release.wasm32{suffix}.zip'
    name = re.sub(r'\.(?:custom_build|official)\b.*', '', version)
    data = [editor.parent / 'editor_data']
    if os.environ.get('APPDATA'):
        data.append(Path(os.environ['APPDATA']) / 'Godot')
    data += [Path(os.environ.get('XDG_DATA_HOME') or Path.home() / '.local/share') / 'godot',
             Path.home() / 'Library/Application Support/Godot']
    for folder in data:
        yield folder / 'export_templates' / name / ('web_release.zip' if threads == 'yes' else 'web_nothreads_release.zip')


def engine_commit(template, version):
    """The full commit of a template, if it is the editor's; else None."""
    short = re.search(r'\.([0-9a-f]{7,40})$', version)
    if not short:
        raise Refused(f'The editor does not say which commit it is of ({version})')
    with zipfile.ZipFile(template) as archive:
        found = re.search(re.escape(short[1]).encode() + b'[0-9a-f]{%d}' % (40 - len(short[1])), archive.read('godot.wasm'))
    return found and found[0].decode()


def engine_size(template):
    with zipfile.ZipFile(template) as archive:
        return archive.getinfo('godot.wasm').file_size


def trim_tools(editor):
    """The exporter looks for these beside the editor and leaves shaders whole without them."""
    folder = Path(os.environ.get('GODOT_WEBGPU_TRIM_TOOLS') or editor.parent)
    suffix = '.exe' if os.name == 'nt' else ''
    return [name for name in ('tint-trim', 'spirv-opt') if not (folder / (name + suffix)).is_file()]


def check_trimmed(log):
    """How many recorded shaders an export trimmed. Without it a phone compiles for seconds longer."""
    trimmed = re.search(r'WebGPU: trimmed (\d+) of (\d+) recorded shaders[^\n]*', log)
    if not trimmed:
        raise Refused('The recorded shaders were not trimmed; see prepare/export.log')
    return trimmed[0]


def keep_file(text, classes):
    """The project's own keep file with what the routes used added."""
    named = {line.partition('#')[0].strip() for line in text.splitlines()}
    return text.rstrip('\n') + '\n' + ''.join(name + '\n' for name in classes if name not in named)


def weigh(folder, names, notes):
    """Bytes of each file as a server sends it with Brotli. `notes` is a file that remembers
    them: the full engine takes minutes to compress and is the same for every release."""
    import brotli
    known = json.loads(notes.read_text(encoding='utf-8')) if notes.is_file() else {}

    def size(name):
        packed = folder / (name + '.br')
        if packed.is_file():
            return packed.stat().st_size
        data = (folder / name).read_bytes()
        window = 24 if name.endswith('.pck') else 22  # What prepare-startup.py and the exporter use.
        key = f'{hashlib.sha256(data).hexdigest()} {window}'
        if key not in known:
            known[key] = len(brotli.compress(data, quality=11, lgwin=window))
        return known[key]
    names = sorted(name for name in names if (folder / name).is_file())
    with ThreadPoolExecutor() as pool:
        sizes = dict(zip(names, pool.map(size, names)))
    notes.parent.mkdir(parents=True, exist_ok=True)
    fresh = notes.with_name(f'{notes.name}.{os.getpid()}')
    fresh.write_text(json.dumps(known), encoding='utf-8')
    fresh.replace(notes)
    return sizes


def requested(results):
    """The files the page asked for, besides itself: the browser's list, and the engine's for
    what a worker downloaded, which the browser's does not have."""
    names = [r['name'] for result in results for r in result['resources']]
    names += [d['file'] for result in results for d in (result.get('startup') or {}).get('downloads', [])]
    return {'game.html'} | {re.sub(r'\.(?:br|gz)$', '', name) for name in names}


def megabytes(value):
    return f'{value / 1e6:.2f} MB'


def percent(result, key, digits):
    return f'{result[key]:.{digits}%}' if key in result else '-'


def write_report(path, report):
    lines = [f"# {Path(report['project']).name}: " + ('fit to ship' if report['status'] == 'passed' else 'REFUSED'), '']
    if report.get('reason'):
        lines += [report['reason'], '']
    if 'download' in report:
        full, shipped = report['download']['full'], report['download']['shipped']
        lines += ['## Download, Brotli', '', '| File | Full engine | Release |', '|---|---|---|']
        lines += [f"| {name} | {megabytes(full[name]) if name in full else '-'} | {megabytes(shipped[name]) if name in shipped else '-'} |"
                  for name in sorted({*full, *shipped}, key=lambda n: -max(full.get(n, 0), shipped.get(n, 0)))]
        before, after = sum(full.values()), sum(shipped.values())
        lines += [f'| **All** | **{megabytes(before)}** | **{megabytes(after)}** ({(after - before) / before:+.1%}) |', '']
    if 'first_picture' in report:
        lines += [f"## First picture, on this machine ({report['gpu']})", '', '| Route | Full engine | Release |', '|---|---|---|']
        lines += [f"| {name} | {full / 1000:.1f} s | {shipped / 1000:.1f} s |" for name, (full, shipped) in report['first_picture'].items()]
        lines += ['', 'From a local server, so without the download, and the full engine has no recorded pipelines. Measure phones on the phone.', '']
    if 'pictures' in report:
        lines += ['## Pictures against the full engine', '', '| Screenshot | Different | Left out, it moves | |', '|---|---|---|---|']
        lines += [f"| {name} | {percent(p, 'different', 3)} | {percent(p, 'moving', 1)} | {p.get('reason') or ('same' if 'different' in p else 'not compared yet')} |"
                  for name, p in report['pictures'].items()]
        lines.append('')
    found = report.get('coverage')
    if found:
        scenes = found['scenes']
        lines += ['## Tested', '', f"{scenes['shown']} of {scenes['exported']} scenes were shown."]
        lines += [f'- **Not shown:** {scene}: {reason}' for scene, reason in scenes['unvisited'].items()]
        lines += [f'- **Trusted to create only** {", ".join(classes) or "nothing"}: `{place}`' for place, classes in found['creates'].items()]
        lines += [f'- {warning}' for warning in found['warnings']]
        lines += ['', 'A state no route reached inside a scene that was shown is not known here. The engine has the classes for it; its look is untested.', '']
    if report.get('warnings'):
        lines += ['## Warnings of the game', ''] + [f"- {' '.join(w['text'].split())}" + (f" ({w['count']} times)" if w['count'] > 1 else '') for w in report['warnings']] + ['']
    if 'trimmed' in report:
        lines += [report['trimmed'], '']
    for note in report.get('notes', []):
        lines += [note, '']
    if 'template' in report:
        lines += [f"Engine: {report['template']['from']}" + (f", template {report['template']['key'][:12]}" if 'key' in report['template'] else ''), '']
    if report['seconds']:
        lines += ['## Time', ''] + [f'- {name}: {seconds:.0f} s' for name, seconds in report['seconds'].items()] + ['']
    path.write_text('\n'.join(lines), encoding='utf-8')


class Release:
    def __init__(self, args):
        self.args, self.output = args, args.output.resolve()
        self.project, self.editor = args.project.resolve(strict=True), args.editor.resolve(strict=True)
        self.report = {'status': 'running', 'project': str(self.project), 'seconds': {}}

    def timed(self, name, work, *args):
        print(name, flush=True)
        started = time.monotonic()
        try:
            return work(*args)
        finally:
            self.report['seconds'][name] = round(time.monotonic() - started, 1)

    def run(self, command, log, **options):
        path = self.output / log
        path.parent.mkdir(exist_ok=True)
        with path.open('w', encoding='utf-8') as out:
            options['env'] = {**(options.get('env') or os.environ), 'PYTHONIOENCODING': 'utf-8'}  # The log is read as that below.
            code = subprocess.run([str(c) for c in command], stdout=out, stderr=subprocess.STDOUT, **options).returncode
        return code, path.read_text(encoding='utf-8', errors='replace')

    def prepare(self):
        """Everything that can be refused before anything is exported."""
        args = self.args
        self.routes = json.loads(args.routes.read_text(encoding='utf-8'))
        routes = coverage.load_routes(self.routes)[0]
        if not any(a['type'] == 'screenshot' for r in routes for a in r.get('actions', [])):
            raise Refused('No route takes a screenshot, so nothing could be compared')
        if missing := trim_tools(self.editor):
            raise Refused(f"{' and '.join(missing)} must be beside the editor or in GODOT_WEBGPU_TRIM_TOOLS (see docs/webgpu-testing.md)")
        if missing := [package for module, package in PACKAGES.items() if not importlib.util.find_spec(module)]:
            raise Refused(f"This Python lacks packages. Install them with: {sys.executable} -m pip install {' '.join(missing)}")
        presets = (self.project / 'export_presets.cfg').read_text(encoding='utf-8')
        startup.preset_options(presets, args.preset, {})
        self.threads = 'yes' if preset_setting(presets, args.preset, 'variant/thread_support') == 'true' else 'no'
        self.renderer = startup.rendering_method((self.project / 'project.godot').read_text(encoding='utf-8'))
        version = subprocess.check_output([str(self.editor), '--version'], text=True, timeout=60).strip().splitlines()[-1]
        places = [args.template] if args.template else list(find_template(self.editor, version, self.threads))
        matching = ((path, engine_commit(path, version)) for path in places if path.is_file())
        self.full, self.engine = next(((path.resolve(), commit) for path, commit in matching if commit), (None, None))
        if not self.engine:
            raise Refused(f"No release template with threads \"{self.threads}\" of the editor's commit ({version}) at "
                          + ', '.join(map(str, places)) + '. Name it with --template')
        # A split engine needs a recording of the very engine it splits, which is only built below.
        self.settings = {'progressive_web_app/enabled': False, 'compression/mode': 0, 'fast_start/enabled': False}
        self.pwa = args.pwa or preset_setting(presets, args.preset, 'progressive_web_app/enabled') == 'true'
        self.report.update(engine=self.engine, editor=version, threads=self.threads, preset=args.preset, pwa=self.pwa, notes=[])
        if preset_setting(presets, args.preset, 'fast_start/enabled') == 'true':
            self.report['notes'].append('Fast Start was left out of this release: its engine recording does not fit a profiled template.')

    def stage(self):
        self.stage_dir = self.output / 'project'
        self.links = {}
        self.before = startup.inventory(self.project, self.links)
        shutil.copytree(self.project, self.stage_dir, ignore=lambda _, names: [n for n in names if n in startup.EXCLUDED])
        for name in ('webgpu_pipelines.pack', 'webgpu_pipelines.keys'):
            (self.stage_dir / name).unlink(missing_ok=True)
        self.presets = self.stage_dir / 'export_presets.cfg'
        text = startup.preset_options(self.presets.read_text(encoding='utf-8'), self.args.preset, self.settings)
        self.presets.write_text(text, encoding='utf-8')

    def unchanged(self):
        links = {}
        return startup.inventory(self.project, links) == self.before and links == self.links

    def export_full(self):
        staged = self.presets.read_text(encoding='utf-8')
        self.presets.write_text(startup.preset_options(staged, self.args.preset, {'custom_template/release': self.full.as_posix()}), encoding='utf-8')
        base = [self.editor, '--audio-driver', 'Dummy', '--path', self.stage_dir]
        code, _ = self.run([*base, '--headless', '--import'], 'reference/import.log')
        if code:
            raise Refused('The project does not import; see reference/import.log')
        (self.output / 'reference/export').mkdir()
        code, log = self.run([*base, '--verbose', '--rendering-method', self.renderer, '--rendering-driver', 'vulkan', '--export-release',
                              self.args.preset, self.output / 'reference/export/game.html'], 'reference/export.log')
        self.presets.write_text(staged, encoding='utf-8')
        problem = startup.export_problem(log) or next(iter(re.findall(r'^.*Shaders were not baked.*$', log, re.M)), None)
        if code or problem:
            raise Refused(f'The export has a problem: {problem or f"exit {code}"}\nSee reference/export.log')

    def play_full(self):
        profile = self.output / 'reference/routes.json'
        profile.write_text(json.dumps(coverage.load_routes(self.routes)[0]), encoding='utf-8')
        self.reference = []
        for name in ('first', 'second'):
            result = self.output / 'reference' / (name + '.json')
            code, log = self.run([self.args.node, HERE / 'capture-startup.mjs', self.output / 'reference/export', profile, 'reference', result,
                                  self.args.playwright_root.resolve(), self.args.timeout, self.args.fps], f'reference/{name}.log')
            if code:
                raise Refused(f'The full build did not play the routes: {last_error(log, code)}\nSee reference/{name}.log')
            self.reference.append(json.loads(result.read_text(encoding='utf-8')))

    def check_reference(self):
        """Before the template is built, which takes minutes: can its pictures be compared at all?"""
        results = load('compare_pictures', 'compare-pictures.py').check_reference(self.output / 'reference/first', self.output / 'reference/second')
        self.report['pictures'] = results
        if failed := [f"- {name}: {r['reason']}" for name, r in results.items() if not r['passed']]:
            raise Refused('These screenshots prove nothing:\n' + '\n'.join(failed) + '\nThey are in reference/first and reference/second')

    def check_coverage(self):
        both = self.reference[0] + self.reference[1]
        found = coverage.check(self.output / 'reference/export/game.pck', self.stage_dir, both, self.routes)
        self.report['coverage'] = found
        if self.args.engine == 'full':
            # Nothing is stripped, so a computed name is safe.
            found['failures'] = [f for f in found['failures'] if 'can create a class' not in f and 'full engine' not in f]
        if found['failures']:
            raise Refused('The routes do not cover the game:\n' + '\n'.join('- ' + f for f in found['failures']))

    def detect(self):
        keep = self.stage_dir / 'build_profile_keep.txt'
        own = keep.read_text(encoding='utf-8') if keep.is_file() else ''
        keep.write_text(keep_file(own, self.report['coverage']['keep_classes']), encoding='utf-8')
        logs = self.output / 'profile'
        code, log = self.run([templates.find_bash(), (HERE / 'build-web-profiled.sh').as_posix(), self.stage_dir.as_posix(), '--detect-only'],
                             'profile/detect.log', cwd=HERE, env={**os.environ, 'GODOT_EDITOR': self.editor.as_posix(), 'GODOT_WEBGPU_TESTBED': logs.as_posix()})
        if code:
            raise Refused('The classes the project uses cannot be found.' + re.sub(r'\x1b\[[0-9;]*m', '', log).rpartition('FAIL')[2].rstrip() + '\nSee profile/detect.log')
        return json.loads((logs / 'gate-logs' / f'{self.stage_dir.name}.build').read_text(encoding='utf-8'))

    def template(self, profile):
        args = self.args
        source = args.source or HERE.parents[1]
        found = templates.get(profile, self.engine, self.threads, source.resolve(), args.template_from, args.repository, args.cache)
        self.report['template'] = {'from': {'cache': 'cached', 'local': 'built here', 'ci': 'built by GitHub Actions'}[found['from']], 'key': found['key']}
        if (size := engine_size(found['path'])) >= engine_size(self.full):
            raise Refused(f"The template leaves nothing out ({size} bytes, no less than the full engine). Delete {found['path'].parent}")
        return found['path']

    def prepare_startup(self, template):
        args = self.args
        command = [sys.executable, HERE / 'prepare-startup.py', '--project', self.stage_dir, '--editor', self.editor, '--template', template,
                   '--engine', self.engine, '--profile', self.output / 'reference/routes.json', '--output', self.output / 'prepare',
                   '--playwright-root', args.playwright_root, '--preset', args.preset, '--compression', args.compression,
                   '--node', args.node, '--timeout', args.timeout, '--steady-fps', args.fps, '--keep-early-start'] + (['--pwa'] if self.pwa else [])
        code, log = self.run(command, 'prepare.log')
        if code:
            stripped = sorted(set(re.findall(r"Class '(\w+)' was left out of this build", ''.join(
                p.read_text(encoding='utf-8', errors='replace') for p in (self.output / 'prepare').glob('*.json')))))
            if stripped:
                raise Refused(f"The game needs {', '.join(stripped)}, which the scan did not find. List them in res://build_profile_keep.txt")
            raise Refused(f'The release build failed: {step_error(self.output / "prepare", log)}\nSee prepare.log and the logs in prepare/')
        self.report['trimmed'] = check_trimmed((self.output / 'prepare/export.log').read_text(encoding='utf-8', errors='replace'))
        self.replay = json.loads((self.output / 'prepare/verify.json').read_text(encoding='utf-8'))

    def compare(self):
        pictures = load('compare_pictures', 'compare-pictures.py')
        results = pictures.compare_all(self.output / 'reference/first', self.output / 'reference/second', self.output / 'prepare/verify', self.output / 'difference')
        self.report['pictures'] = results
        if failed := [f"- {name}: {r['reason']}" for name, r in results.items() if not r['passed']]:
            raise Refused('Screenshots do not match the full engine\'s:\n' + '\n'.join(failed) + '\nThe places that differ are in difference/, white')

    def measure(self):
        full, shipped = self.output / 'reference/export', self.output / 'prepare/export'
        notes = Path(self.args.cache or templates.cache_folder()).parent / 'brotli-sizes.json'
        self.report['download'] = {'full': weigh(full, requested(self.reference[0]), notes), 'shipped': weigh(shipped, requested(self.replay), notes)}
        self.report['gpu'] = self.replay[0].get('gpu') or 'GPU unknown'
        self.report['first_picture'] = {new['name']: [round(min(run[i]['shown_ms'] for run in self.reference)), round(new['shown_ms'])]
                                        for i, new in enumerate(self.replay)}
        self.report['warnings'] = list({w['text']: w for result in self.replay for w in result.get('warnings', [])}.values())
        self.report['preparation_seconds'] = json.loads((self.output / 'prepare/report.json').read_text(encoding='utf-8'))['seconds']

    def ship(self):
        self.prepare()
        self.output.mkdir(parents=True)
        self.timed('Copy the project', self.stage)
        self.timed('Export with the full engine', self.export_full)
        self.timed('Play the routes on it, twice', self.play_full)
        self.check_reference()
        self.check_coverage()
        template = self.full
        if self.args.engine == 'profiled':
            template = self.timed('Get the template', self.template, self.timed('Find the classes in use', self.detect))
        else:
            self.report['template'] = {'from': 'full'}
        self.timed('Record, export and play the release', self.prepare_startup, template)
        self.timed('Compare the pictures', self.compare)
        self.timed('Weigh the downloads', self.measure)
        if not self.unchanged():
            raise Refused('The project changed meanwhile. This release is of neither state')
        (self.output / 'prepare/export').rename(self.output / 'export')
        self.report['status'] = 'passed'


def step_error(folder, log):
    """prepare-startup.py only says which command failed. The reason is in that step's own log, the newest."""
    logs = sorted(folder.glob('*.log'), key=lambda path: path.stat().st_mtime_ns)
    if logs and 'CalledProcessError' in last_error(log):
        if killed := re.search(r'died with <Signals\.\w+: (\d+)>', log):
            return f'{logs[-1].stem}: {last_error("", -int(killed[1]))}'
        return f"{logs[-1].stem}: {last_error(logs[-1].read_text(encoding='utf-8', errors='replace'))}"
    return last_error(log)


def last_error(log, code=0):
    if code < 0:
        return f'the system stopped the browser test (signal {-code}), often because the memory was full'
    lines = [line.strip() for line in re.sub(r'\x1b\[[0-9;]*m', '', log).splitlines() if line.strip()]
    return next((line for line in reversed(lines) if re.search(r'(?:Error|FAIL|failed)\b', line)), lines[-1] if lines else 'no output')


def main():
    sys.stdout.reconfigure(errors='backslashreplace')  # Windows' own encoding lacks most letters a path can have.
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for name in ('project', 'routes', 'editor', 'output'):
        parser.add_argument('--' + name, type=Path, required=True)
    parser.add_argument('--template', type=Path, help="the full release template; the editor's own if not given")
    parser.add_argument('--engine', choices=('profiled', 'full'), default='profiled', help='"full" leaves no class out')
    parser.add_argument('--template-from', choices=('auto', 'local', 'ci'), default='auto')
    parser.add_argument('--source', type=Path, help='engine checkout to build the template from; the one this file is in if not given')
    parser.add_argument('--repository', help='GitHub repository that builds templates')
    parser.add_argument('--cache', type=Path, help='folder of the templates')
    parser.add_argument('--preset', default='Web')
    parser.add_argument('--compression', choices=('disabled', 'gzip', 'brotli'), default='brotli')
    parser.add_argument('--pwa', action='store_true')
    parser.add_argument('--playwright-root', type=Path, default=Path.cwd(), help='folder whose package.json provides playwright')
    parser.add_argument('--node', default='node')
    parser.add_argument('--timeout', type=int, default=240, help='seconds each route may take')
    parser.add_argument('--fps', type=int, default=60, help='frames of a second in the routes; fewer make a slow computer finish them sooner')
    args = parser.parse_args()
    if not 1 <= args.fps <= 240:
        parser.error('--fps has to be from 1 to 240')
    release = Release(args)
    if release.output.exists() or release.output.is_relative_to(release.project):
        sys.exit('ship-web: the output must be a new folder outside the project')
    try:
        release.ship()
    except (Refused, ValueError, RuntimeError, OSError, subprocess.CalledProcessError) as error:
        release.report.update(status='failed', reason=str(error))
    except BaseException:
        release.report.update(status='failed', reason='Interrupted')
        raise
    finally:
        if release.output.is_dir():
            (release.output / 'report.json').write_text(json.dumps(release.report, indent=2), encoding='utf-8')
            write_report(release.output / 'report.md', release.report)
    if release.report['status'] != 'passed':
        sys.exit(f"\nREFUSED: {release.report['reason']}")
    print('\n' + (release.output / 'report.md').read_text(encoding='utf-8'))
    print(f"Fit to ship: {release.output / 'export'}")


if __name__ == '__main__':
    main()
