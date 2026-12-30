#!/usr/bin/env python3
"""Unit controls for the CPU foliage projection and handoff model."""

import unittest

import foliage_mips
import foliage_route as route
import numpy as np


class RouteTests(unittest.TestCase):
    def test_near_and_far_cutout(self):
        uv = np.array([[0.5, 0.5], [0.0, 0.0], [0.5, 0.9]])
        source = np.array([0.22, 1.0, 1.0])
        result = route.handoff(uv, np.array([1024.0, 4096.0, 4096.0]), source, 0.32, [1.0, 0.5], [32.0, 64.0])
        np.testing.assert_array_equal(result, [0.22, 0.0, 0.0])
        self.assertGreater(route.handoff(uv, np.full(3, 4096.0), source, 0.32, [1.0, 0.5], [32.0, 64.0])[0], 0.32)

    def test_trilinear_uses_clamped_edge(self):
        a = np.array([[0, 100], [200, 255]], dtype=np.uint8)
        b = np.array([[8]], dtype=np.uint8)
        uv = np.array([[0.0, 0.0], [0.5, 0.5], [1.0, 1.0]])
        expected = foliage_mips.bilinear(a, *uv.T).diagonal()
        actual = route.trilinear([a, b], uv, np.array([0.0, 0.5, 1.0]))
        np.testing.assert_allclose(actual * 255, [expected[0], (expected[1] + 8) * 0.5, 8.0])

    def setUp(self):
        self.cards = np.array([[[-1, 1, 0], [-1, -1, 0], [0, 1, 0], [0, -1, 0], [1, 1, 0], [1, -1, 0]]], dtype=float)
        self.raw = b"".join(bytes([0, 0, 0, a]) for a in ([0, 255, 255, 0] * 4 + [255] * 5))

    def test_pixel_grid_and_quad_derivatives(self):
        uv, gradients, pixels = route.raster(self.cards, np.array([0.0, 0.0, 2.0]), np.zeros(3), (8, 8), 90.0)
        self.assertEqual(len(pixels), 16)
        self.assertEqual(len(np.unique(pixels)), 16)
        np.testing.assert_allclose(uv.min(0), [0.125, 0.125])
        np.testing.assert_allclose(uv.max(0), [0.875, 0.875])
        np.testing.assert_allclose(np.abs(gradients[0][:, 0]), 0.25)
        np.testing.assert_allclose(np.abs(gradients[1][:, 1]), 0.25)

    def test_require_far_evidence_and_improvement(self):
        options = dict(frames=3, viewport=(64, 64), angles=(0.0, 0.0), distances=(2.0, 2.0), cutoff=0.5, fov=90.0)
        result = route.evaluate(self.raw, [4, 4], self.cards, **options)
        self.assertIn("handoff_reached", result["failures"])
        self.assertEqual(result["frames"][0]["near_changes"], 0)
        options.update(distances=(32.0, 32.0), span=(0.5, 1.0), extent=(1.0, 0.8))
        result = route.evaluate(self.raw, [4, 4], self.cards, **options)
        self.assertIn("lower_error", result["failures"])
        self.assertIn("max_error", result["failures"])
        options.update(distances=(16.0, 16.0), extent=(1.0, 0.64))
        solid_tail = b"".join(bytes([0, 0, 0, a]) for a in ([0, 0, 255, 255, 255, 255, 0, 0] * 8 + [255] * 21))
        result = route.evaluate(solid_tail, [8, 8], self.cards, **options)
        self.assertTrue(result["pass"])
        options.update(distances=(16.0, 32.0))
        result = route.evaluate(solid_tail, [8, 8], self.cards, **options)
        self.assertIn("max_step", result["failures"])

    def test_invalid_evidence(self):
        for opts in ({"frames": 1}, {"span": [2, 1]}, {"extent": [0, 1]}, {"fov": 180}, {"distances": [0, 10]}):
            with self.assertRaises(ValueError):
                route.evaluate(self.raw, [4, 4], self.cards, **opts)
        self.cards[0, 1, 2] = 1
        with self.assertRaises(ValueError):
            route.evaluate(self.raw, [4, 4], self.cards)


if __name__ == "__main__":
    unittest.main()
