#!/usr/bin/env python3
"""Unit tests for scripts/build_macos_dmg.py."""

from __future__ import annotations

import plistlib
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from build_macos_dmg import (
    build_macos_dmg,
    collect_signable_targets,
    normalize_apple_bundle_versions,
    render_info_plist,
)
from test_build_runtime import make_macho64_bytes

REPO_ROOT = Path(__file__).resolve().parent.parent


class BuildMacosDmgTests(unittest.TestCase):
    def test_render_info_plist_valid_arm64(self) -> None:
        raw = render_info_plist(app_name="DSH Sora", app_id="io.github.dsh-sora.app", executable_name="DSH-Sora")
        parsed = plistlib.loads(raw)
        self.assertEqual(parsed["CFBundleExecutable"], "DSH-Sora")
        self.assertEqual(parsed["CFBundleIdentifier"], "io.github.dsh-sora.app")
        self.assertEqual(parsed["CFBundleShortVersionString"], "0.2.9")
        self.assertEqual(parsed["CFBundleVersion"], "20900")
        self.assertRegex(parsed["CFBundleShortVersionString"], r"^\d+\.\d+\.\d+$")
        self.assertRegex(parsed["CFBundleVersion"], r"^\d+(?:\.\d+){0,2}$")
        self.assertEqual(parsed["DSHSoraReleaseVersion"], "0.2.9")
        self.assertEqual(parsed["CFBundleGetInfoString"], "DSH Sora 0.2.9")
        self.assertEqual(parsed["LSArchitecturePriority"], ["arm64"])
        self.assertTrue(parsed["NSHighResolutionCapable"])

    def test_normalize_apple_bundle_versions_ordering_and_validation(self) -> None:
        rel_rc, short_rc, build_rc = normalize_apple_bundle_versions("0.2.9-rc")
        rel_rc2, short_rc2, build_rc2 = normalize_apple_bundle_versions("0.2.9-rc.2")
        rel_final, short_final, build_final = normalize_apple_bundle_versions("0.2.9")
        self.assertEqual((rel_rc, short_rc), ("0.2.9-rc", "0.2.9"))
        self.assertEqual((rel_rc2, short_rc2), ("0.2.9-rc.2", "0.2.9"))
        self.assertEqual((rel_final, short_final, build_final), ("0.2.9", "0.2.9", "20900"))
        self.assertLess(int(build_rc), int(build_rc2))
        self.assertLess(int(build_rc2), int(build_final))
        self.assertEqual(
            normalize_apple_bundle_versions("0.2.9-rc", build_version="0.2.9")[2],
            "0.2.9",
        )
        with self.assertRaises(ValueError):
            normalize_apple_bundle_versions("0.2.9-rc", build_version="0.2.9-rc")
        with self.assertRaises(ValueError):
            normalize_apple_bundle_versions("not-a-version")

    def test_collect_signable_targets_strict_bottom_up_order(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            app = Path(tmp) / "DSH Sora.app"
            (app / "Contents" / "MacOS").mkdir(parents=True)
            (app / "Contents" / "MacOS" / "DSH-Sora").write_bytes(make_macho64_bytes())
            nested_dir = app / "Contents" / "Resources" / "runtime" / "dsh" / "node_modules" / "koffi"
            nested_dir.mkdir(parents=True)
            (nested_dir / "koffi.node").write_bytes(make_macho64_bytes())
            (app / "Contents" / "Resources" / "runtime" / "node").mkdir(parents=True)
            (app / "Contents" / "Resources" / "runtime" / "node" / "node").write_bytes(make_macho64_bytes())

            targets = collect_signable_targets(app)
            self.assertEqual(targets[0].name, "koffi.node")
            self.assertEqual(targets[-2].name, "DSH-Sora")
            self.assertEqual(targets[-1], app)

    @unittest.skipUnless(sys.platform == "darwin", "DMG creation and codesign require macOS")
    def test_build_macos_dmg_with_prebuilt_runtime(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            t = Path(tmp)
            fake_rt = t / "fake-mac-runtime"
            (fake_rt / "node").mkdir(parents=True)
            # Use a real signed-able arm64 binary by copying /bin/echo or our compiled stub?
            # Even better: build_macos_dmg only signs real Mach-O; let's copy system `/usr/bin/true`
            # or skip fake node? Actually `/bin/echo` on arm64 macOS is Universal (contains arm64)!
            (fake_rt / "node" / "node").write_bytes(Path("/usr/bin/true").read_bytes())
            (fake_rt / "node" / "node").chmod(0o755)
            (fake_rt / "cordis.base-clean.yml").write_text(
                (REPO_ROOT / "runtime" / "cordis.base-clean.yml").read_text(encoding="utf-8"),
                encoding="utf-8",
            )

            out_dir = t / "out"
            res = build_macos_dmg(
                repo_dir=REPO_ROOT,
                preset="minimal",
                out_dir=out_dir,
                runtime_dir=fake_rt,
            )
            self.assertTrue(Path(res["appBundle"]).is_dir())
            self.assertTrue(Path(res["dmgPath"]).is_file())
            self.assertGreaterEqual(res["signedCount"], 3)
            self.assertTrue(res["audit"]["app"]["ok"])
            self.assertTrue(res["audit"]["dmg"]["ok"])


if __name__ == "__main__":
    unittest.main()
