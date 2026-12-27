#!/usr/bin/env python3
"""Get the web template that fits one build profile, building it only if nobody has yet.

    profiled-template.py --profile game.build --engine <40-character commit> --threads no
        [--source <engine checkout>] [--from auto|local|ci] [--repository owner/name] [--cache DIR]

The profile, the engine commit, threading, the compiler and its flags decide a template, so
their hash names it. It is looked for in the cache, then built by this machine's Emscripten, or
else by GitHub Actions (profiled-template.yml). That needs `gh`, signed in, and a repository you
can write to; it is given the profile, a list of engine classes, and nothing else of the game.

Every template is checked before it enters the cache and each time it leaves it. The last line
printed is its path. --key prints the hash and stops.
"""
import argparse
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile

HERE = Path(__file__).resolve().parent
WORKFLOW = 'profiled-template.yml'
FILES = ('template.zip', 'template.zip.build', 'template.json')


class Unavailable(Exception):
    """This way to get a template cannot be used here."""


def normalize(profile):
    """What a build reads of a profile, in one order. Equal content gives an equal key."""
    classes, options = profile.get('disabled_classes', []), profile.get('disabled_build_options', {})
    if (profile.get('type') != 'build_profile' or not isinstance(classes, list) or not isinstance(options, dict)
            or not all(isinstance(c, str) and re.fullmatch(r'\w+', c) for c in classes)
            or not all(re.fullmatch(r'\w+', k) and isinstance(v, bool) for k, v in options.items())):
        raise ValueError('Not a build profile')
    return {'disabled_build_options': dict(sorted(options.items())), 'disabled_classes': sorted(set(classes)), 'type': 'build_profile'}


def find_bash():
    """Git's bash. On Windows, the one in the PATH can be that of WSL, which has other paths."""
    git = os.name == 'nt' and shutil.which('git')
    if git:
        for parent in Path(git).resolve().parents:
            if (parent / 'bin' / 'bash.exe').is_file():
                return str(parent / 'bin' / 'bash.exe')
    return 'bash'


def recipe():
    """The compiler and flags build-web-profiled.sh uses."""
    lines = subprocess.check_output([find_bash(), (HERE / 'build-web-profiled.sh').as_posix(), '--recipe'], text=True).splitlines()
    return {'emscripten': lines[0].partition(':')[2], 'flags': lines[1]}


def describe(profile, engine, threads, how):
    if not re.fullmatch('[0-9a-f]{40}', engine) or threads not in ('yes', 'no'):
        raise ValueError('A template needs a full engine commit, and threads "yes" or "no"')
    value = {'profile': normalize(profile), 'engine': engine, 'threads': threads, **how}
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def check(folder, key, profile, engine, threads):
    """Raise unless a folder holds the template of this key, whole."""
    if not all((folder / name).is_file() for name in FILES):
        raise ValueError('files are missing')
    about = json.loads((folder / 'template.json').read_text(encoding='utf-8'))
    if about.get('key') != key or about.get('sha256') != digest(folder / 'template.zip'):
        raise ValueError('it is not the template it says it is')
    if json.loads((folder / 'template.zip.build').read_text(encoding='utf-8')) != normalize(profile):
        raise ValueError('it was built from another profile')
    with zipfile.ZipFile(folder / 'template.zip') as archive:
        if engine.encode() not in archive.read('godot.wasm'):
            raise ValueError('it is of another engine commit')
    if about.get('threads') != threads:
        raise ValueError('its threading differs')
    return about


def emscripten_version():
    """Of the Emscripten that build-web-profiled.sh would use."""
    emcc = shutil.which('emcc')
    root = os.environ.get('EMSDK_ROOT') or os.environ.get('EMSDK') or ('C:/Users/davta/emsdk' if os.name == 'nt' else Path.home() / 'emsdk')
    file = (Path(emcc).resolve().parent if emcc and os.name != 'nt' else Path(root) / 'upstream' / 'emscripten') / 'emscripten-version.txt'
    return file.read_text(encoding='utf-8').strip().strip('"') if file.is_file() else None


@contextlib.contextmanager
def alone(source):
    """Builds in one checkout share its bin folder. Two at once could take each other's template."""
    (source / 'bin').mkdir(exist_ok=True)
    with (source / 'bin' / 'profiled-template.lock').open('a+b') as lock:
        if os.name == 'nt':
            import msvcrt
            attempt = lambda: msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            attempt = lambda: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        waiting = False
        while True:
            try:
                lock.seek(0)
                attempt()
                break
            except OSError:
                if not waiting:
                    print(f'Waiting for another build in {source}.', file=sys.stderr, flush=True)
                waiting = True
                time.sleep(1)
        yield  # Closing the file, or the end of this program, lets the next one in.


