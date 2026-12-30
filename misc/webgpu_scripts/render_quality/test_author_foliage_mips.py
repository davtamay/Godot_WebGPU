#!/usr/bin/env python3
"""Standalone CPU controls for the offline cutout mip author."""

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import author_foliage_mips as tool
import foliage_mips as foliage
import numpy as np


def fixture(middle=170):
    # Eight-by-four cutout, two-by-four authored stripe, collapsed solid tail.
    alpha = [0, 0, 255, 255, 255, 255, 0, 0] * 4 + [0, middle, middle, 0] * 2 + [255] * 3
    return b"".join(bytes([i, 2, 3, a]) for i, a in enumerate(alpha))


class AuthorTests(unittest.TestCase):
    def test_preserves_cutout_classes_and_endpoints(self):
        alpha = np.arange(256, dtype=np.uint8)
        for threshold in (3, 82, 128, 253):
            for gain in (128, 192, 256, 300, 384):
                out = tool.scaled(alpha, gain, threshold)
                np.testing.assert_array_equal(alpha >= threshold, out >= threshold)
                np.testing.assert_array_equal(alpha == 0, out == 0)
                np.testing.assert_array_equal(alpha == 255, out == 255)
                self.assertTrue((np.diff(out.astype(int)) >= 0).all())

    def test_address_mode_is_applied_at_edges(self):
        x = np.array([0.0, 1.0])
        y = np.array([0.5])
        line = np.array([[0, 255]], dtype=np.uint8)
        np.testing.assert_allclose(foliage.bilinear(line, x, y, "repeat"), [[127.5, 127.5]])
        np.testing.assert_allclose(foliage.bilinear(line, x, y, "clamp"), [[0, 255]])
        self.assertNotEqual(
            foliage.sampled(line, None, 80, 2, "repeat")[0], foliage.sampled(line, None, 80, 2, "clamp")[0]
        )
        with self.assertRaises(ValueError):
            tool.author(fixture(), 8, 4, 0.5, "mirror", [1])

    def test_selective_repair_and_unmodified_tail(self):
        for mode in ("clamp", "repeat"):
            raw = fixture()
            out, report = tool.author(raw, 8, 4, 0.5, mode, [1])
            self.assertTrue(report["candidate_ready"])
            self.assertFalse(report["before"]["pass"])
            self.assertEqual(report["after"]["address"], mode)
            self.assertEqual(report["after"]["levels"][1]["filtered"], 0.5)
            self.assertEqual(report["untouched_tail"], [2, 3])
            self.assertFalse(report["eighth_lod_transitions"][-1]["gated"])
            self.assertEqual(len(report["eighth_lod_transitions"][0]["after"]), 9)
            self.assertEqual(out[:128], raw[:128])
            self.assertEqual(out[-12:], raw[-12:])
            for component in range(3):
                self.assertEqual(raw[component::4], out[component::4])
            again, recheck = tool.author(out, 8, 4, 0.5, mode, [1])
            self.assertIsNone(again)
            self.assertIn("no_improvement", recheck["failures"])

    def test_invalid_or_impossible_targets(self):
        for levels in ([], [0], [2], [3], [1, 1], [-1], [4]):
            with self.assertRaises(ValueError):
                tool.author(fixture(), 8, 4, 0.5, "clamp", levels)
        for raw in (fixture()[:-1], bytes(len(fixture()))):
            with self.assertRaises(ValueError):
                tool.author(raw, 8, 4, 0.5, "repeat", [1])
        out, report = tool.author(fixture(0), 8, 4, 0.5, "repeat", [1])
        self.assertIsNone(out)
        self.assertIn("1/empty", report["failures"])

    def test_cli_never_overwrites_and_rejections_write_only_report(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "source.rgba"
            out = Path(tmp) / "candidate.rgba"
            report = Path(tmp) / "delta.json"
            source.write_bytes(fixture())

            def run(output):
                args = [
                    "author",
                    str(source),
                    "--size",
                    "8",
                    "4",
                    "--cutoff",
                    ".5",
                    "--address",
                    "clamp",
                    "--levels",
                    "1",
                    "--report",
                    str(report),
                    "--output",
                    str(output),
                ]
                with (
                    patch.object(sys, "argv", args),
                    contextlib.redirect_stdout(io.StringIO()),
                    contextlib.redirect_stderr(io.StringIO()),
                ):
                    return tool.main()

            self.assertEqual(run(source), 2)
            self.assertEqual(run(report), 2)
            self.assertEqual(run(out), 0)
            self.assertTrue(json.loads(report.read_bytes())["candidate_ready"])
            self.assertEqual(run(out), 2)
            self.assertEqual(source.read_bytes(), fixture())
            self.assertNotEqual(out.read_bytes(), fixture())
            report.unlink()
            out.unlink()
            source.write_bytes(fixture(0))
            self.assertEqual(run(out), 1)
            self.assertFalse(out.exists())
            self.assertFalse(json.loads(report.read_bytes())["candidate_ready"])


if __name__ == "__main__":
    unittest.main()
