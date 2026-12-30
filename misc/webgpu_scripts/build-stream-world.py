#!/usr/bin/env python3
"""Build bounded scene units and shared asset packs from explicit independent scenes.

This deliberately accepts a conservative text-scene subset. Stateful/scripted
subtrees remain atomic. Connections, inherited scenes, local-to-scene resources,
and cross-unit NodePaths are rejected rather than silently changing semantics.
"""
import argparse
import hashlib
import json
import math
from pathlib import Path
import re
import subprocess


def digest(data):
    return hashlib.sha256(data).hexdigest()


def field(header, key):
    found = re.search(r'\b' + key + r'="([^"]*)"', header)
    return found[1] if found else None


def blocks(text):
    return [(m[1], m[0]) for m in re.finditer(r'^\[(gd_scene|ext_resource|sub_resource|node|connection)[^\n]*\]\n.*?(?=^\[(?:gd_scene|ext_resource|sub_resource|node|connection)\b|\Z)', text, re.M | re.S)]


def refs(text, kind):
    return set(re.findall(kind + r'\("([^"]+)"\)', text))


def checked_path(root, relative):
    result = (root / relative).resolve()
    if not result.is_relative_to(root.resolve()) or result == root.resolve():
        raise ValueError('Path must stay inside project: ' + relative)
    return result


