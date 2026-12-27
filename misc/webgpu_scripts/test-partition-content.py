#!/usr/bin/env python3
import importlib.util
import struct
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
