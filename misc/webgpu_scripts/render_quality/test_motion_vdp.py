"""Manifest checks run without Torch or ColorVideoVDP installed."""
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from PIL import Image

from motion_vdp import load_shot


class ShotTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.plan = dict(version=1, layout="mono", fps=60, size=[72, 72], crop=[2, 4, 66, 68],
                         display="standard_fhd", frames=[])
        for tick in range(41, 43):
            frame = dict(id=str(tick), tick=tick)
            for arm in ("reference", "candidate"):
                path = self.root / f"{arm}-{tick}.png"
                Image.new("RGB", (72, 72), (tick, int(arm == "candidate"), 0)).save(path)
                frame[arm] = path.name
                frame[arm + "_sha256"] = sha256(path.read_bytes()).hexdigest()
            self.plan["frames"].append(frame)

    def load(self, plan):
        return load_shot(plan, self.root, self.root)

    def test_order_and_crop(self):
        (ref, candidate), report = self.load(self.plan)
        self.assertEqual(ref.shape, (2, 64, 64, 3))
        self.assertEqual(list(ref[0, 0, 0]), [41, 0, 0])
        self.assertEqual(list(candidate[1, 0, 0]), [42, 1, 0])
        self.assertEqual(report["frames"][1]["candidate"], self.plan["frames"][1]["candidate_sha256"])

    def test_bad_shot(self):
        for patch in (dict(version=2), dict(layout="stereo"), dict(crop=[0, 0, 73, 70]),
                      dict(crop=[0, 0, 60, 60]), dict(display="unmeasured"), dict(fps=0),
                      dict(fps=float("nan")), dict(fps=True), dict(frames=self.plan["frames"][:1])):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                self.load({**self.plan, **patch})

    def test_bad_frame(self):
        for patch in (dict(id="41"), dict(tick=43), dict(cut=True), dict(reference="../file.png"),
                      dict(reference_sha256="0" * 64), dict(candidate_sha256="0" * 64),
                      dict(candidate=self.plan["frames"][0]["candidate"],
                           candidate_sha256=self.plan["frames"][0]["candidate_sha256"])):
            plan = deepcopy(self.plan)
            plan["frames"][1].update(patch)
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                self.load(plan)


if __name__ == "__main__":
    unittest.main()