def build(project, plan, output):
    project = project.resolve()
    destination = checked_path(project, output)
    if destination.exists():
        raise ValueError('Generated output must be a new directory')
    generated = {}
    world = {'version': 1, 'settings': plan.get('settings', {}), 'areas': {}, 'cells': {}}
    profile = {'application': plan['application'], 'prefetch': [], 'bundles': {},
               'include_runtime': [output+'/world.json'], 'source_only': []}
    evidence = {'sources': {}, 'nodes': {}, 'resources': {}, 'max_unit_nodes': 0}
    settings = world['settings']
    if type(settings.get('index_native_lods', False)) is not bool:
        raise ValueError('Invalid index_native_lods')
    mode = settings.get('admission_mode', 'off')
    if mode not in ('off', 'time', 'bytes', 'combined'):
        raise ValueError('Invalid admission_mode')
    for key, limit in (('upload_budget_bytes', 2**32), ('max_wait_frames', 600)):
        value = settings.get(key, 1)
        if type(value) is not int or not 1 <= value <= limit:
            raise ValueError('Invalid ' + key)
    # Keep authored cell boundaries identical across the three trials when
    # the same export budget is supplied, even with runtime byte checks off.
    upload_limit = settings.get('upload_budget_bytes') if mode != 'off' else None
    if mode in ('bytes', 'combined') and upload_limit is None:
        raise ValueError('Expected upload_budget_bytes')
    if mode != 'off':
        evidence['admission'] = {'mode': mode, 'unknown': [], 'oversized': []}
    max_nodes = plan.get('max_unit_nodes', 32)
    if not isinstance(max_nodes, int) or not 4 <= max_nodes <= 128:
        raise ValueError('max_unit_nodes must be 4..128')

    for area, spec in plan['areas'].items():
        if not re.fullmatch('[a-z][a-z0-9_-]*', area):
            raise ValueError('Unsafe area ID')
        source = checked_path(project, spec['scene'].removeprefix('res://'))
        text = source.read_text(encoding='utf-8').replace('\r\n', '\n')
        evidence['sources'][spec['scene']] = digest(source.read_bytes())
        profile['source_only'].append(spec['scene'].removeprefix('res://'))
        sections = blocks(text)
        if ''.join(s for _, s in sections).strip() != text.strip():
            raise ValueError('Unsupported scene section')
        if any(kind == 'connection' for kind, _ in sections) or 'resource_local_to_scene = true' in text:
            raise ValueError('Connected/local-to-scene content needs an explicit atomic scene')
        external = {field(s.splitlines()[0], 'id'): s.strip() for kind, s in sections if kind == 'ext_resource'}
        resources = {field(s.splitlines()[0], 'id'): s for kind, s in sections if kind == 'sub_resource'}
        nodes = [s for kind, s in sections if kind == 'node']
        if not nodes or any('instance=' in s.splitlines()[0] for s in nodes):
            raise ValueError('Inherited/instanced scenes must be made explicitly atomic')
        root = nodes[0]
        if field(root.splitlines()[0], 'type') != 'Node3D' or 'script =' in root:
            raise ValueError('Area root must be a plain Node3D')
        relative = f'{output}/{area}'
        resource_paths = {key: f'res://{relative}/resources/{key}.tres' for key in resources}

        def convert(body):
            return re.sub(r'SubResource\("([^"]+)"\)', lambda m: f'ExtResource("sub_{m[1]}")', body)

        def declarations(body):
            result = []
            for key in sorted(refs(body, 'ExtResource')):
                if key.startswith('sub_'):
                    original = key[4:]
                    if original not in resources:
                        raise ValueError('Unknown subresource ' + original)
                    type_ = field(resources[original].splitlines()[0], 'type')
                    result.append(f'[ext_resource type="{type_}" path="{resource_paths[original]}" id="{key}"]')
                elif key in external:
                    result.append(external[key])
                else:
                    raise ValueError('Unknown external resource ' + key)
            return '\n'.join(result)

        dependencies = {}
        for key, section in resources.items():
            body = convert(section.partition('\n')[2]).strip()
            type_ = field(section.splitlines()[0], 'type')
            generated[resource_paths[key][6:]] = f'[gd_resource type="{type_}" format=3]\n\n{declarations(body)}\n\n[resource]\n{body}\n'
            dependencies[key] = refs(section.partition('\n')[2], 'SubResource')
            evidence['resources'][f'{area}/{key}'] = digest(section.partition('\n')[2].strip().encode())

        def closure(keys, visited=None):
            visited = set() if visited is None else visited
            for key in keys:
                if key in visited:
                    continue
                if key not in resources:
                    raise ValueError('Unknown resource dependency')
                visited.add(key)
                closure(dependencies[key], visited)
            return visited

        containers = set(spec.get('containers', []))
        anchors = [root]
        units = {}
        paths = {}
        for section in nodes[1:]:
            header = section.splitlines()[0]
            parent, name = field(header, 'parent'), field(header, 'name')
            if parent is None or name is None:
                raise ValueError('Missing node hierarchy')
            path = name if parent == '.' else parent + '/' + name
            paths[path] = section
            evidence['nodes'][f'{area}/{path}'] = digest(section.strip().encode())
            if path in containers:
                if field(header, 'type') != 'Node3D' or 'script =' in section or refs(section, 'SubResource') or refs(section, 'ExtResource'):
                    raise ValueError('Split containers must be plain resource-free Node3Ds')
                anchors.append(section)
                continue
            base = max((p for p in containers if path.startswith(p + '/')), key=len, default='.')
            suffix = path if base == '.' else path[len(base) + 1:]
            unit = (base, suffix.split('/')[0])
            units.setdefault(unit, []).append((path, section))
        if containers != set(p for p in paths if p in containers):
            raise ValueError('Unknown split container')
        if refs(''.join(anchors), 'SubResource') or refs(''.join(anchors), 'ExtResource'):
            raise ValueError('Area anchors must be resource-free')
        anchor_path = f'{relative}/root.tscn'
        generated[anchor_path] = '[gd_scene format=4]\n\n' + ''.join(anchors)
        world['areas'][area] = {key: value for key, value in spec.items()
                                if key not in ('scene', 'private_resources', 'containers', 'upload_bytes_by_root')}
        world['areas'][area]['root'] = 'res://' + anchor_path
        world['areas'][area]['cells'] = []

        textures = spec.get('private_resources', [])
        texture_ids = {path: f'{area}_asset_{index:02d}' for index, path in enumerate(textures)}
        shared_id, scene_id = area + '_shared', area + '_scenes'
        profile['bundles'][shared_id] = {'resources': [p[6:] for p in resource_paths.values()]}
        profile['bundles'][scene_id] = {'resources': [], 'scenes': []}
        for path, id_ in texture_ids.items():
            profile['bundles'][id_] = {'resources': [path]}

        # Use profiled uploads, never source text or compressed transport sizes.
        # Children inside a declared atomic unit cannot be separated safely.
        costs = spec.get('upload_bytes_by_root', {})
        roots = {members[0][0] for members in units.values()}
        if not isinstance(costs, dict) or set(costs) - roots or any(
                type(size) is not int or not 0 <= size <= 2**32 for size in costs.values()):
            raise ValueError('Invalid upload_bytes_by_root for ' + area)
        batches = []
        for (parent, name), members in units.items():
            if len(members) > max_nodes:
                raise ValueError(f'Atomic subtree {area}/{name} has {len(members)} nodes; declare a plain split container')
            # A NodePath may address a sibling only inside its atomic subtree.
            for node_path, section in members:
                for target in re.findall(r'NodePath\("([^"]*)"\)', section):
                    if not target or target.startswith(':'):
                        continue
                    target = target.split(':')[0]
                    if target.startswith('/'):
                        raise ValueError('Absolute NodePath cannot be split safely')
                    parts = node_path.split('/')
                    for component in target.split('/'):
                        if component == '..':
                            parts.pop()
                        elif component != '.':
                            parts.append(component)
                    unit_root = name if parent == '.' else parent + '/' + name
                    if '/'.join(parts) != unit_root and not '/'.join(parts).startswith(unit_root + '/'):
                        raise ValueError(f'Cross-unit NodePath: {node_path} -> {target}')
            transform = re.search(r'^transform = Transform3D\(([^)]+)\)', members[0][1], re.M)
            position = [0.0, 0.0, 0.0] if not transform else [float(v) for v in transform[1].split(',')][-3:]
            # Declared dynamic containers use their authored movement bounds.
            if parent in containers:
                position = [(lo + hi) * .5 for lo, hi in zip(*spec['bounds'])]
            band = math.floor(position[2] / spec.get('cell_size', 8))
            cost = costs.get(members[0][0])
            batch = next((b for b in reversed(batches)
                          if b['parent'] == parent and b['band'] == band and len(b['members']) + len(members) <= max_nodes
                          and (upload_limit is None or (cost is not None and b['cost'] is not None
                                                       and b['cost'] + cost <= upload_limit))), None)
            if batch is None:
                batch = {'parent': parent, 'band': band, 'members': [], 'positions': [], 'cost': 0}
                batches.append(batch)
            batch['cost'] = batch['cost'] + cost if batch['cost'] is not None and cost is not None else None
            batch['members'].extend(members)
            batch['positions'].append(position)

        for index, batch in enumerate(batches):
            id_ = f'{area}_{index:03d}'
            body = ''.join(section for _, section in batch['members'])
            used = closure(refs(body, 'SubResource'))
            ext = refs(body + ''.join(resources[key] for key in used), 'ExtResource')
            private = [texture_ids[p] for p in textures if any(field(external[key].splitlines()[0], 'path') == 'res://' + p for key in ext)]
            parent = batch['parent']
            if parent != '.':
                body = re.sub(r'parent="' + re.escape(parent) + r'(?:/([^"]*))?"', lambda m: 'parent="' + (m[1] if m[1] else '.') + '"', body)
            body = convert(body)
            scene_path = f'{relative}/cells/{id_}.tscn'
            generated[scene_path] = f'[gd_scene format=4]\n\n{declarations(body)}\n\n[node name="StreamUnit" type="Node3D"]\n\n{body}'
            profile['bundles'][scene_id]['resources'].append(scene_path)
            profile['bundles'][scene_id]['scenes'].append('res://' + scene_path)
            padding = spec.get('bounds_padding', 10)
            bounds = spec['bounds'] if parent in containers else [[min(p[axis] for p in batch['positions']) - padding for axis in range(3)], [max(p[axis] for p in batch['positions']) + padding for axis in range(3)]]
            world['cells'][id_] = {'area': area, 'scene': 'res://' + scene_path, 'bundle': scene_id,
                                  'dependencies': [shared_id, *private], 'parent': parent, 'bounds': bounds,
                                  'nodes': len(batch['members']), 'paths': [p for p, _ in batch['members']]}
            world['areas'][area]['cells'].append(id_)
            if mode != 'off':
                if batch['cost'] is None:
                    evidence['admission']['unknown'].append(id_)
                else:
                    if batch['cost'] > 2**32:
                        raise ValueError('Cell upload estimate exceeds 4 GiB. Set an export budget to split ' + id_)
                    world['cells'][id_]['upload_bytes'] = batch['cost']
                    if upload_limit and batch['cost'] > upload_limit:
                        evidence['admission']['oversized'].append(id_)
            evidence['max_unit_nodes'] = max(evidence['max_unit_nodes'], len(batch['members']))
        profile['prefetch'].extend([scene_id, shared_id, *texture_ids.values()])

    # Catch accidental duplicate ownership in the generated bundle plan.
    assignments = [p for item in profile['bundles'].values() for p in item['resources']]
    if len(assignments) != len(set(assignments)):
        raise ValueError('Resources assigned to multiple packs')
    world['content'] = profile
    generated[f'{output}/world.json'] = json.dumps(world, indent=2) + '\n'
    generated[f'{output}/content.json'] = json.dumps(profile, indent=2) + '\n'
    evidence['generated'] = {name: digest(data.encode()) for name, data in generated.items()}
    generated[f'{output}/provenance.json'] = json.dumps(evidence, indent=2) + '\n'
    for name, data in generated.items():
        target = checked_path(project, name)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(data, encoding='utf-8', newline='\n')
    return {'areas': len(world['areas']), 'units': len(world['cells']), 'files': len(generated), 'max_unit_nodes': evidence['max_unit_nodes'], 'original_nodes': len(evidence['nodes'])}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('project', type=Path)
    parser.add_argument('plan', type=Path)
    parser.add_argument('output', help='New project-relative generated directory')
    parser.add_argument('--editor', type=Path, help='Measure geometry bounds with the matching native editor')
    args = parser.parse_args()
    result = build(args.project, json.loads(args.plan.read_text()), args.output)
    if args.editor:
        script = Path(__file__).with_name('content_runtime')/'measure_stream_bounds.gd'
        # A nested Windows editor may lose the menu worker's inherited output
        # handles. Forward its actual measurement before recording provenance.
        measured = subprocess.run(
            [str(args.editor), '--headless', '--path', str(args.project), '--script', str(script),
             '--', 'res://' + args.output + '/world.json', str(args.plan.resolve())],
            capture_output=True, text=True)
        output = measured.stdout + measured.stderr
        if measured.returncode or 'ERROR:' in output or 'STREAM_BOUNDS ' not in measured.stdout:
            raise RuntimeError('World bounds measurement failed.\n' + output[-3000:])
        print(output.strip())
        receipt = args.project/args.output/'provenance.json'
        evidence = json.loads(receipt.read_text())
        name = args.output+'/world.json'
        evidence['generated'][name] = digest((args.project/name).read_bytes())
        evidence['geometry_bounds_measured'] = True
        receipt.write_text(json.dumps(evidence,indent=2)+'\n')
    print(json.dumps(result))
