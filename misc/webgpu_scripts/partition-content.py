#!/usr/bin/env python3
"""Partition a validated PCK into boot + immutable scene packs, preserving every resource byte."""
import argparse
import hashlib
import html
import json
from pathlib import Path
import re
import shutil
import struct
import brotli
import gzip

HERE = Path(__file__).resolve().parent


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'))


def sha(data):
    return hashlib.sha256(data).hexdigest()


def safe_path(name):
    return bool(name) and '\\' not in name and ':' not in name and not name.startswith('/') and all(p not in ('', '.', '..') for p in name.split('/'))


def read_pack(data):
    if len(data) < 108 or data[:4] != b'GDPC' or struct.unpack_from('<I', data, 4)[0] != 4 or struct.unpack_from('<I', data, 20)[0] != 2:
        raise ValueError('Only unencrypted, non-sparse, relative-base PCK v4 is supported')
    base, directory = struct.unpack_from('<QQ', data, 24)
    # The exporter puts the directory first, for a game that starts while its
    # pack downloads; write_pack() and other exports put it last.
    first = directory < base
    if not 104 <= min(base, directory) <= max(base, directory) <= len(data) or directory > len(data) - 4:
        raise ValueError('Invalid PCK bounds')
    end = len(data) if first else directory
    count, = struct.unpack_from('<I', data, directory)
    at, entries, offsets = directory + 4, {}, {}
    for _ in range(count):
        length, = struct.unpack_from('<I', data, at)
        at += 4
        if not 0 < length <= 16384 or at + length + 36 > len(data):
            raise ValueError('Invalid directory entry')
        name = data[at:at + length].rstrip(b'\0').decode('utf-8')
        at += length
        offset, size, checksum, flags = struct.unpack_from('<QQ16sI', data, at)
        at += 36
        if flags or not safe_path(name) or name in entries or offset + base + size > end:
            raise ValueError('Unsupported or invalid PCK entry')
        content = data[base + offset:base + offset + size]
        if hashlib.md5(content).digest() != checksum:
            raise ValueError(f'PCK checksum mismatch: {name}')
        entries[name] = content
        offsets[name] = offset
    if first and at > base:
        raise ValueError('The PCK directory overlaps the files')
    # A native directory is sorted by name, but its data is grouped by export
    # order. Keep that locality: re-sorting shader blobs worsens Brotli ratio.
    return {name: entries[name] for name in sorted(entries, key=offsets.get)}


def write_pack(entries, source_header):
    data = bytearray(source_header[:104])
    data += bytes(128 - len(data))
    struct.pack_into('<Q', data, 24, 128)
    directory = bytearray(struct.pack('<I', len(entries)))
    for name, content in entries.items():
        if not safe_path(name):
            raise ValueError('Unsafe PCK path')
        encoded = name.encode('utf-8')
        encoded += bytes(-len(encoded) % 4)
        directory += struct.pack('<I', len(encoded)) + encoded
        directory += struct.pack('<QQ16sI', len(data) - 128, len(content), hashlib.md5(content).digest(), 0)
        data += content
        data += bytes(-len(data) % 32)
    struct.pack_into('<Q', data, 32, len(data))
    return bytes(data + directory)


