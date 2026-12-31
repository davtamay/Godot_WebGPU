import struct
import tempfile
import unittest
from pathlib import Path

import numpy as np

from stream_channel import Channel, contact_fields, write_surface


class StreamChannelTests(unittest.TestCase):
    def test_curve(self):
        rows = [[0, 3, 1, -2], [4, 4, 2, 0], [7, 7, 2, 0.25]]
        channel = Channel(rows)
        for z, *expected in rows:
            np.testing.assert_allclose(channel.sample(z), expected)
        np.testing.assert_allclose(channel.sample(-1), rows[0][1:])
        np.testing.assert_allclose(channel.sample(8), rows[-1][1:])
        step = 1.e-6
        a = (channel.sample(4) - channel.sample(4-step)) / step
        b = (channel.sample(4+step) - channel.sample(4)) / step
        np.testing.assert_allclose(a, b, atol=1.e-6)
        with self.assertRaises(ValueError):
            channel.sample(np.nan)

    def test_invalid(self):
        for data in ([], [[0, 0, 1, 1]], [[0, 0, 1, 1], [0, 4, 2, 1]],
                     [[0, 1, 2, 3], [1, 1, -1, 3]], [[0, 1, 1, 1], [1, 2, 3, np.inf]]):
            with self.assertRaises(ValueError):
                Channel(data)
        with self.assertRaises(ValueError):
            Channel([[0, 1, 20, 1], [1, 1, .1, 2], [2, 1, .1, 3]]).sample(1.5)

    def test_wake(self):
        p = np.array([[0, 0, 0], [-.25, 0, -.25], [-.25, 0, .25], [10, 0, 10]])
        rock = ([0, 0, 0], [.14, .16, .14])
        shadow, wake = contact_fields(p, np.ones(4), [rock])
        self.assertEqual(shadow[0], 1.)
        self.assertEqual(shadow[-1], 0.)
        self.assertEqual(wake[1], 1.)
        self.assertLess(wake[2], wake[1])
        for a, b in zip((shadow, wake), contact_fields(p, np.ones(4), [rock, rock])):
            np.testing.assert_array_equal(a, b)
        with self.assertRaises(ValueError):
            contact_fields(p, np.ones(3), [rock])
        with self.assertRaises(ValueError):
            contact_fields(p, np.ones(4), [([1, 2, 3], [1, 1, 0])])

    def test_layout(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'mesh.bin'
            v = np.eye(3)
            c = np.ones((3, 4))
            write_surface(path, v, [[0, 2, 1]], v, c)
            data = path.read_bytes()
            self.assertEqual(len(data), 12 + 3*56 + 3*4)
            self.assertEqual(struct.unpack('<III', data[:12]), (0x57415431, 3, 3))
            self.assertEqual(struct.unpack('<iii', data[-12:]), (0, 2, 1))
            for tri in ([[0, 1, 3]], [[-1, 0, 1]], [[1., 2., 0.]], [[1, 0]]):
                with self.assertRaises(ValueError):
                    write_surface(path, v, tri, v, c)
            with self.assertRaises(ValueError):
                write_surface(path, v, [[0, 2, 1]], v, c * np.nan)
            self.assertEqual(path.read_bytes(), data)


if __name__ == '__main__':
    unittest.main()
