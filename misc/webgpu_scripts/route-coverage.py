#!/usr/bin/env python3
"""Compare what an export contains with what its test routes reached.

    route-coverage.py <game.pck> <project_dir> <reference.json> <routes.json> [report.json]

reference.json is what `capture-startup.mjs ... reference` wrote. Exits with 1, and says why,
when something in the game was not tested and nobody decided that this is fine:

- A scene of the pack that no route put into the scene tree. Reach it, leave it out of the
  export, or give the reason under "unvisited" in the routes file. A scene others inherit from
  counts as reached with any of them.
- A place in a script that can create an engine class whose name is not in the project's files.
  A build profile strips such a class. List what it can create under "creates".

    {"routes": [...],
     "unvisited": {"res://credits.tscn": "only text, looked at by hand"},
     "creates": {"res://spawner.gd: var node = ClassDB.instantiate(kind)": ["Decal", "FogVolume"]}}

Resources nothing loaded are listed as a warning.
"""
import importlib.util
import json
from pathlib import Path
import re
import sys

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('prepare_startup', HERE / 'prepare-startup.py')
startup = importlib.util.module_from_spec(spec)
sys.path.insert(0, str(HERE))
spec.loader.exec_module(startup)

RESOURCES = ('.tres', '.res', '.material', '.mesh', '.anim', '.gdshader', '.theme')
STRING = re.compile(r'"""(?:[^\\]|\\.)*?"""|\'\'\'(?:[^\\]|\\.)*?\'\'\'|"(?:[^"\\\n]|\\.)*"|\'(?:[^\'\\\n]|\\.)*\'|#[^\n]*', re.S)
LITERAL_NAME = re.compile(r'\s*[&^]?"\w*"\s*\)')
# What can create an object from data. Reading ClassDB cannot, except through instantiate().
CREATES = re.compile(r'\b(?:str_to_var|bytes_to_var_with_objects|load_resource_pack|GLTFDocument|FBXDocument|Expression)\b'
                     r'|\bto_native\s*\([^\n]*\btrue\b|\bget_var\s*\(\s*true\b|\.source_code\s*=[^=]')
CLASS_DB = re.compile(r'\bClassDB\b(?:\s*\.\s*(\w+)\s*(\()?)?')
CLASS_DB_CALLS = re.compile(r'class_|can_instantiate$|get_|is_')


def load_routes(value):
    """A plain list of routes is allowed; both parts are then empty."""
    if isinstance(value, list):
        value = {'routes': value}
    if not isinstance(value, dict) or set(value) - {'routes', 'unvisited', 'creates'}:
        raise ValueError('The routes file takes "routes", "unvisited" and "creates"')
    startup.validate_profile(value.get('routes'))
    unvisited, creates = value.get('unvisited', {}), value.get('creates', {})
    if not isinstance(unvisited, dict) or any(not isinstance(r, str) or not r.strip() for r in unvisited.values()):
        raise ValueError('"unvisited" gives a reason for each scene')
    if not isinstance(creates, dict) or any(not isinstance(c, list) or any(not isinstance(n, str) or not n.isidentifier() for n in c)
                                            for c in creates.values()):
        raise ValueError('"creates" gives a list of class names for each place')
    return value['routes'], unvisited, creates


def packed(pck):
    """The project's paths in a pack: all of them, and which are scenes."""
    paths, scenes, extensions = set(), set(), []
    for name, content in startup.packed_files(pck):
        path = 'res://' + name
        if name.startswith('.godot/'):
            continue
        if name.endswith('.gdextension'):
            extensions.append(path)
        if name.endswith(('.remap', '.import')):
            path = path.rsplit('.', 1)[0]
            if name.endswith('.import') and re.search(rb'^type="PackedScene"', content, re.M):
                scenes.add(path)
        paths.add(path)
        if path.endswith(('.tscn', '.scn')):
            scenes.add(path)
    return paths, scenes, extensions


def inherited_scene(text):
    """The scene a text scene extends: its root node is an instance of it."""
    root = re.search(r'^\[node name="(?:[^"\\]|\\.)*"(?P<rest>[^\n]*)\]', text, re.M)
    instance = root and not re.search(r'\bparent="', root['rest']) and re.search(r'\binstance=ExtResource\("([^"]+)"\)', root['rest'])
    if not instance:
        return None
    for resource in re.finditer(r'^\[ext_resource [^\n]*\]', text, re.M):
        if re.search(r'\bid="' + re.escape(instance[1]) + '"', resource[0]):
            path = re.search(r'\bpath="([^"]+)"', resource[0])
            return path and path[1]
    return None