def build_local(folder, job, source, logs):
    if not source:
        raise Unavailable('no engine checkout given (--source)')
    git = lambda *args: subprocess.run(['git', '-C', str(source), *args], capture_output=True, text=True).stdout.strip()
    if git('rev-parse', 'HEAD') != job['engine']:
        raise Unavailable(f"{source} is not at the editor's commit {job['engine'][:9]}")
    # The template would carry the commit's name without being that commit.
    changed = git('status', '--porcelain', '--untracked-files=no', '--', '.', ':!misc', ':!docs', ':!.github')
    if changed:
        raise Unavailable(f'{source} has changes that are not committed')
    version = emscripten_version()
    if version != job['emscripten']:
        raise Unavailable(f"Emscripten {job['emscripten']} is needed, and " + (f'{version} is installed' if version else 'none was found (EMSDK_ROOT)'))
    given = folder / 'given.build'
    given.write_text(json.dumps(job['profile'], indent='\t'), encoding='utf-8')
    with alone(source):
        subprocess.run([find_bash(), (HERE / 'build-web-profiled.sh').as_posix(), '--profile', given.as_posix(),
                        '--threads', job['threads'], '--out', folder.as_posix()], cwd=source, check=True, stdout=sys.stderr,
                       env={'GODOT_WEBGPU_TESTBED': logs.as_posix(), **os.environ})
    about = {k: v for k, v in job.items() if k != 'profile'}
    about.update(sha256=digest(folder / 'template.zip'))
    (folder / 'template.json').write_text(json.dumps(about, indent=2), encoding='utf-8')


def gh(*args, **options):
    try:
        return subprocess.run(['gh', 'api', *args], capture_output=True, check=True, **options).stdout
    except FileNotFoundError:
        raise Unavailable('the GitHub command line tool `gh` is not installed') from None


def find_artifact(repository, key):
    """The newest artifact of this key that someone who may write to the repository made."""
    found = json.loads(gh(f'repos/{repository}/actions/artifacts?name=profiled-template-{key}&per_page=30'))['artifacts']
    for artifact in found:
        run = artifact.get('workflow_run') or {}
        # A pull request from a fork can upload an artifact of any name.
        if artifact['expired'] or run.get('head_repository_id') != run.get('repository_id') or not run.get('id'):
            continue
        if json.loads(gh(f"repos/{repository}/actions/runs/{run['id']}"))['event'] in ('workflow_dispatch', 'push'):
            return artifact['id']
    return None


def find_run(repository, key):
    runs = json.loads(gh(f'repos/{repository}/actions/workflows/{WORKFLOW}/runs?event=workflow_dispatch&per_page=30'))['workflow_runs']
    return next((r for r in runs if key in r['display_title']), None)


def refusal(error):
    """What GitHub said, without the signature of a download address."""
    lines = error.stderr.decode(errors='replace').strip().splitlines()
    return re.sub(r'\?[^\s"]*', '', lines[-1]) if lines else str(error)


def download(folder, repository, artifact):
    try:
        content = gh(f'repos/{repository}/actions/artifacts/{artifact}/zip')
    except subprocess.CalledProcessError as error:
        raise RuntimeError(f'GitHub Actions has the template, but it cannot be downloaded: {refusal(error)}') from None
    with zipfile.ZipFile(io.BytesIO(content)) as archive:
        for name in FILES:
            (folder / name).write_bytes(archive.read(name))


def build_ci(folder, job, repository, ref=None, timeout=5400, poll=20):
    if not repository:
        raise Unavailable('no GitHub repository known (--repository)')
    key = job['key']
    try:
        artifact = find_artifact(repository, key)
        if not artifact:
            run = find_run(repository, key)
            known = None
            if not run or run['status'] == 'completed':
                known = run and run['id']
                ref = ref or json.loads(gh(f'repos/{repository}'))['default_branch']
                print(f'Asking GitHub Actions in {repository} for the template. It is sent the list of engine classes to leave out.',
                      file=sys.stderr, flush=True)
                inputs = {'profile': json.dumps(job['profile'], separators=(',', ':')), 'engine': job['engine'], 'threads': job['threads'], 'key': key}
                gh('-X', 'POST', f'repos/{repository}/actions/workflows/{WORKFLOW}/dispatches', '--input', '-',
                   input=json.dumps({'ref': ref, 'inputs': inputs}).encode())
            deadline, shown, lost = time.monotonic() + timeout, None, 0
            while not artifact:
                if time.monotonic() > deadline:
                    raise RuntimeError(f'GitHub Actions did not finish the template in {timeout // 60} minutes')
                time.sleep(poll)
                try:
                    run = find_run(repository, key)
                    lost = 0
                except subprocess.CalledProcessError:
                    lost += 1
                    if lost == 15:
                        raise
                    continue
                if not run or run['id'] == known:
                    continue
                if run['html_url'] != shown:
                    shown = run['html_url']
                    print(f'  {shown}', file=sys.stderr, flush=True)
                if run['status'] == 'completed':
                    artifact = find_artifact(repository, key)
                    if not artifact:
                        raise RuntimeError(f"The template build ended with \"{run['conclusion']}\" and no template: {shown}")
        download(folder, repository, artifact)
    except subprocess.CalledProcessError as error:
        raise Unavailable(f"GitHub refused ({refusal(error)}). It takes a repository you can write to that has {WORKFLOW}; "
                          'docs/webgpu-shipping.md shows how to add it to your own') from None


