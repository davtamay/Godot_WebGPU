"""Standalone ordering, validation and determinism tests."""
from collections import Counter
import unittest
import numpy as np
from card_locality import order_cards, fetch_cost


class CardOrder(unittest.TestCase):
    def check(self, triangles):
        original = triangles.copy()
        result = order_cards(triangles)
        self.assertEqual(result.dtype, triangles.dtype)
        self.assertEqual(Counter(map(tuple, original)), Counter(map(tuple, result)))
        np.testing.assert_array_equal(original, triangles)
        np.testing.assert_array_equal(result, order_cards(triangles))
        for width in [16, 32, 64, 128]:
            self.assertLessEqual(fetch_cost(result, width), fetch_cost(original, width))
        return result

    def test_scattered_fans(self):
        faces = np.array([(i, i+j, i+j+1) for j in range(1, 10)
                          for i in range(0, 1200, 12)], dtype='<u2')
        optimized = self.check(faces)
        self.assertLess(fetch_cost(optimized, 32), fetch_cost(faces, 32) * .6)

    def test_degenerate_reversed_and_duplicate(self):
        self.check(np.array([[0, 0, 1], [8, 4, 3], [3, 4, 8], [8, 4, 3]], dtype='<u4'))

    def test_reject_bad_input(self):
        for bad in [np.empty((0, 3)), np.zeros((2, 4)), np.array([[1, 2, -3]]),
                    np.array([[1., 2., 3.]]), np.arange(5)]:
            with self.assertRaises(ValueError):
                order_cards(bad)


if __name__ == '__main__':
    unittest.main()