def split(entries, profile):
    boot, packs = dict(entries), {}
    for bundle_id, spec in profile['bundles'].items():
        if not re.fullmatch('[a-z][a-z0-9_-]*', bundle_id):
            raise ValueError('Invalid bundle ID')
        scene = spec.get('scene', '').removeprefix('res://')
        if scene and (not spec['scene'].startswith('res://') or not safe_path(scene)):
            raise ValueError('Invalid scene path')
        selected_names = ([scene] if scene else []) + spec.get('private_resources', []) + spec.get('resources', [])
        if not selected_names or len(selected_names) != len(set(selected_names)):
            raise ValueError('A bundle requires distinct resources')
        for entry in spec.get('scenes', []):
            if not entry.startswith('res://') or entry[6:] not in selected_names:
                raise ValueError('Scene entry must belong to its bundle')
        # Shared materials/scripts/textures stay in boot. Scene packs must not
        # reference each other. Additional private resources are explicit.
        selected = {}
        for name in selected_names:
            if not safe_path(name):
                raise ValueError('Invalid private resource path')
            remap = next((name + suffix for suffix in ('.remap', '.import') if name + suffix in entries), None)
            if remap:
                metadata = entries[remap].decode('utf-8')
                section = re.search(r'^\[remap\]\s*\n(.*?)(?=^\[|\Z)', metadata, re.M | re.S)
                targets = re.findall(r'^path(?:\.[A-Za-z0-9_]+)?="res://([^"\r\n]+)"\r?$', section[1] if section else '', re.M)
                if not targets or any(not safe_path(target) for target in targets):
                    raise ValueError(f'Unsupported remap/import: {name}')
                names = [remap, *dict.fromkeys(targets)]
                if name in entries: names.append(name)
            else:
                names = [name]
            for path in names:
                if path not in boot:
                    raise ValueError(f'Missing or overlapping resource: {path}')
                selected[path] = boot.pop(path)
        packs[bundle_id] = selected
    return boot, packs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('workflow', type=Path)
    parser.add_argument('profile', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--startup-prefetch-budget', type=int, default=0,
                        help='Maximum Brotli bytes of optional content to warm alongside core downloads (default: 0)')
    parser.add_argument('--gpu-profile', action='store_true',
                        help='Diagnostic export: enable native per-pass GPU timestamps and stdout reports (adds profiling overhead)')
    parser.add_argument('--verified-mount', action='store_true',
                        help='Enable exclusive WebGPU pack ownership on demand with ?own_pack=1')
    args = parser.parse_args()
    if not 0 <= args.startup_prefetch_budget <= 8 * 1024 * 1024:
        raise ValueError('Startup prefetch budget must be between zero and 8 MiB')
    workflow, output = args.workflow.resolve(strict=True), args.output.resolve()
    report = json.loads((workflow / 'report.json').read_text())
    profile = json.loads(args.profile.read_text())
    if output.exists() or output.is_relative_to(workflow):
        raise ValueError('Output must be a new directory outside the workflow')
    if report.get('status') != 'passed' or not report.get('source_unchanged'):
        raise ValueError('Native preparation must pass first')
    source = workflow / 'export'
    inventory = {p.name: sha(p.read_bytes()) for p in source.iterdir() if p.is_file()}
    if inventory != report['export_sha256']:
        raise ValueError('Native export changed after verification')
    if not re.fullmatch('[a-z][a-z0-9_-]*', profile['application']) or not profile['bundles']:
        raise ValueError('Application and at least one bundle are required')
    raw = (source / 'game.pck').read_bytes()
    entries = read_pack(raw)
    for path in profile.get('source_only', []):
        if any(name in entries for name in (path,path+'.remap',path+'.import')):
            raise ValueError('Authoring-only content was shipped; prepare with --content-profile: '+path)
    boot_entries, selections = split(entries, profile)
    boot = write_pack(boot_entries, raw)
    packs = {key: write_pack(value, raw) for key, value in selections.items()}
    compressed_packs = {key: brotli.compress(data, quality=11) for key, data in packs.items()}
    # Byte conservation, including all shader caches and scene/material payloads.
    reconstructed = read_pack(boot)
    for data in packs.values():
        reconstructed.update(read_pack(data))
    if reconstructed != entries:
        raise ValueError('Resource byte conservation failed')
    prefetch = profile.get('prefetch', [])
    if not isinstance(prefetch, list) or any(not isinstance(key, str) or key not in packs for key in prefetch) or len(set(prefetch)) != len(prefetch):
        raise ValueError('Invalid prefetch plan')
    startup_prefetch, startup_bytes = [], 0
    for key in prefetch:
        size = len(compressed_packs[key])
        if startup_bytes + size <= args.startup_prefetch_budget:
            startup_prefetch.append(key)
            startup_bytes += size
    catalog = {'version': 1, 'application': profile['application'], 'engine': report['engine'], 'prefetch': prefetch,
               'startup_prefetch': startup_prefetch,
               'boot_sha256': sha(boot), 'pipeline_sha256': inventory['game.pipelines.pack'], 'bundles': {}}
    if args.gpu_profile:
        # Keep diagnostic and ordinary shells distinct even with identical assets.
        catalog['diagnostics'] = {'gpu_profile': True}
    store = (HERE / 'content_runtime/content-store.js').read_bytes()
    if args.verified_mount:
        # Keep the verified producer and its capability in one cached shell asset.
        store = (HERE / 'verified_pack/mount.js').read_bytes() + b'\n' + store
        catalog['verified_mount'] = sha(store)
    for key, data in packs.items():
        digest = sha(data)
        catalog['bundles'][key] = {'url': f'objects/{digest}.pck', 'sha256': digest,
                                   'bytes': len(data), 'scene': profile['bundles'][key].get('scene', ''),
                                   'scenes': profile['bundles'][key].get('scenes', [])}
    catalog['release'] = sha(canonical(catalog).encode())
    shutil.copytree(source, output)
    (output / 'objects').mkdir()
    for key, data in packs.items():
        target = output / catalog['bundles'][key]['url']
        target.write_bytes(data)
        target.with_suffix('.pck.br').write_bytes(compressed_packs[key])
    (output / 'game.pck').write_bytes(boot)
    (output / 'game.pck.br').write_bytes(brotli.compress(boot, quality=11, lgwin=24))
    # An export in gzip mode has the loader fetch game.pck.gz itself and decode
    # it, which is the mode a broken download can resume in. Keep that copy
    # in step with the new boot pack; otherwise remove any stale one.
    if (source / 'game.pck.gz').exists():
        (output / 'game.pck.gz').write_bytes(gzip.compress(boot, compresslevel=9, mtime=0))
    else:
        (output / 'game.pck.gz').unlink(missing_ok=True)
    (output / 'content-catalog.json').write_text(canonical(catalog), encoding='utf-8')
    (output / 'content-store.js').write_bytes(store)
    shutil.copy2(HERE / 'content_runtime/content-bootstrap.js', output / 'content-bootstrap.js')
    page = (output / 'game.html').read_text(encoding='utf-8')
    match = re.search(r'const GODOT_CONFIG = (.*);', page)
    if not match:
        raise ValueError('Unsupported HTML shell')
    config = json.loads(match[1])
    config['fileSizes']['game.pck'] = len(boot)
    config.pop('mainPackStart', None)  # Written anew, in another order.
    config.pop('mainPackScene', None)
    # The engine loader hands the large files to Background Fetch on a first
    # visit; this export's worker answers from it (see background_download.js).
    config['backgroundDownload'] = True
    if args.gpu_profile and '--gpu-profile' not in config['args']:
        config['args'].append('--gpu-profile')
    page = page[:match.start(1)] + canonical(config) + page[match.end(1):]
    anchor = 'const engine = new Engine(GODOT_CONFIG);'
    if page.count(anchor) != 1:
        raise ValueError('Unsupported engine bootstrap')
    # Embed the pinned catalog: no extra request or mutable "latest" pointer.
    page = page.replace('<script src="game.js">', '<script src="content-store.js"></script>\n<script src="content-bootstrap.js"></script>\n<script src="game.js">')
    options = ''
    if args.verified_mount:
        options = (', location.href, {verifiedMount: !GODOT_CONFIG.requiresWebXR && '
                   'new URLSearchParams(location.search).get("own_pack") === "1" && '
                   '!new URLSearchParams(location.search).has("recordpipelines") && '
                   '{engine, api: window.GodotVerifiedMount}}')
    page = page.replace(anchor, anchor + '\nwindow.GodotContentStore = createGodotContentStore(' + canonical(catalog).replace('<', '\\u003c') + ', (path, bytes) => engine.copyToFS(path, bytes)' + options + ');\ninstallGodotContentBootstrap(engine, GODOT_CONFIG, window.GodotContentStore);')
    (output / 'game.html').write_text(page, encoding='utf-8')
    worker = (output / 'game.service.worker.js').read_text()
    match = re.search(r'const CACHED_FILES = (.*);', worker)
    if not match: raise ValueError('Unsupported PWA shell')
    cached_files = json.loads(match[1]) + ['content-store.js', 'content-catalog.json', 'content-bootstrap.js']
    worker_template = (HERE / 'content_runtime/content-service-worker.js').read_text()
    worker_config = {'version': catalog['release'] + '-' + sha(worker_template.encode())[:12], 'page': 'game.html',
                     'runtime': {'file':'game.wasm','sha256':inventory['game.wasm'],'bytes':(source/'game.wasm').stat().st_size},
                     'offline': 'game.offline.html', 'isolation': config.get('ensureCrossOriginIsolationHeaders', False),
                     'files': sorted({*cached_files, *(p.name for p in output.iterdir() if p.is_file() and p.name != 'game.service.worker.js')}),
                     'shell': cached_files,
                     # Large files a first visit hands to Background Fetch, with the
                     # bytes each puts on the wire (its brotli copy, when the export
                     # has one) so the page can show the browser's progress.
                     'background': [{'file': name, 'bytes': (output / name).stat().st_size,
                                     'wire': ((output / (name + '.br')) if (output / (name + '.br')).exists() else (output / name)).stat().st_size}
                                    for name in ('game.wasm', 'game.pck', 'game.pipelines.pack') if (output / name).exists()],
                     'title': html.unescape(title[1].strip()) if (title := re.search(r'<title>(.*?)</title>', page, re.S)) else profile['application'], 'icon': 'game.icon.png' if (output / 'game.icon.png').exists() else ''}
    worker = worker_template.replace('__CONFIG__', canonical(worker_config).replace('<', '\\u003c'))
    (output / 'game.service.worker.js').write_text(worker)
    # No stale negotiated compressed variants after transforming the shell.
    for name in ('game.html', 'game.service.worker.js', 'content-store.js', 'content-catalog.json', 'content-bootstrap.js'):
        for suffix in ('.br', '.gz'):
            (output / (name + suffix)).unlink(missing_ok=True)
    result = {'status': 'partitioned; browser validation required', 'native_workflow': str(workflow),
              'diagnostics': catalog.get('diagnostics', {}),
              'startup_prefetch': startup_prefetch, 'startup_prefetch_brotli_bytes': startup_bytes,
              'startup_prefetch_budget_bytes': args.startup_prefetch_budget,
              'resource_bytes_preserved': True, 'release': catalog['release'], 'engine': report['engine'],
              'original_pck_bytes': len(raw), 'boot_pck_bytes': len(boot),
              'original_pck_brotli_bytes': (source / 'game.pck.br').stat().st_size if (source / 'game.pck.br').exists() else None,
              'boot_pck_brotli_bytes': (output / 'game.pck.br').stat().st_size,
              'bundles': catalog['bundles'], 'native_export_sha256': inventory,
              'bundle_delivery': {key: {'decoded_bytes':len(data),'brotli_bytes':(output/catalog['bundles'][key]['url']).with_suffix('.pck.br').stat().st_size,
                                       'resource_count':len(selections[key]),'texture_bytes':sum(len(value) for name,value in selections[key].items() if name.endswith('.ctex'))}
                                  for key,data in packs.items()},
              'export_sha256': {p.relative_to(output).as_posix(): sha(p.read_bytes()) for p in output.rglob('*') if p.is_file()}}
    (output.parent / (output.name + '-partition.json')).write_text(json.dumps(result, indent=2))
    print(json.dumps({key: result[key] for key in ['status', 'release', 'original_pck_bytes', 'boot_pck_bytes', 'original_pck_brotli_bytes', 'boot_pck_brotli_bytes', 'bundles']}, indent=2))


if __name__ == '__main__':
    main()
