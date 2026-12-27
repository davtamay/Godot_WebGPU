#!/usr/bin/env python3
"""Stage, record, merge, prepare and verify a WebGPU export without editing its project."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import zipfile
from shader_dictionary import CAPABILITY, LARGE_CAPABILITY, optimize_export

HERE = Path(__file__).resolve().parent
EXCLUDED = {'.git', '.godot', 'build'}


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def inventory(root, links=None):
    result = {}
    if links is None:
        links = {}

    def visit(directory, ancestors):
        resolved = directory.resolve(strict=True)
        if resolved in ancestors:
            raise ValueError(f'Cyclic project link: {directory}')
        for path in sorted(directory.iterdir()):
            if path.name in EXCLUDED:
                continue
            relative = path.relative_to(root).as_posix()
            if path.is_symlink() or (hasattr(path, 'is_junction') and path.is_junction()):
                links[relative] = str(path.resolve(strict=True))
            if path.is_dir():
                visit(path, ancestors | {resolved})
            elif path.is_file():
                result[relative] = sha(path)
            else:
                raise ValueError(f'Unsupported project entry: {path}')

    visit(root, set())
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
            fields = line.split()
            key = fields[0]
            if len(fields) not in (1, 3) or not re.fullmatch(r'(?:standby:)?[0-9a-fA-F]{1,16}', key):
                raise ValueError('Invalid native pipeline key')
            if len(fields) == 3 and (not re.fullmatch(r'[0-9a-fA-F]{1,16}', fields[1]) or
                                     not re.fullmatch(r'(?:[0-9a-fA-F]{8})+', fields[2])):
                raise ValueError('Invalid native pipeline description')
            if key in keys and keys[key] != line and len(keys[key].split()) > 1 and len(line.split()) > 1:
                raise ValueError(f'Conflicting pipeline key: {key}')
            if len(line) >= len(keys.get(key, '')):
                keys[key] = line
    if not header or not body['pipelines'] or not keys:
        raise ValueError('No pipeline usage captured; extend the coverage profile')
    return {'pack': canonical(header) + '\n' + canonical(body),
            'keys': '# Godot WebGPU pipeline keys v2\n# engine ' + engine + '\n' + '\n'.join(keys[k] for k in sorted(keys)) + '\n'}


def preset_options(text, name, options, include_keys=False, content=None):
    matches = list(re.finditer(r'^\[preset\.(\d+)\]\n(.*?)(?=^\[|\Z)', text, re.M | re.S))
    selected = [m for m in matches if f'name={json.dumps(name)}' in m[2].splitlines() and 'platform="Web"' in m[2].splitlines()]
    if len(selected) != 1:
        raise ValueError(f'Expected one Web preset named {name!r}')
    if include_keys or content is not None:
        # Keys are plain data, not imported resources. Do not depend on a
        # project's editor addon to include them in the native pack.
        match = selected[0]
        header = match[2]
        additions = {'include_filter':['webgpu_pipelines.keys'] if include_keys else [],'exclude_filter':[]}
        if content is not None:
            for source, target in [('include_runtime','include_filter'),('source_only','exclude_filter')]:
                values = content.get(source, [])
                if not isinstance(values,list) or any(not isinstance(p,str) or not p or any(c in p for c in '\\:,*?') or p.startswith('/') or any(x in ('','.','..') for x in p.split('/')) for p in values):
                    raise ValueError('Content export paths must be explicit project-relative files')
                additions[target].extend(values)
            if set(additions['include_filter']) & set(additions['exclude_filter']):
                raise ValueError('Runtime data cannot also be source-only')
        for key, values in additions.items():
            if not values: continue
            existing = re.search(r'^'+key+r'=(.*)$', header, re.M)
            filters = json.loads(existing[1]).split(',') if existing else []
            filters.extend(p for p in values if p not in filters)
            line = key+'=' + json.dumps(','.join(filter(None, filters)))
            header = re.sub(r'^'+key+r'=.*$', lambda _: line, header, flags=re.M) if existing else header.rstrip() + '\n' + line + '\n'
        text = text[:match.start(2)] + header + text[match.end(2):]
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


def export_problem(log):
    """The first line of an export's output that says something is wrong with it."""
    log = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', log)
    # A Linux machine without a desktop session has no D-Bus. The editor only asks it for the color theme.
    log = re.sub(r'^ERROR: [^\n]*\n\s+at: [^\n]*\(platform/linuxbsd/freedesktop_portal_desktop\.cpp:\d+\)', '', log, flags=re.M)
    problem = re.search(r'^.*(?:^ERROR:|SCRIPT ERROR|FATAL|excluding shader|this shader variant will be missing).*$', log, re.M)
    return problem and problem[0]


