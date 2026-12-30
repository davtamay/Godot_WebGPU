import math
import unittest
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import ClassVar

from PIL import Image
from reference_pair import CONTRACT, camera_report, qualify


class ReferencePairs(unittest.TestCase):
    route: ClassVar = [0, 1, 0, 0, 1, -1, 60]
    pose: ClassVar = {
        "position": [0, 1, 0],
        "direction": [0, 0, -1],
        "up": [0, 1, 0],
        "horizontal_fov": 91.49284452,
        "vertical_fov": 60,
        "size": [16, 9],
        "scale": 1,
    }

    def test_lens(self):
        self.assertTrue(camera_report(self.route, self.pose, [16, 9])["matched"])
        self.assertFalse(
            camera_report(self.route, dict(self.pose, horizontal_fov=60), [16, 9])[
                "matched"
            ]
        )

    def test_offset_and_roll(self):
        for wrong in (
            {"position": [0.002, 1, 0]},
            {"up": [0, -1, 0]},
            {"scale": 0.7},
            {"applied": False},
        ):
            self.assertFalse(
                camera_report(self.route, dict(self.pose, **wrong), [16, 9])["matched"]
            )
        with self.assertRaises(ValueError):
            camera_report(self.route, dict(self.pose, vertical_fov=math.nan), [16, 9])

    def test_degenerate(self):
        for route in ([0] * 7, [0, 0, 0, 0, 1, 0, 70], [1, 2], [0, 0, 0, 0, 0, 0, 45]):
            with self.assertRaises(ValueError):
                camera_report(route, self.pose, [16, 9])

    def test_unqualified_reference(self):
        with TemporaryDirectory() as folder:
            base = Path(folder)
            path = base / "test.png"
            Image.new("RGB", (16, 9)).save(path)
            spec = {
                "image": "test.png",
                "sha256": sha256(path.read_bytes()).hexdigest(),
                "receipt": self.pose,
                "contract": {key: sha256(key.encode()).hexdigest() for key in CONTRACT},
            }
            manifest = {"reference": spec, "candidate": dict(spec), "route": self.route}
            self.assertTrue(qualify(base, manifest)["eligible_for_review"])
            manifest["candidate"].update(contract={}, receipt=None, sha256="")
            result = qualify(base, manifest)
            self.assertFalse(result["eligible_for_review"])
            self.assertEqual(
                set(result["blockers"]),
                set(CONTRACT) | {"candidate_camera", "candidate_identity"},
            )
