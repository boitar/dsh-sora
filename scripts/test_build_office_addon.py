#!/usr/bin/env python3
"""Unit tests for scripts/build_office_addon.py."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from build_common import find_symlinks
from build_office_addon import build_office_addon

REPO_ROOT = Path(__file__).resolve().parent.parent


class BuildOfficeAddonTests(unittest.TestCase):
    def test_build_office_addon_manifest_and_mount_scripts_both_platforms(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            for platform, expected_script in (
                ("win32-x64", "mount-addon.ps1"),
                ("darwin-arm64", "mount-addon.sh"),
            ):
                out_dir = Path(tmp) / platform
                res = build_office_addon(
                    repo_dir=REPO_ROOT,
                    platform=platform,
                    out_dir=out_dir,
                    offline_manifest_only=True,
                )
                stage = Path(res["stageDir"])
                self.assertEqual(find_symlinks(stage), [])
                self.assertTrue((stage / expected_script).is_file())
                self.assertIn("DSH_PRIMARY_RUNTIME", (stage / expected_script).read_text(encoding="utf-8"))
                self.assertTrue((stage / "LICENSE").is_file())
                self.assertTrue((stage / "THIRD_PARTY_NOTICES.md").is_file())

                manifest = json.loads((stage / "addon-manifest.json").read_text(encoding="utf-8"))
                self.assertEqual(manifest["platform"], platform)
                self.assertEqual(manifest["primaryRuntimeEnv"], "DSH_PRIMARY_RUNTIME")
                self.assertIn("libreoffice-kit-", manifest["libreoffice"]["platformHint"])

                zip_path = Path(res["zipPath"])
                self.assertTrue(zip_path.is_file())
                self.assertTrue(res["audit"]["dir"]["ok"], res["audit"]["dir"]["errors"])
                self.assertTrue(res["audit"]["zip"]["ok"], res["audit"]["zip"]["errors"])
                if res["audit"]["sevenZ"] is not None:
                    self.assertTrue(res["audit"]["sevenZ"]["ok"], res["audit"]["sevenZ"]["errors"])
                with zipfile.ZipFile(zip_path, "r") as zf:
                    names = zf.namelist()
                    self.assertTrue(any(n.endswith(expected_script) for n in names))


if __name__ == "__main__":
    unittest.main()