def cache_folder():
    if os.environ.get('GODOT_WEBGPU_TEMPLATES'):
        return Path(os.environ['GODOT_WEBGPU_TEMPLATES'])
    base = os.environ.get('LOCALAPPDATA') if os.name == 'nt' else os.environ.get('XDG_CACHE_HOME')
    return Path(base or Path.home() / '.cache') / 'godot-webgpu' / 'templates'


def origin(source):
    """owner/name of a checkout's GitHub repository."""
    url = subprocess.run(['git', '-C', str(source or HERE), 'remote', 'get-url', 'origin'], capture_output=True, text=True).stdout.strip()
    name = re.search(r'([\w.-]+/[\w.-]+?)(?:\.git)?/?$', url)
    return name and name[1]


def get(profile, engine, threads, source=None, provider='auto', repository=None, cache=None, ref=None):
    """The template of a profile: {'path', 'key', 'from'}, from the cache if it is there."""
    how = recipe()
    key = describe(profile, engine, threads, how)
    job = {'key': key, 'engine': engine, 'threads': threads, **how, 'profile': normalize(profile)}
    cache = Path(cache or cache_folder()).resolve()
    entry = cache / key
    if entry.exists():
        try:
            check(entry, key, profile, engine, threads)
            return {'path': entry / 'template.zip', 'key': key, 'from': 'cache'}
        except (ValueError, KeyError, zipfile.BadZipFile) as error:
            print(f'The cached template {key[:12]} is damaged ({error}); getting it anew.', file=sys.stderr)
            shutil.rmtree(entry)
    cache.mkdir(parents=True, exist_ok=True)
    repository = repository or os.environ.get('GODOT_WEBGPU_TEMPLATE_REPOSITORY') or origin(source)
    providers = {'local': lambda folder: build_local(folder, job, source, cache.parent / 'logs'),
                 'ci': lambda folder: build_ci(folder, job, repository, ref)}
    refused = []
    for name in ('local', 'ci') if provider == 'auto' else (provider,):
        with tempfile.TemporaryDirectory(dir=cache, prefix='.new-') as temporary:
            folder = Path(temporary)
            try:
                providers[name](folder)
            except Unavailable as error:
                refused.append(f'{name}: {error}')
                print(f'Not from {name}: {error}.', file=sys.stderr, flush=True)
                continue
            try:
                check(folder, key, profile, engine, threads)
            except (ValueError, KeyError, zipfile.BadZipFile) as error:
                raise RuntimeError(f'The template from {name} is refused: {error}') from error
            finished = folder / 'entry'
            finished.mkdir()
            for file in FILES:
                (folder / file).rename(finished / file)
            try:
                finished.rename(entry)
            except OSError:  # Another run was first. Both are of the same key.
                check(entry, key, profile, engine, threads)
            return {'path': entry / 'template.zip', 'key': key, 'from': name}
    raise RuntimeError('No way to get the template.\n  ' + '\n  '.join(refused))


def main():
    sys.stdout.reconfigure(errors='backslashreplace')  # Windows' own encoding lacks most letters a path can have.
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--profile', type=Path, required=True)
    parser.add_argument('--engine', required=True)
    parser.add_argument('--threads', choices=('yes', 'no'), required=True)
    parser.add_argument('--source', type=Path)
    parser.add_argument('--from', dest='provider', choices=('auto', 'local', 'ci'), default='auto')
    parser.add_argument('--repository')
    parser.add_argument('--ref', help='branch whose workflow builds it; the default branch if not given')
    parser.add_argument('--cache', type=Path)
    parser.add_argument('--key', action='store_true')
    args = parser.parse_args()
    profile = json.loads(args.profile.read_text(encoding='utf-8'))
    if args.key:
        print(describe(profile, args.engine, args.threads, recipe()))
        return
    result = get(profile, args.engine, args.threads, args.source and args.source.resolve(), args.provider, args.repository, args.cache, args.ref)
    print(f"{result['key'][:12]} from {result['from']}", file=sys.stderr)
    print(result['path'])


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f'profiled-template: {error}')
