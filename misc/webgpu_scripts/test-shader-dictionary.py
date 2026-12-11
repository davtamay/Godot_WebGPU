"""Compression must preserve all shader variants, native alternatives and reflection."""
import random
import struct
import unittest
import importlib.util
import json
from pathlib import Path
import tempfile
import brotli
import zstandard as zstd
from shader_dictionary import FLAGS, DIRECTORY, optimize_entries, optimize_export, rewrite_cache, transport_entries


def cache(stages):
    variants = []
    encoder = zstd.ZstdCompressor(level=15)
    for normal, native in stages:
        reflection = struct.pack('<Q14I', 123, *([0] * 14))
        blob = bytearray(b'GRSC' + struct.pack('<4I', 2, 0x4c534757, 2, 1) + reflection)
        code = encoder.compress(normal)
        blob += struct.pack('<4I', 4, len(code), 1, len(normal)) + code
        blob += bytes(-len(blob) % 4)
        code = encoder.compress(native) if native else b''
        blob += struct.pack('<3I', len(native), int(bool(native)), len(code)) + code
        variants.append(struct.pack('<I', len(blob)) + blob)
    # Include an intentionally absent variant.
    return b'GDSC' + struct.pack('<2I', 4, len(variants) + 1) + bytes(4) + b''.join(variants)


class DictionaryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        rng = random.Random(42)
        common = '\n'.join('// ' + ''.join(rng.choices('abcdef0123456789', k=96)) for _ in range(500))
        cls.data = cache([((common + f'\n@compute @workgroup_size(1) fn main_{i}() {{}}').encode(),
                           (common + f'\nenable subgroups; // native {i}').encode() if i % 2 else b'') for i in range(24)])

    def test_preserves_shader_text_metadata_and_other_resources(self):
        entries = {'cache.webgpu.cache': self.data, 'scene.scn': b'unchanged geometry'}
        result, report = optimize_entries(entries)
        self.assertTrue(report['applied'])
        self.assertLess(report['shader_bytes_after'], report['shader_bytes_before'])
        self.assertEqual(result['scene.scn'], entries['scene.scn'])
        self.assertEqual(report['stages'], 36)
        dictionaries = [v for k, v in result.items() if k.startswith(DIRECTORY)]
        self.assertEqual(len(dictionaries), 1)
        self.assertLessEqual(len(dictionaries[0]), 65536)
        decoder = zstd.ZstdDecompressor(dict_data=zstd.ZstdCompressionDict(dictionaries[0]))
        old = zstd.ZstdDecompressor()
        def normalize(blob, flags, size):
            value = decoder.decompress(blob[32:]) if flags == FLAGS else old.decompress(blob)
            self.assertEqual(len(value), size)
            return value, 0
        self.assertEqual(rewrite_cache(entries['cache.webgpu.cache'], normalize), rewrite_cache(result['cache.webgpu.cache'], normalize))
        with self.assertRaises(ValueError):
            optimize_entries(result)

    def test_truncation_and_versions_fail(self):
        for blob in (self.data[:8], self.data[:-1], self.data + b'extra', b'BAD!' + self.data[4:]):
            with self.assertRaises(ValueError):
                rewrite_cache(blob, lambda data, flags, size: (data, flags))

    def test_transport_preserves_all_stages_and_obeys_resident_limit(self):
        entries = {'cache.webgpu.cache': self.data, 'scene.scn': b'unchanged geometry'}
        expanded = transport_entries(entries)
        self.assertEqual(expanded['scene.scn'], entries['scene.scn'])
        def normalize(blob, flags, size):
            raw = zstd.ZstdDecompressor().decompress(blob) if flags else blob
            self.assertEqual(len(raw), size)
            return raw, 0
        self.assertEqual(rewrite_cache(self.data, normalize), expanded['cache.webgpu.cache'])
        self.assertIsNone(transport_entries(entries, max_decoded_bytes=1024))
        self.assertIsNone(transport_entries(entries, max_decoded_bytes=sum(map(len, expanded.values()))-1))

    def test_small_project_keeps_original_representation(self):
        entries = {'one.webgpu.cache': cache([(b'@compute @workgroup_size(1) fn main() {}', b'')])}
        result, report = optimize_entries(entries)
        self.assertFalse(report['applied'])
        self.assertEqual(result, entries)

    def test_larger_dictionary_preserves_stages_and_respects_template_limit(self):
        entries = {'cache.webgpu.cache': self.data, 'scene.scn': b'unchanged geometry'}
        result, report = optimize_entries(entries, max_dictionary_bytes=1048576)
        self.assertTrue(report['applied'])
        self.assertEqual(result['scene.scn'], entries['scene.scn'])
        self.assertLessEqual(report['dictionary_bytes'], 1048576)
        dictionary = next(v for k, v in result.items() if k.startswith(DIRECTORY))
        decoder = zstd.ZstdDecompressor(dict_data=zstd.ZstdCompressionDict(dictionary))
        old = zstd.ZstdDecompressor()
        def normalize(blob, flags, size):
            raw = decoder.decompress(blob[32:]) if flags == FLAGS else old.decompress(blob)
            self.assertEqual(len(raw), size)
            return raw, 0
        self.assertEqual(rewrite_cache(self.data, normalize), rewrite_cache(result['cache.webgpu.cache'], normalize))
        for size in [0, 65537, 2097152]:
            with self.assertRaises(ValueError):
                optimize_entries(entries, max_dictionary_bytes=size)

    def test_final_export_payload_matches_selected_dictionary_or_raw_strategy(self):
        spec = importlib.util.spec_from_file_location('pack_fixture', Path(__file__).with_name('partition-content.py'))
        packs = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(packs)
        header = b'GDPC' + struct.pack('<IIIIIQQ', 4, 4, 8, 0, 2, 128, 0) + bytes(64)
        rng = random.Random(89)
        common = '// ' + ''.join(rng.choices('abcdef0123456789', k=125000))
        raw_friendly = cache([((common + f'\n@compute @workgroup_size(1) fn main_{i}() {{}}').encode(), b'') for i in range(24)])
        for data, limit, strategy in [(self.data, 65536, 'shared-dictionary'),
                                      (self.data, 1048576, 'shared-dictionary'),
                                      (raw_friendly, 65536, 'transport-brotli')]:
            with self.subTest(limit=limit, strategy=strategy), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                original = packs.write_pack({'cache.webgpu.cache': data, 'scene.scn': b'unchanged geometry'}, header)
                (root / 'game.pck').write_bytes(original)
                (root / 'game.pck.br').write_bytes(b'old compressed response')
                (root / 'game.html').write_text('const GODOT_CONFIG = {"fileSizes":{"game.pck":0}};')
                report = optimize_export(root, limit)
                packed = (root / 'game.pck').read_bytes()
                encoded = (root / 'game.pck.br').read_bytes()
                self.assertEqual(brotli.decompress(encoded), packed)
                self.assertEqual(report['strategy'], strategy)
                self.assertEqual(report['.br_bytes_after'], len(encoded))
                entries = packs.read_pack(packed)
                self.assertEqual(entries['scene.scn'], b'unchanged geometry')
                dictionaries = {Path(name).stem: zstd.ZstdDecompressor(dict_data=zstd.ZstdCompressionDict(value))
                                for name, value in entries.items() if name.startswith(DIRECTORY)}
                def normalize(blob, flags, size):
                    raw = dictionaries[blob[:32].hex()].decompress(blob[32:]) if flags == FLAGS else zstd.ZstdDecompressor().decompress(blob) if flags else blob
                    self.assertEqual(len(raw), size)
                    return raw, 0
                self.assertEqual(rewrite_cache(data, normalize), rewrite_cache(entries['cache.webgpu.cache'], normalize))
                config = json.loads((root / 'game.html').read_text().split(' = ', 1)[1].rstrip(';'))
                self.assertEqual(config['fileSizes']['game.pck'], len(packed))


if __name__ == '__main__':
    unittest.main()
