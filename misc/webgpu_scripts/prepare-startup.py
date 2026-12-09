#!/usr/bin/env python3
"""Stage, record, merge, prepare and verify a WebGPU export without editing its project."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import zipfile

HERE = Path(__file__).resolve().parent
EXCLUDED = {'.git', '.godot', 'build'}


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def inventory(root):
    result = {}
    for base, dirs, files in os.walk(root, followlinks=False):
        dirs[:] = sorted(d for d in dirs if d not in EXCLUDED)
        for name in dirs + files:
            path = Path(base) / name
            if path.is_symlink() or (hasattr(path, 'is_junction') and path.is_junction()):
                raise ValueError(f'External/linked resources must be staged explicitly: {path}')
        for name in sorted(files):
            if name not in EXCLUDED:
                path = Path(base) / name
                result[path.relative_to(root).as_posix()] = sha(path)
    return result


def merge_recordings(recordings, engine):
    """Intern explicit references only; constants named m/p/g are ordinary data."""
    body = {k: [] for k in ('modules', 'bgls', 'pls', 'pipelines')}
    indices = {k: {} for k in body}
    header, keys = None, {}

    def intern(kind, value):
        key = canonical(value)
        if key not in indices[kind]:
            indices[kind][key] = len(body[kind])
            body[kind].append(value)
        return indices[kind][key]

    def ref(values, value, member):
        if not isinstance(value, dict) or set(value) != {member}:
            raise ValueError(f'Invalid {member} reference')
        index = value[member]
        if type(index) is not int or not 0 <= index < len(values):
            raise ValueError(f'Out-of-range {member} reference')
        return values[index]

    for recording in recordings:
        first, rest = recording['pack'].split('\n', 1)
        current, src = json.loads(first), json.loads(rest)
        if current.get('version') != 1 or current.get('engine') != engine:
            raise ValueError('Recording has a different engine or unsupported format')
        if not isinstance(current.get('features'), list) or not isinstance(current.get('canvas'), str):
            raise ValueError('Recording lacks device compatibility metadata')
        if header is not None and current != header:
            raise ValueError('Recordings have different device features or canvas formats; export separate packs')
        header = current
        if set(src) != set(body) or not all(isinstance(v, list) for v in src.values()):
            raise ValueError('Invalid recording body')
        if not all(isinstance(m, str) for m in src['modules']):
            raise ValueError('Invalid shader source')
        modules = [intern('modules', m) for m in src['modules']]
        groups = [intern('bgls', g) for g in src['bgls']]
        layouts = [intern('pls', [{'g': ref(groups, r, 'g')} for r in p]) for p in src['pls']]
        for entry in src['pipelines']:
            entry = json.loads(canonical(entry))
            if entry.get('kind') not in ('render', 'compute'):
                raise ValueError('Invalid pipeline kind')
            desc = entry['desc']
            if desc.get('layout', 'auto') != 'auto':
                desc['layout'] = {'p': ref(layouts, desc['layout'], 'p')}
            for stage in ('compute', 'vertex', 'fragment'):
                if stage in desc:
                    desc[stage]['module'] = {'m': ref(modules, desc[stage]['module'], 'm')}
            intern('pipelines', entry)
        text = recording['keys']
        if re.findall(r'^# engine (\S+)$', text, re.M) != [engine]:
            raise ValueError('Pipeline keys do not match the recording engine')
        for line in text.splitlines():
            if not line or line.startswith('#'):
                continue
            key = line.split()[0]
            if not re.fullmatch(r'[0-9a-fA-F]+', key):
                raise ValueError('Invalid native pipeline key')
            if key in keys and keys[key] != line and len(keys[key].split()) > 1 and len(line.split()) > 1:
                raise ValueError(f'Conflicting pipeline key: {key}')
            if len(line) >= len(keys.get(key, '')):
                keys[key] = line
    if not header or not body['pipelines'] or not keys:
        raise ValueError('No pipeline usage captured; extend the coverage profile')
    return {'pack': canonical(header) + '\n' + canonical(body),
            'keys': '# Godot WebGPU pipeline keys v2\n# engine ' + engine + '\n' + '\n'.join(keys[k] for k in sorted(keys)) + '\n'}


def preset_options(text, name, options):
    matches = list(re.finditer(r'^\[preset\.(\d+)\]\n(.*?)(?=^\[|\Z)', text, re.M | re.S))
    selected = [m for m in matches if f'name={json.dumps(name)}' in m[2].splitlines() and 'platform="Web"' in m[2].splitlines()]
    if len(selected) != 1:
        raise ValueError(f'Expected one Web preset named {name!r}')
    section = re.compile(r'(^\[preset\.' + selected[0][1] + r'\.options\]\n)(.*?)(?=^\[|\Z)', re.M | re.S)
    match = section.search(text)
    if not match:
        raise ValueError('Missing Web preset options')
    body = match[2]
    for key, value in options.items():
        line = key + '=' + canonical(value)
        pattern = r'^' + re.escape(key) + r'=.*$'
        body = re.sub(pattern, lambda _: line, body, flags=re.M) if re.search(pattern, body, re.M) else body.rstrip() + '\n' + line + '\n'
    return text[:match.start(2)] + body + text[match.end(2):]


def validate_profile(profile):
    if not isinstance(profile, list) or not profile:
        raise ValueError('Coverage profile must be a nonempty scenario array')
    names = set()
    for scenario in profile:
        name = scenario.get('name')
        if not isinstance(name, str) or not name or name in names:
            raise ValueError('Each coverage scenario needs a unique name')
        names.add(name)
        if scenario.get('duration_ms', 1000) < 0:
            raise ValueError('Coverage duration must be nonnegative')
        for action in scenario.get('actions', []):
            required = {'wait': ('ms',), 'key': ('key',), 'click': ('x', 'y'),
                        'tap': ('x', 'y'), 'resize': ('width', 'height')}.get(action.get('type'))
            if required is None or any(key not in action for key in required):
                raise ValueError('Unsupported or incomplete coverage action')
            if action['type'] == 'tap' and not scenario.get('touch'):
                raise ValueError('Tap actions require touch: true')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('project', 'editor', 'template', 'profile', 'output', 'playwright-root'):
        parser.add_argument('--' + name, required=True, type=Path)
    parser.add_argument('--engine', required=True, help='Full 40-character build hash; verified in editor and template')
    parser.add_argument('--preset', default='Web')
    parser.add_argument('--compression', choices=('disabled', 'gzip', 'brotli'), default='brotli')
    parser.add_argument('--pwa', action='store_true')
    parser.add_argument('--node', default='node')
    parser.add_argument('--timeout', type=int, default=240, help='Per browser scenario timeout, seconds')
    parser.add_argument('--export-timeout', type=int, default=1800)
    args = parser.parse_args()
    project, output = args.project.resolve(strict=True), args.output.resolve()
    if output.exists() or output == project or output.is_relative_to(project):
        raise ValueError('Output must be a new directory outside the source project')
    if not (project / 'project.godot').is_file() or not re.fullmatch('[0-9a-f]{40}', args.engine):
        raise ValueError('A Godot project and full engine build hash are required')
    editor, template = args.editor.resolve(strict=True), args.template.resolve(strict=True)
    version = subprocess.check_output([str(editor), '--version'], text=True, timeout=30).strip()
    if args.engine[:9] not in version:
        raise ValueError('Editor version does not match --engine')
    with zipfile.ZipFile(template) as archive:
        if args.engine.encode() not in archive.read('godot.wasm'):
            raise ValueError('Template build does not match --engine')
        if b'__godotWebGPUGetPipelineRecording' not in archive.read('godot.js'):
            raise ValueError('Template lacks automatic recording support')
    profile = json.loads(args.profile.read_text())
    validate_profile(profile)
    before = inventory(project)
    output.mkdir(parents=True)
    report = {'status': 'running', 'engine': args.engine, 'editor_version': version, 'source': str(project),
              'source_sha256': before, 'editor_sha256': sha(editor), 'template_sha256': sha(template), 'profile': profile, 'phases': []}
    report_path = output / 'report.json'

    def save():
        report_path.write_text(json.dumps(report, indent=2), encoding='utf-8')

    def run(command, label, timeout):
        print(label, flush=True)
        with (output / (label + '.log')).open('w', encoding='utf-8') as log:
            subprocess.run(command, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=timeout)
        report['phases'].append(label)
        save()

    save()
    try:
        stage = output / 'project'
        shutil.copytree(project, stage, ignore=lambda base, names: [n for n in names if n in EXCLUDED])
        for name in ('webgpu_pipelines.pack', 'webgpu_pipelines.keys'):
            (stage / name).unlink(missing_ok=True)
        presets = stage / 'export_presets.cfg'
        settings = preset_options(presets.read_text(encoding='utf-8'), args.preset,
                                  {'custom_template/release': template.as_posix(), 'compression/mode': 0, 'progressive_web_app/enabled': False})
        presets.write_text(settings, encoding='utf-8')
        (output / 'profile.json').write_text(json.dumps(profile), encoding='utf-8')
        base = [str(editor), '--audio-driver', 'Dummy', '--path', str(stage)]
        run(base + ['--headless', '--import'], 'import', args.export_timeout)

        def export(label, final=False):
            if final:
                presets.write_text(preset_options(settings, args.preset, {
                    'compression/mode': ('disabled', 'gzip', 'brotli').index(args.compression),
                    'progressive_web_app/enabled': args.pwa}), encoding='utf-8')
            target = output / label
            target.mkdir()
            run(base + ['--verbose', '--rendering-method', 'forward_plus', '--rendering-driver', 'vulkan',
                        '--export-release', args.preset, str(target / 'game.html')], label, args.export_timeout)
            log = (output / (label + '.log')).read_text(encoding='utf-8', errors='replace')
            log = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', log)
            if re.search(r'^ERROR:|SCRIPT ERROR|FATAL|excluding shader|this shader variant will be missing', log, re.M):
                raise ValueError(f'Export diagnostics failed: {label}.log')
            return target

        def capture(target, mode):
            destination = output / (mode + '.json')
            run([args.node, str(HERE / 'capture-startup.mjs'), str(target), str(output / 'profile.json'),
                 mode, str(destination), str(args.playwright_root.resolve()), str(args.timeout)], mode,
                len(profile) * (args.timeout + 30) * (2 if args.pwa and mode == 'verify' else 1) + 30)
            return json.loads(destination.read_text(encoding='utf-8'))

        recordings = capture(export('record-export'), 'record')
        merged = merge_recordings([r['recording'] for r in recordings], args.engine)

        def seed():
            for extension in ('pack', 'keys'):
                (stage / ('webgpu_pipelines.' + extension)).write_text(merged[extension], encoding='utf-8')

        seed()
        preparations = capture(export('prepare-export'), 'prepare')
        merged = merge_recordings([merged] + [r['recording'] for r in preparations], args.engine)
        seed()
        final = export('export', True)
        replay = capture(final, 'verify')
        if inventory(project) != before:
            raise ValueError('Source project changed during preparation; output is not approved')
        report.update(status='passed', source_unchanged=True, verification=replay,
                      pipeline_counts={k: len(v) for k, v in json.loads(merged['pack'].split('\n', 1)[1]).items()},
                      export_sha256={p.name: sha(p) for p in final.iterdir() if p.is_file()})
        save()
        print(f'Validated export: {final}', flush=True)
    except BaseException as error:
        report.update(status='failed', error=str(error))
        save()
        raise


if __name__ == '__main__':
    main()
