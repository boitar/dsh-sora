#!/usr/bin/env python3
"""Unit tests for `scripts/brand_icons.py` (macOS .icns + Windows .ico/.syso)."""

from __future__ import annotations

import struct
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_DIR.parent
sys.path.insert(0, str(SCRIPTS_DIR))

from brand_icons import (  # noqa: E402
    ICO_SIZES,
    IMAGE_FILE_MACHINE_AMD64,
    build_macos_icns,
    build_windows_ico,
    build_windows_icon_syso,
    parse_ico_images,
    resolve_brand_svg,
)


class BrandIconsTests(unittest.TestCase):
    def test_resolve_brand_svg_defaults_and_overlay(self) -> None:
        default_svg = resolve_brand_svg(REPO_ROOT)
        self.assertTrue(default_svg.is_file())
        self.assertEqual(default_svg.name, "dsh-sora-logo.svg")

        with tempfile.TemporaryDirectory() as tmp:
            ov = Path(tmp)
            custom = ov / "icon.svg"
            custom.write_text(default_svg.read_text(encoding="utf-8"), encoding="utf-8")
            self.assertEqual(resolve_brand_svg(REPO_ROOT, ov), custom.resolve())

            # brandLogoPath inside overlay.json takes precedence over icon.svg
            alt = ov / "custom-brand.svg"
            alt.write_text(default_svg.read_text(encoding="utf-8"), encoding="utf-8")
            (ov / "overlay.json").write_text(
                '{"schemaVersion": 1, "brand": {"brandLogoPath": "./custom-brand.svg"}}\n',
                encoding="utf-8",
            )
            self.assertEqual(resolve_brand_svg(REPO_ROOT, ov), alt.resolve())

    def test_resolve_brand_svg_rejects_escape_and_absolute_paths(self) -> None:
        default_svg = resolve_brand_svg(REPO_ROOT)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            outside = root / "outside.svg"
            outside.write_text(default_svg.read_text(encoding="utf-8"), encoding="utf-8")
            ov = root / "overlay"
            ov.mkdir()

            # 1. Parent traversal (`../outside.svg`) must be rejected.
            (ov / "overlay.json").write_text(
                '{"schemaVersion": 1, "brand": {"brandLogoPath": "../outside.svg"}}\n',
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "escapes overlay directory"):
                resolve_brand_svg(REPO_ROOT, ov)

            # 2. Absolute path must be rejected even if the file exists.
            (ov / "overlay.json").write_text(
                f'{{"schemaVersion": 1, "brand": {{"brandLogoPath": "{outside.as_posix()}"}}}}\n',
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "must be a relative path"):
                resolve_brand_svg(REPO_ROOT, ov)

            # 3. Symlink inside overlay pointing outside must be rejected.
            symlink_svg = ov / "linked.svg"
            symlink_svg.symlink_to(outside)
            (ov / "overlay.json").write_text(
                '{"schemaVersion": 1, "brand": {"brandLogoPath": "./linked.svg"}}\n',
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "escapes overlay directory"):
                resolve_brand_svg(REPO_ROOT, ov)

    def test_windows_ico_and_coff_syso_structure(self) -> None:
        svg = resolve_brand_svg(REPO_ROOT)
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            ico_path = build_windows_ico(svg, tmp_dir / "AppIcon.ico")
            self.assertTrue(ico_path.is_file())
            images = parse_ico_images(ico_path.read_bytes())
            self.assertEqual(len(images), len(ICO_SIZES))
            # 256px frame must be PNG-compressed
            self.assertTrue(bytes(images[-1]["data"]).startswith(b"\x89PNG\r\n\x1a\n"))

            syso_path = build_windows_icon_syso(ico_path, tmp_dir / "rsrc_windows_amd64.syso")
            raw = syso_path.read_bytes()
            machine, n_sec, _ts, ptr_sym, n_sym, opt_sz, _ch = struct.unpack_from("<HHIIIHH", raw, 0)
            self.assertEqual(machine, IMAGE_FILE_MACHINE_AMD64)
            self.assertEqual(n_sec, 1)
            self.assertEqual(n_sym, 1)
            self.assertEqual(opt_sz, 0)
            self.assertEqual(raw[20:28], b".rsrc\x00\x00\x00")
            self.assertEqual(raw[ptr_sym : ptr_sym + 8], b".rsrc\x00\x00\x00")

    @unittest.skipUnless(sys.platform == "darwin", "macOS iconutil test runs on Darwin")
    def test_macos_icns_generation(self) -> None:
        svg = resolve_brand_svg(REPO_ROOT)
        with tempfile.TemporaryDirectory() as tmp:
            icns_path = build_macos_icns(svg, Path(tmp) / "AppIcon.icns")
            self.assertTrue(icns_path.is_file())
            data = icns_path.read_bytes()
            self.assertEqual(data[:4], b"icns")
            self.assertGreater(len(data), 10_000)


if __name__ == "__main__":
    unittest.main()
