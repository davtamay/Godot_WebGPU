#!/usr/bin/env python3
"""CPU-only controls for the WebGPU quality tools."""

import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import capture_sequence as sequence
import foliage_mips as foliage
import lod_borders as lod
import numpy as np


class FrameTests(unittest.TestCase):
    def setUp(self):
        self.a = np.full((80, 96, 3), 120, dtype=np.uint8)
        self.a[0, 0] = 60
        self.a[0, 48] = 72
        self.plan = {"version": 1, "size": [96, 80], "frames": []}
        self.images = {}

    def check(self, *pairs, maps=None, frame_options=None, **options):
        self.images.clear()
        self.plan["frames"].clear()
        for i, (ref, candidate) in enumerate(pairs):
            key = str(i)
            extra = frame_options[i] if frame_options else {}
            self.plan["frames"].append({"id": key, "reference": key, "candidate": key, **options, **extra})
            self.images["ref", key] = ref
            self.images["trial", key] = candidate

        def read(root, name, size):
            return self.images[root, name], "pinned"

        with patch.object(sequence, "read", side_effect=read):
            return sequence.evaluate(self.plan, "ref", "trial", maps)

    def test_shared_dark_actor(self):
        a = self.a.copy()
        a[10:14, 10:14] = 0
        probes = {
            "mono": {
                "face": {
                    "rect": [10, 10, 14, 14],
                    "max_delta": 0,
                    "min_luma": 30,
                    "dark_below": 15,
                    "max_dark_fraction": 0.1,
                }
            }
        }
        result = self.check((a, a), probes=probes)
        self.assertEqual(result["frames"]["0"]["failures"], ["mono/dim:face", "mono/dark:face"])

    def test_tracked_actor_uses_ambient_anchor(self):
        def at(x):
            return {
                "probes": {
                    "mono": {
                        "face": {
                            "rect": [x, 10, x + 2, 12],
                            "max_delta": 10,
                            "anchor": "wall",
                            "max_step": 6,
                            "max_contrast_delta": 7,
                        },
                        "wall": {"rect": [5, 3, 8, 6], "max_delta": 10},
                    }
                }
            }

        first, second = at(20), at(35)
        a, b = self.a.copy(), self.a.copy()
        a[10:12, 20:22] += 5
        b[10:12, 35:37] -= 5
        pairs = [(self.a, a), (self.a, b)]
        result = self.check(*pairs, frame_options=[first, second])
        self.assertEqual(result["frames"]["1"]["failures"], ["mono/step:face"])
        self.assertTrue(self.check(*pairs, frame_options=[first, dict(second, cut=True)])["pass"])
        a[3:6, 5:8] += 5
        b[3:6, 5:8] -= 5
        self.assertTrue(self.check(*pairs, frame_options=[first, second])["pass"])
        b[3:6, 5:8] += 10
        result = self.check(*pairs, frame_options=[first, second])
        self.assertIn("mono/contrast:face", result["frames"]["1"]["failures"])
        with self.assertRaises(ValueError):
            self.check(*pairs, frame_options=[first, {}])

    def test_optional_flip_fails_closed(self):
        self.plan["flip"] = {"ppd": 67}
        with patch.dict("sys.modules", {"flip_evaluator": None}), self.assertRaisesRegex(ValueError, "Install"):
            self.check((self.a, self.a))
        self.plan["flip"] = {"ppd": 0}
        with self.assertRaises(ValueError):
            self.check((self.a, self.a))

    @unittest.skipUnless(importlib.util.find_spec("flip_evaluator"), "Optional flip-evaluator unavailable")
    def test_flip_eye_maps_and_gates(self):
        self.plan.update(layout="side_by_side", flip={"ppd": 67, "max_local": 0.01, "max_mean": 0.001})
        b = self.a.copy()
        b[20:40, 60:78] = 30
        with tempfile.TemporaryDirectory() as folder:
            maps = Path(folder)
            result = self.check((self.a, b), maps=maps)["frames"]["0"]
            self.assertIn("right/flip:local", result["failures"])
            self.assertIn("right/flip:mean", result["failures"])
            left = np.load(maps / "000000-left.npy", allow_pickle=False)
            right = np.load(maps / "000000-right.npy", allow_pickle=False)
            self.assertEqual(right.shape, (80, 48))
            self.assertLess(left.max(), 0.01)
            self.assertAlmostEqual(right.max(), result["eyes"]["right"]["flip"]["peak"])
            with self.assertRaises(FileExistsError):
                self.check((self.a, b), maps=maps)

    def test_motion_is_not_a_mask(self):
        # A moving dark patch is expected. Losing it for one frame must fail.
        first, second = self.a.copy(), self.a.copy()
        first[20:32, 30:42] = 25
        second[29:41, 57:69] = 25
        self.assertTrue(self.check((first, first), (second, second))["pass"])
        result = self.check((first, first), (second, self.a))
        self.assertIn("mono/local_temporal", result["frames"]["1"]["failures"])
        self.assertEqual(result["frames"]["1"]["eyes"]["mono"]["windows"]["local_temporal"], [57, 29])

    def test_transient_below_static_limits_and_cut(self):
        first, second = self.a.copy(), self.a.copy()
        first[18:30, 18:30] -= 9
        second[18:30, 18:30] += 9
        pairs = [(self.a, first), (self.a, second)]
        self.assertEqual(self.check(*pairs)["frames"]["1"]["failures"], ["mono/local_temporal"])
        self.assertTrue(self.check(*pairs, cut=True)["pass"])

    def test_small_actor_and_hud(self):
        trial = self.a.copy()
        trial[33:36, 38:41] -= 50
        trial[70:] = 0
        self.plan["crop"] = [0, 0, 96, 60]
        self.assertTrue(self.check((self.a, trial))["pass"])
        probes = {"mono": {"face": {"rect": [38, 33, 41, 36], "max_delta": 8}}}
        self.assertEqual(self.check((self.a, trial), probes=probes)["frames"]["0"]["failures"], ["mono/probe:face"])

    def test_stereo_mismatch_with_good_individual_eyes(self):
        a = self.a.copy()
        a[:, 48:] -= 1
        self.plan["layout"] = "side_by_side"
        self.assertTrue(self.check((a, a))["pass"])
        trial = a.copy()
        trial[12:24, 12:24] -= 8
        trial[12:24, 60:72] += 8
        self.assertEqual(self.check((a, trial))["frames"]["0"]["failures"], ["local_stereo"])

    def test_duplicate_eyes(self):
        self.plan["layout"] = "side_by_side"
        same = np.tile(self.a[:, :48], (1, 2, 1))
        with self.assertRaises(ValueError):
            self.check((same, same))
        self.assertIn("duplicate_eyes", self.check((self.a, same))["frames"]["0"]["failures"])

    def test_clipping_detected_without_mean_shift(self):
        a = self.a.copy()
        a[20:32, 20:32] = 251
        b = a.copy()
        b[20:32, 20:32] = 253
        self.assertEqual(self.check((a, b))["frames"]["0"]["failures"], ["mono/clipping_change"])

    def test_per_frame_precision_cap(self):
        trial = self.a.copy()
        trial[19, 21, 0] -= 1
        self.assertTrue(self.check((self.a, trial), max_channel=1)["pass"])
        result = self.check((self.a, trial), max_channel=0)["frames"]["0"]
        self.assertEqual(result["failures"], ["mono/max_channel"])
        self.assertEqual(result["eyes"]["mono"]["changed_pixels"], 1)

    def test_invalid_inputs(self):
        with self.assertRaises(ValueError):
            self.check((self.a, self.a), reference_sha256="different")
        with self.assertRaises(ValueError):
            self.check((self.a, self.a), probes={"left": {}})
        with self.assertRaises(ValueError):
            self.check((self.a, self.a), probes={"mono": {"x": {"rect": [0, 0, 100, 60], "max_delta": 1}}})
        with self.assertRaises(ValueError):
            sequence.read(Path("captures"), "../outside.jpg", self.plan["size"])
        self.plan["limits"] = {"local_stereo": float("nan")}
        with self.assertRaises(ValueError):
            self.check((self.a, self.a))


