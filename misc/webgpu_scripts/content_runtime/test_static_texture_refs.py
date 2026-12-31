"""CPU-only structural and rejection checks with a minimal RSCC table."""
import struct
import unittest

from static_texture_refs import rewrite, unpack, zstd


def string(name):
    b = name.encode() + b'\0'
    return struct.pack('<I', len(b)) + b


def scene():
    header = struct.pack('<5I', 0, 0, 4, 9, 6) + string('PackedScene')
    header += struct.pack('<QI', 0, 3) + bytes(52)
    table = struct.pack('<II', 0, 1) + string('Texture2D') + string('res://other/longer/wall.png')
    table += struct.pack('<QI', 13, 1) + string('local://wall')
    out = header + table
    out += struct.pack('<Q', len(out) + 8) + b'opaque node data'
    part = zstd.ZstdCompressor().compress(out)
    return b'RSCC' + struct.pack('<4I', 2, 4194304, len(out), len(part)) + part + b'RSCC'


class TestAliases(unittest.TestCase):
    def setUp(self):
        self.blob = scene()
        self.source = 'res://other/longer/wall.png'
        self.target = 'res://wall.png'
        self.aliases = {self.source: self.target}
        self.ids = {self.source: 13, self.target: 3}

    def test_disabled(self):
        self.assertEqual(rewrite(self.blob, self.aliases, self.ids), self.blob)

    def test_domain(self):
        for value in [b'RSRC' + self.blob[4:], self.blob[:-4]]:
            with self.assertRaises(ValueError):
                rewrite(value, self.aliases, self.ids, reviewed=True)

    def test_wrong_source(self):
        with self.assertRaises(ValueError):
            rewrite(self.blob, self.aliases, {self.source: 7}, reviewed=True)
        with self.assertRaises(ValueError):
            rewrite(self.blob, {'res://missing': self.target}, self.ids, reviewed=True)

    def test_unchanged_payload(self):
        result = rewrite(self.blob, self.aliases, self.ids, reviewed=True)
        original = unpack(self.blob)[0]
        data = unpack(result)[0]
        self.assertEqual(len(data), len(original))
        self.assertIn(string(self.target) + struct.pack('<Q', 3), data)
        self.assertNotIn(string(self.source), data)
        at = original.index(b'local://wall')
        self.assertEqual(data[at:], original[at:])


if __name__ == '__main__':
    unittest.main()