def starts_early(page):
    """Whether an export's page starts the game before its pack is there in full."""
    return bool(re.search(r'"mainPackStart":[1-9]', page))


def packed_files(path):
    """Every file of a pack: its name without res:// and its bytes."""
    data = path.read_bytes()
    integer = lambda at, size=4: int.from_bytes(data[at:at + size], 'little')
    if data[:4] != b'GDPC' or integer(4) not in (2, 3, 4) or integer(20) & 1:
        raise ValueError('Expected an unencrypted native PCK for startup validation')
    base = integer(24, 8)
    at = integer(32, 8) if integer(4) >= 3 else 96
    count = integer(at)
    at += 4
    for _ in range(count):
        length = integer(at)
        at += 4
        name = data[at:at + length].rstrip(b'\0').decode('utf-8').removeprefix('res://')
        at += length
        offset, size = base + integer(at, 8), integer(at + 8, 8)
        at += 36
        yield name, data[offset:offset + size]


def packed_file(path, wanted):
    for name, content in packed_files(path):
        if name == wanted:
            return content
    raise ValueError(f'Export omitted required startup data: {wanted}')


def validate_profile(profile):
    if not isinstance(profile, list) or not profile:
        raise ValueError('Coverage profile must be a nonempty scenario array')
    names, screenshots = set(), set()
    for scenario in profile:
        name = scenario.get('name')
        if not isinstance(name, str) or not name or name in names:
            raise ValueError('Each coverage scenario needs a unique name')
        names.add(name)
        if scenario.get('duration_ms', 1000) < 0:
            raise ValueError('Coverage duration must be nonnegative')
        for action in scenario.get('actions', []):
            required = {'wait': ('ms',), 'key': ('key',), 'click': ('x', 'y'),
                        'tap': ('x', 'y'), 'resize': ('width', 'height'), 'screenshot': ('name',)}.get(action.get('type'))
            if required is None or any(key not in action for key in required):
                raise ValueError('Unsupported or incomplete coverage action')
            if action['type'] == 'tap' and not scenario.get('touch'):
                raise ValueError('Tap actions require touch: true')
            if action['type'] == 'screenshot':
                shot = action['name']
                if not isinstance(shot, str) or not re.fullmatch('[a-zA-Z0-9_-]+', shot) or shot in screenshots:
                    raise ValueError('Each screenshot needs a unique name of letters, digits, _ and -')
                screenshots.add(shot)


def rendering_method(project_text):
    section = re.search(r'^\[rendering\]\n(.*?)(?=^\[|\Z)', project_text, re.M | re.S)
    settings = dict(re.findall(r'^(renderer/rendering_method(?:\.web)?)=(.*)$', section[1], re.M)) if section else {}
    method = json.loads(settings.get('renderer/rendering_method.web', settings.get('renderer/rendering_method', '"forward_plus"')))
    if method not in ('mobile', 'forward_plus'):
        raise ValueError('Startup preparation requires a Mobile or Forward+ WebGPU project')
    return method


