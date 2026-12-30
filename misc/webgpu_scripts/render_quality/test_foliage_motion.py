import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
from foliage_motion import evaluate, track
from PIL import Image


class FoliageMotion(unittest.TestCase):
    def test_step(self):
        self.assertEqual(track([2, 6] * 10)["p95"], 100)
        self.assertEqual(track([5] * 20)["peak"], 0)
        for bad in [[2] * 19, [2, 0] * 10, [float("nan")] * 20]:
            with self.assertRaises(ValueError):
                track(bad)

    def test_missing_frames(self):
        with self.assertRaises(ValueError):
            evaluate(Path("."), {"shots": {}})

    def test_changed_shadow_or_motion(self):
        with TemporaryDirectory() as folder:
            base = Path(folder)
            a = np.zeros((6, 6, 4), dtype=np.uint8)
            a[2:4, 2:4, 3] = 255
            Image.fromarray(a).save(base / "a.png")
            a[1:2, 1:3, 3] = 255
            Image.fromarray(a).save(base / "b.png")
            a[:, :, :] = 255
            a[2:4, 2:4, 1] = 80
            Image.fromarray(a).save(base / "shadow.png")
            a[1, 1, 1] = 200
            Image.fromarray(a).save(base / "moving.png")
            test = {
                "shots": {"pine": [["a.png", "a.png"]] * 20},
                "receivers": [["shadow.png", "shadow.png"]],
            }
            self.assertFalse(evaluate(base, test)["review"])
            test["receivers"][0][1] = "moving.png"
            self.assertEqual(
                evaluate(base, test)["receivers"][0]["shadow_mask_changes"], 1
            )
            test["receivers"][0][1] = "shadow.png"
            test["shots"]["pine"][4] = ["a.png", "b.png"]
            self.assertTrue(evaluate(base, test)["review"])
            test["shots"]["pine"][4] = ["a.png", "shadow.png"]
            with self.assertRaises(ValueError):
                evaluate(base, test)
