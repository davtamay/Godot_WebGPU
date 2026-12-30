#!/usr/bin/env python3
import importlib.util
import json
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('partition', Path(__file__).with_name('partition-content.py'))
partition = importlib.util.module_from_spec(spec)
spec.loader.exec_module(partition)


class PartitionTest(unittest.TestCase):
    def test_shared_resource_pack_and_multiple_scene_entries(self):
        entries={'project.binary':b'boot','a.tscn':b'a','b.tscn':b'b','shared.tres':b'shared'}
        profile={'bundles':{'scenes':{'resources':['a.tscn','b.tscn'],'scenes':['res://a.tscn','res://b.tscn']},'assets':{'resources':['shared.tres']}}}
        boot,packs=partition.split(entries,profile)
        self.assertEqual(boot,{'project.binary':b'boot'})
        self.assertEqual(packs['assets'],{'shared.tres':b'shared'})
        profile['bundles']['scenes']['scenes'].append('res://outside.tscn')
        with self.assertRaises(ValueError):partition.split(entries,profile)

    def setUp(self):
        self.header = b'GDPC' + struct.pack('<IIIIIQQ', 4, 4, 8, 0, 2, 128, 0) + bytes(64)
        self.entries = {'project.binary': b'project', 'zones/room.tscn.remap': b'[remap]\npath="res://.godot/exported/room.scn"\n',
                        '.godot/exported/room.scn': bytes(range(256)), 'materials/shared.res': b'shared',
                        '.godot/shader_cache/fixture.cache': b'keep shader fidelity'}
        self.profile = {'bundles': {'room': {'scene': 'res://zones/room.tscn'}}}

    def test_opt_in_pack_mount_shell(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            workflow = root / 'workflow'
            source = workflow / 'export'
            source.mkdir(parents=True)
            (source / 'game.pck').write_bytes(partition.write_pack(self.entries, self.header))
            (source / 'game.html').write_text(
                '<script src="game.js"></script>\n<script>\nconst GODOT_CONFIG = {"fileSizes":{},"args":[]};\n'
                'const engine = new Engine(GODOT_CONFIG);\n</script>')
            (source / 'game.service.worker.js').write_text('const CACHED_FILES = [];\n')
            for name in ('game.js', 'game.wasm', 'game.pipelines.pack'):
                (source / name).write_bytes(name.encode())
            inventory = {p.name: partition.sha(p.read_bytes()) for p in source.iterdir()}
            (workflow / 'report.json').write_text(json.dumps(dict(status='passed', source_unchanged=True,
                                                                   engine='fixture', export_sha256=inventory)))
            profile = root / 'profile.json'
            profile.write_text(json.dumps(dict(self.profile, application='example')))
            releases = set()
            for enabled in (False, True):
                out = root / str(enabled)
                flags = ['--verified-mount'] if enabled else []
                subprocess.run([sys.executable, '-B', partition.__file__, workflow, profile, out, *flags],
                               check=True, stdout=subprocess.DEVNULL)
                catalog = json.loads((out / 'content-catalog.json').read_text())
                releases.add(catalog['release'])
                page = (out / 'game.html').read_text()
                script = (out / 'content-store.js').read_bytes()
                self.assertEqual(b'env.GodotVerifiedMount' in script, enabled)
                self.assertEqual('verifiedMount:' in page, enabled)
                if enabled:
                    self.assertEqual(catalog['verified_mount'], partition.sha(script))
                    for gate in ('own_pack', 'recordpipelines', 'requiresWebXR'):
                        self.assertIn(gate, page)
                self.assertIn('content-store.js', (out / 'game.service.worker.js').read_text())
                restored = partition.read_pack((out / 'game.pck').read_bytes())
                restored.update(partition.read_pack((out / catalog['bundles']['room']['url']).read_bytes()))
                self.assertEqual(restored, self.entries)
            self.assertEqual(len(releases), 2)

    def test_partition_conserves_bytes_and_shared_resources(self):
        boot, packs = partition.split(self.entries, self.profile)
        self.assertIn('materials/shared.res', boot)
        self.assertIn('.godot/shader_cache/fixture.cache', boot)
        combined = partition.read_pack(partition.write_pack(boot, self.header))
        for value in packs.values():
            combined.update(partition.read_pack(partition.write_pack(value, self.header)))
        self.assertEqual(combined, self.entries)

    def test_native_data_locality_survives_directory_sorting(self):
        # Real export directories sort names independently of data order.
        entries = {'z.shader': b'first shader', 'a.scene': b'second scene', 'm.shader': b'last shader'}
        data = bytearray(partition.write_pack(entries, self.header))
        at, = struct.unpack_from('<Q', data, 32)
        start, records = at + 4, []
        at = start
        for _ in entries:
            length, = struct.unpack_from('<I', data, at)
            end = at + 4 + length + 36
            records.append(bytes(data[at:end]))
            at = end
        data[start:] = b''.join(sorted(records, key=lambda value: value[4:]))
        decoded = partition.read_pack(data)
        self.assertEqual(list(decoded), list(entries))
        self.assertEqual(partition.read_pack(partition.write_pack(decoded, self.header)), entries)

    def test_directory_before_the_files(self):
        # As the exporter orders it for a game that starts while its pack downloads.
        last = partition.write_pack(self.entries, self.header)
        at, = struct.unpack_from('<Q', last, 32)
        directory, files = last[at:], last[128:at]
        base = 104 + len(directory) + -len(directory) % 16
        data = bytearray(last[:104].ljust(base, b'\0') + files)
        data[104:104 + len(directory)] = directory
        struct.pack_into('<QQ', data, 24, base, 104)
        self.assertEqual(partition.read_pack(data), self.entries)
        struct.pack_into('<Q', data, 24, base - 32)
        with self.assertRaises(ValueError): partition.read_pack(data)
        struct.pack_into('<Q', data, 24, base)
        with self.assertRaises(ValueError): partition.read_pack(data[:-40])

    def test_overlapping_or_missing_entries_rejected(self):
        self.profile['bundles']['duplicate'] = self.profile['bundles']['room']
        with self.assertRaises(ValueError): partition.split(self.entries, self.profile)
        self.profile['bundles'] = {'missing': {'scene': 'res://missing.tscn'}}
        with self.assertRaises(ValueError): partition.split(self.entries, self.profile)

    def test_imported_texture_and_platform_variants_move_with_metadata(self):
        entries = dict(self.entries)
        entries.update({'paint.png.import': b'[remap]\r\npath.s3tc="res://.godot/imported/paint.s3tc.ctex"\r\npath.etc2="res://.godot/imported/paint.etc2.ctex"\r\n\r\n[deps]\r\nsource_file="res://paint.png"\r\n',
                        '.godot/imported/paint.s3tc.ctex': b'desktop texture', '.godot/imported/paint.etc2.ctex': b'mobile texture'})
        self.profile['bundles']['room']['private_resources'] = ['paint.png']
        boot, packs = partition.split(entries, self.profile)
        self.assertNotIn('paint.png.import', boot)
        self.assertIn('.godot/imported/paint.etc2.ctex', packs['room'])
        self.assertIn('.godot/imported/paint.s3tc.ctex', packs['room'])

    def test_import_targets_cannot_escape_or_overlap(self):
        self.entries['paint.png.import'] = b'[remap]\npath="res://../outside.ctex"\n'
        self.profile['bundles']['room']['private_resources'] = ['paint.png']
        with self.assertRaises(ValueError): partition.split(self.entries, self.profile)
        self.entries['paint.png.import'] = b'[remap]\npath="res://.godot/exported/room.scn"\n'
        with self.assertRaises(ValueError): partition.split(self.entries, self.profile)

    def test_unsafe_path_rejected(self):
        with self.assertRaises(ValueError): partition.write_pack({'../escape': b'no'}, self.header)

    def test_corrupt_or_unsupported_pack_rejected(self):
        data = bytearray(partition.write_pack(self.entries, self.header))
        data[130] ^= 1
        with self.assertRaises(ValueError): partition.read_pack(data)
        struct.pack_into('<I', data, 20, 3)
        with self.assertRaises(ValueError): partition.read_pack(data)
        with self.assertRaises(ValueError): partition.read_pack(b'GDPC')


if __name__ == '__main__': unittest.main()
