#!/usr/bin/env python3
"""Unit tests for scripts/build_windows.py."""

from __future__ import annotations

import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from build_windows import (
    build_windows_package,
    render_nsis_script,
    slugify_app_name,
    validate_nsis_brand_string,
)
from test_build_runtime import make_pe_bytes

REPO_ROOT = Path(__file__).resolve().parent.parent


class BuildWindowsTests(unittest.TestCase):
    def test_nsis_script_uses_non_uac_localappdata(self) -> None:
        script = render_nsis_script("DSH Sora", "DSH-Sora.exe", Path("/tmp/src"), Path("/tmp/out.exe"))
        self.assertIn("RequestExecutionLevel user", script)
        self.assertIn("$LOCALAPPDATA\\DSH Sora", script)
        self.assertIn("Unicode True", script)

    def test_nsis_manifest_and_nonempty_guard(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "runtime/node").mkdir(parents=True)
            (root / "runtime/node/node.exe").touch()
            script = render_nsis_script("Example", "app.exe", root, root.parent / "setup.exe")
            self.assertNotIn('RMDir /r', script)
            self.assertNotIn('File /r', script)
            self.assertIn('FindFirst', script)
            self.assertIn('Abort "Please choose an empty', script)
            self.assertIn(r'Delete "$INSTDIR\runtime\node\node.exe"', script)
            self.assertLess(script.index(r'RMDir "$INSTDIR\runtime\node"'), script.index(r'RMDir "$INSTDIR\runtime"'))

    def test_nsis_upgrade_requires_both_files_before_bypassing_abort(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "My-App.exe").touch()
            script = render_nsis_script("My App", "My-App.exe", root, root / "setup.exe")
            guard = script.split("checkEntry:", 1)[1].split("nextEntry:", 1)[0]
            self.assertIn(r"""FindClose $0
    IfFileExists "$INSTDIR\Uninstall.exe" 0 reject
    IfFileExists "$INSTDIR\Uninstall.exe\*.*" reject
    IfFileExists "$INSTDIR\My-App.exe" 0 reject
    IfFileExists "$INSTDIR\My-App.exe\*.*" reject ready
  reject:
    Abort "Please choose an empty""", guard)
            self.assertIn(r'Delete "$INSTDIR\My-App.exe"', script)
            self.assertNotIn("RMDir /r", script)

    def test_nsis_brand_validation_blocks_directive_injection(self) -> None:
        for evil in (
            'Evil"\nExecWait "calc.exe"\n"',
            "Evil\r\nSection",
            'Bad"Quote',
            "Bad$INSTDIR",
            "Bad\\Slash",
            "Bad\x00Null",
            "   ",
        ):
            with self.assertRaises(ValueError, msg=f"expected rejection for {evil!r}"):
                validate_nsis_brand_string(evil, "appName")
            with self.assertRaises(ValueError, msg=f"render_nsis_script must reject {evil!r}"):
                render_nsis_script(evil, "DSH-Sora.exe", Path("/tmp/src"), Path("/tmp/out.exe"))

    def test_slugify_app_name(self) -> None:
        self.assertEqual(slugify_app_name("DSH Sora"), "DSH-Sora")
        self.assertEqual(slugify_app_name("  Acme AI Studio  "), "Acme-AI-Studio")

    def test_build_windows_package_with_prebuilt_runtime_and_overlay(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            t = Path(tmp)
            fake_rt = t / "fake-win-runtime"
            (fake_rt / "node").mkdir(parents=True)
            (fake_rt / "node" / "node.exe").write_bytes(make_pe_bytes())
            (fake_rt / "cordis.base-clean.yml").write_text(
                (REPO_ROOT / "runtime" / "cordis.base-clean.yml").read_text(encoding="utf-8"),
                encoding="utf-8",
            )
            # Non-ASCII filename to prove UTF-8 Bit 11 (0x800) flag is set in ZIP
            (fake_rt / "说明.txt").write_text("utf8 test", encoding="utf-8")

            out_dir = t / "out"
            res = build_windows_package(
                repo_dir=REPO_ROOT,
                preset="minimal",
                overlay_dir=REPO_ROOT / "overlay.example",
                out_dir=out_dir,
                runtime_dir=fake_rt,
                installer=True,
            )

            exe_path = Path(res["exePath"])
            self.assertTrue(exe_path.is_file())
            self.assertEqual(exe_path.name, "Acme-AI-Studio.exe")
            self.assertFalse(list(Path(res["bundleDir"]).rglob("*.bat")), "zero .bat launchers allowed")

            zip_path = Path(res["zipPath"])
            self.assertTrue(zip_path.is_file())
            with zipfile.ZipFile(zip_path, "r") as zf:
                for info in zf.infolist():
                    self.assertTrue(info.flag_bits & 0x800, f"missing UTF-8 Bit 11 on {info.filename}")

            self.assertTrue(res["audit"]["dir"]["ok"])
            self.assertTrue(res["audit"]["zip"]["ok"])
            if res["sevenZPath"]:
                self.assertTrue(Path(res["sevenZPath"]).is_file())
                self.assertTrue(res["audit"]["sevenZ"]["ok"])


if __name__ == "__main__":
    unittest.main()