class FoliageTests(unittest.TestCase):
    @staticmethod
    def pack(*arrays):
        return b"".join(bytes([0, 0, 0, alpha]) for a in arrays for alpha in a)

    def test_cooked_chain_and_far_tail(self):
        raw = self.pack([0, 0, 255, 255] * 2, [0, 255], [128])
        result = foliage.audit(raw, 4, 2, 0.5, min_texels=2)
        self.assertTrue(result["pass"])
        self.assertEqual(result["levels"][0]["half_lod"], 0.5)
        self.assertIn("solid", result["levels"][-1]["flags"])
        self.assertIn("2/solid", foliage.audit(raw, 4, 2, 0.5, min_texels=1)["failures"])

    def test_bilinear_exposes_fragile_alpha(self):
        raw = self.pack([0, 0, 255, 255] * 2, [0, 82], [0])
        result = foliage.audit(raw, 4, 2, 0.32, min_texels=2)
        self.assertEqual(result["first_passing_byte"], 82)
        level = result["levels"][1]
        self.assertEqual(level["center"], 0.5)
        self.assertLess(level["filtered"], 0.30)
        self.assertLess(level["closest_byte_cutoff"], 82)
        self.assertLess(abs(level["coverage_at_closest"] - result["levels"][0]["filtered"]), 0.05)
        self.assertIn("1/step", result["failures"])
        self.assertIn("1/sensitive", result["failures"])

    def test_reject_bad_chain_and_cutoff(self):
        raw = self.pack([0, 255, 255], [0])
        self.assertTrue(foliage.audit(raw, 3, 1, 0.45, min_texels=3)["pass"])
        for payload, cutoff in [(raw + b"0", 0.5), (raw[:-1], 0.5), (raw, float("nan")), (raw, 1)]:
            with self.assertRaises(ValueError):
                foliage.audit(payload, 3, 1, cutoff, min_texels=1)