def main():
    sys.stdout.reconfigure(errors='backslashreplace')  # Windows' own encoding lacks most letters a path can have.
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('project', 'editor', 'template', 'profile', 'output', 'playwright-root'):
        parser.add_argument('--' + name, required=True, type=Path)
    parser.add_argument('--engine', required=True, help='Full 40-character build hash; verified in editor and template')
    parser.add_argument('--content-profile', type=Path, help='Generated runtime include/source-only export declarations')
    parser.add_argument('--preset', default='Web')
    parser.add_argument('--compression', choices=('disabled', 'gzip', 'brotli'), default='brotli')
    parser.add_argument('--pwa', action='store_true')
    parser.add_argument('--keep-early-start', action='store_true',
                        help='Where the export lets the game start during the download (threads), do not rewrite its pack to make it smaller')
    parser.add_argument('--node', default='node')
    parser.add_argument('--timeout', type=int, default=240, help='Per browser scenario timeout, seconds')
    parser.add_argument('--steady-fps', type=int, default=0, help='Play the profile at the same times in every run, in frames this many of which are a second')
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
        wasm = archive.read('godot.wasm')
        dictionary_supported = CAPABILITY in wasm
        dictionary_limit = 1048576 if LARGE_CAPABILITY in wasm else 65536
        if args.engine.encode() not in wasm:
            raise ValueError('Template build does not match --engine')
        if b'__godotWebGPUGetPipelineRecording' not in archive.read('godot.js'):
            raise ValueError('Template lacks automatic recording support')
    profile = json.loads(args.profile.read_text())
    content = json.loads(args.content_profile.read_text()) if args.content_profile else None
    validate_profile(profile)
    renderer = rendering_method((project / 'project.godot').read_text(encoding='utf-8'))
    source_links = {}
    before = inventory(project, source_links)
    if any(output.is_relative_to(Path(target)) for target in source_links.values()):
        raise ValueError('Output must be outside linked project resources')
    output.mkdir(parents=True)
    report = {'status': 'running', 'engine': args.engine, 'editor_version': version, 'renderer': renderer, 'source': str(project),
              'source_sha256': before, 'source_links': source_links, 'editor_sha256': sha(editor), 'template_sha256': sha(template), 'profile': profile, 'phases': [], 'seconds': {}}
    report_path = output / 'report.json'

    def save():
        report_path.write_text(json.dumps(report, indent=2), encoding='utf-8')

    def run(command, label, timeout):
        print(label, flush=True)
        started = time.monotonic()
        with (output / (label + '.log')).open('w', encoding='utf-8') as log:
            subprocess.run(command, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=timeout)
        if label == 'import' and re.search(r'ERROR:|SCRIPT ERROR|FATAL', (output / 'import.log').read_text(encoding='utf-8', errors='replace')):
            raise ValueError('Project import diagnostics failed: import.log')
        report['phases'].append(label)
        report['seconds'][label] = round(time.monotonic() - started, 1)
        save()

    save()
    try:
        stage = output / 'project'
        shutil.copytree(project, stage, ignore=lambda base, names: [n for n in names if n in EXCLUDED])
        staged_links = {}
        if inventory(stage, staged_links) != before or staged_links:
            raise ValueError('Staging must materialize an identical copy, without external links')
        for name in ('webgpu_pipelines.pack', 'webgpu_pipelines.keys'):
            (stage / name).unlink(missing_ok=True)
        presets = stage / 'export_presets.cfg'
        settings = preset_options(presets.read_text(encoding='utf-8'), args.preset,
                                  {'custom_template/release': template.as_posix(), 'compression/mode': 0, 'progressive_web_app/enabled': False}, include_keys=True, content=content)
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
            run(base + ['--verbose', '--rendering-method', renderer, '--rendering-driver', 'vulkan',
                        '--export-release', args.preset, str(target / 'game.html')], label, args.export_timeout)
            log = (output / (label + '.log')).read_text(encoding='utf-8', errors='replace')
            if problem := export_problem(log):
                raise ValueError(f'Export diagnostics failed, {label}.log: {problem.strip()}')
            if (stage / 'webgpu_pipelines.keys').exists():
                if packed_file(target / 'game.pck', 'webgpu_pipelines.keys') != (stage / 'webgpu_pipelines.keys').read_bytes():
                    raise ValueError('Exported pipeline keys differ from the recording')
            if final and args.keep_early_start and starts_early((target / 'game.html').read_text(encoding='utf-8')):
                report['shader_dictionary'] = {'applied': False, 'reason': 'the pack lets the game start during its download'}
            elif final and dictionary_supported:
                report['shader_dictionary'] = optimize_export(target, dictionary_limit)
                save()
            return target

        def capture(target, mode):
            destination = output / (mode + '.json')
            run([args.node, str(HERE / 'capture-startup.mjs'), str(target), str(output / 'profile.json'),
                 mode, str(destination), str(args.playwright_root.resolve()), str(args.timeout), str(args.steady_fps)], mode,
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
        after_links = {}
        if inventory(project, after_links) != before or after_links != source_links:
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