def reached_scenes(entered, project):
    """What was shown, and every scene it is made from by inheritance."""
    reached, waiting = set(), list(entered)
    while waiting:
        path = waiting.pop()
        if path in reached:
            continue
        reached.add(path)
        source = project / path.removeprefix('res://')
        if path.endswith('.tscn') and source.is_file():
            base = inherited_scene(source.read_text(encoding='utf-8', errors='replace'))
            if base:
                waiting.append(base)
    return reached


def computed_classes(source):
    """The lines of a script that can create a class it does not name."""
    # Blank out comments and the inside of texts, keeping every position. A
    # text that can be a class name stays one word, which the project scan finds.
    def blank(match):
        text = match[0]
        if text[0] == '#':
            return ' ' * len(text)
        quote = 3 if text[:3] in ('"""', "\'\'\'") else 1
        body = text[quote:-quote]
        filler = ''.join(c if c == '\n' else 'x' for c in body) if body.isidentifier() or '\n' in body else ' ' * len(body)
        return '"' * quote + filler + '"' * quote

    code = STRING.sub(blank, source)
    places = {match.start() for match in CREATES.finditer(code)}
    for match in CLASS_DB.finditer(code):
        call, opened = match[1], match[2]
        if opened and CLASS_DB_CALLS.match(call):
            continue
        if opened and call == 'instantiate' and LITERAL_NAME.match(code, match.end()):
            continue
        places.add(match.start())
    lines = source.split('\n')
    return sorted({lines[source.count('\n', 0, at)].strip() for at in places})


def scripts(project, paths):
    """The source of every exported script, also of those inside scenes."""
    for path in sorted(paths):
        name = path.removeprefix('res://')
        if name.endswith('.gdc'):
            name = name[:-1]
        file = project / name
        if not file.is_file():
            continue
        if name.endswith('.gd'):
            yield 'res://' + name, file.read_text(encoding='utf-8', errors='replace')
        elif name.endswith(('.tscn', '.tres')):
            text = file.read_text(encoding='utf-8', errors='replace')
            for source in re.finditer(r'^script/source = "((?:[^"\\]|\\.)*)"', text, re.M | re.S):
                yield 'res://' + name, re.sub(r'\\(.)', r'\1', source[1], flags=re.S)


def check(pck, project, reference, value):
    _, unvisited, creates = load_routes(value)
    paths, scenes, extensions = packed(pck)
    entered = set().union(*(r['scenes'] for r in reference))
    reached = reached_scenes(entered, project)
    failures = [f'{path}: extensions are not part of a build profile; export with the full engine' for path in extensions]
    missed = sorted(scenes - reached)
    failures += [f'{path}: no route shows this scene' for path in missed if path not in unvisited]
    failures += [f'{path}: listed under "unvisited", but ' + ('a route shows it' if path in reached else 'the export does not have it')
                 for path in sorted(unvisited) if path not in missed]

    places = set()
    for path, source in scripts(project, paths):
        # Editor plugins are exported with everything else and never run.
        if not re.search(r'^\s*extends\s+Editor\w+', source, re.M):
            places.update(f'{path}: {line}' for line in computed_classes(source))
    failures += [f'{place}\n    can create a class that the project does not name; list the classes under "creates"'
                 for place in sorted(places - set(creates))]
    failures += [f'{place}\n    listed under "creates", but no script has this line' for place in sorted(set(creates) - places)]

    loaded = set().union(*(r.get('loaded', []) for r in reference))
    unused = sorted(p for p in paths if p.endswith(RESOURCES) and p not in loaded)
    classes = set().union(*(r['classes'] for r in reference))
    return {
        'passed': not failures,
        'failures': failures,
        'warnings': [f'{path}: no route loaded it' for path in unused],
        'scenes': {'exported': len(scenes), 'shown': len(scenes & reached), 'unvisited': {p: unvisited[p] for p in missed if p in unvisited}},
        'keep_classes': sorted(classes.union(*creates.values())),
        'creates': creates,
    }


def main(argv):
    if len(argv) not in (5, 6):
        print(__doc__)
        return 2
    report = check(Path(argv[1]), Path(argv[2]), json.loads(Path(argv[3]).read_text(encoding='utf-8')),
                   json.loads(Path(argv[4]).read_text(encoding='utf-8')))
    if len(argv) == 6:
        Path(argv[5]).write_text(json.dumps(report, indent=2), encoding='utf-8')
    for line in report['failures']:
        print('MISSED  ' + line)
    for line in report['warnings']:
        print('note    ' + line)
    scenes = report['scenes']
    print(f"{scenes['shown']} of {scenes['exported']} scenes shown, {len(scenes['unvisited'])} left out with a reason")
    return 0 if report['passed'] else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv))