class BorderTests(unittest.TestCase):
    def setUp(self):
        self.blob = bytearray()
        self.surfaces = []
        self.vertices = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0), (0.5, 0.5, 0)]
        self.full = [[0, 1, 4], [1, 2, 4], [2, 3, 4], [3, 0, 4]]
        self.reduced = [[0, 1, 2], [2, 3, 0]]

    def append(self, data, dtype):
        raw = np.asarray(data, dtype=dtype).tobytes()
        span = [len(self.blob), len(raw)]
        self.blob.extend(raw)
        return span

    def surface(self, points, full, reduced, width=2):
        i = len(self.surfaces)
        self.surfaces.append({
            "scene": "fixture",
            "name": "wall",
            "material": "slot" + str(i),
            "surface": i,
            "points": self.append(points, "<f4"),
            "indices": self.append(full, "<i4"),
            "lods": [[1, self.append(reduced, "<u" + str(width)), width]],
        })

    def check(self):
        return lod.audit({"surfaces": self.surfaces}, self.blob)

    def test_reduced_interior_preserves_material_border(self):
        self.surface(self.vertices, self.full, self.reduced)
        self.surface([(x + 1, y, z) for x, y, z in self.vertices], self.full, self.reduced, 4)
        result = self.check()
        self.assertEqual(result["passed"], 2)
        self.assertEqual([s["borders"]["surface"] for s in result["surfaces"]], [1, 1])

    def test_material_side_lost(self):
        self.surface(self.vertices, self.full, self.reduced[1:])
        self.surface([(x + 1, y, z) for x, y, z in self.vertices], self.full, self.reduced)
        level = self.check()["surfaces"][0]["levels"][0]
        self.assertFalse(level["pass"])
        self.assertEqual(level["missing"]["surface"], 1)
        self.assertGreater(level["added"], 0)

    def test_uv_split_cannot_be_welded_by_position(self):
        # The coincident diagonal uses two independent index pairs.
        points = self.vertices[:4] + [self.vertices[2], self.vertices[0]]
        self.surface(points, [[0, 1, 2], [4, 3, 5]], self.reduced)
        level = self.check()["surfaces"][0]["levels"][0]
        self.assertEqual(level["missing"]["split"], 2)
        self.assertFalse(level["pass"])

    def test_reversed_winding(self):
        self.surface(self.vertices, self.full, [triangle[::-1] for triangle in self.reduced])
        self.assertEqual(self.check()["surfaces"][0]["levels"][0]["missing"]["open"], 4)

    def test_nonmanifold_and_degenerate(self):
        self.surface(self.vertices, self.full, self.reduced + [[0, 2, 4]])
        failures = self.check()["surfaces"][0]["levels"][0]["failures"]
        self.assertIn("nonmanifold", failures)
        self.assertIn("degenerate", failures)

    def test_closed_mesh(self):
        points = self.vertices[:3] + [(0, 0, 1)]
        closed = [[0, 1, 2], [2, 1, 3], [3, 0, 2], [1, 0, 3]]
        self.surface(points, closed, closed)
        self.assertTrue(self.check()["pass"])

    def test_malformed_inventory(self):
        self.surface(self.vertices, self.full, self.reduced)
        with self.assertRaises(ValueError):
            lod.audit({"surfaces": self.surfaces}, self.blob[:-1])
        s = self.surfaces[0]
        s["lods"].append(s["lods"][0])
        with self.assertRaises(ValueError):
            self.check()
        s["lods"] = [[1, self.append([[0, 2, 5]], "<u2"), 2]]
        with self.assertRaises(ValueError):
            self.check()


if __name__ == "__main__":
    unittest.main()
