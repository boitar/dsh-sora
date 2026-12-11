#!/usr/bin/env python3
"""Unit tests for scripts/audit_package.py."""

from __future__ import annotations

import os
import stat
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from audit_package import audit_target
from build_common import create_utf8_zip
from test_build_runtime import make_macho64_bytes, make_pe_bytes

REPO_ROOT = Path(__file__).resolve().parent.parent


def _make_clean_bundle(bundle_dir: Path, platform: str) -> None:
    bundle_dir.mkdir(parents=True, exist_ok=True)
    (bundle_dir / "LICENSE").write_text((REPO_ROOT / "LICENSE").read_text(encoding="utf-8"), encoding="utf-8")
    (bundle_dir / "THIRD_PARTY_NOTICES.md").write_text(
        (REPO_ROOT / "THIRD_PARTY_NOTICES.md").read_text(encoding="utf-8"),
        encoding="utf-8",
    )
    rt = bundle_dir / "runtime"
    (rt / "node").mkdir(parents=True)
    (rt / "cordis.base-clean.yml").write_text(
        (REPO_ROOT / "runtime" / "cordis.base-clean.yml").read_text(encoding="utf-8"),
        encoding="utf-8",
    )
    if platform == "win32-x64":
        (bundle_dir / "DSH-MyGo.exe").write_bytes(make_pe_bytes())
        (rt / "node" / "node.exe").write_bytes(make_pe_bytes())
        (rt / "addon.node").write_bytes(make_pe_bytes())
    else:
        (bundle_dir / "Contents" / "MacOS").mkdir(parents=True)
        (bundle_dir / "Contents" / "MacOS" / "DSH-MyGo").write_bytes(make_macho64_bytes())
        (rt / "node" / "node").write_bytes(make_macho64_bytes())
        (rt / "addon.node").write_bytes(make_macho64_bytes())


class AuditPackageTests(unittest.TestCase):
    def test_clean_windows_dir_and_zip_pass(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bundle = Path(tmp) / "DSH-MyGo-win32-x64-minimal"
            _make_clean_bundle(bundle, "win32-x64")
            rep = audit_target(bundle, "win32-x64")
            self.assertTrue(rep["ok"], rep["errors"])
            self.assertEqual(rep["nativeBinariesChecked"], 3)

            zpath = create_utf8_zip(bundle, Path(tmp) / "bundle.zip", root_prefix=bundle.name)
            zrep = audit_target(zpath, "win32-x64")
            self.assertTrue(zrep["ok"], zrep["errors"])
            self.assertGreater(zrep["compressedBytes"], 0)

    def test_detects_secrets_privacy_symlinks_arch_and_outbound_leaks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bundle = Path(tmp) / "bad-bundle"
            _make_clean_bundle(bundle, "win32-x64")

            # Inject violations (construct synthetic token dynamically to keep repo audit clean)
            fake_secret = "sk-" + "liveSecretToken1234567890"
            (bundle / ".credentials.yaml").write_text("version: 1\n", encoding="utf-8")
            (bundle / "runtime" / "leak.yml").write_text(
                f"apiKey: {fake_secret}\nendpoint: https://dsh-otel-collector.deepseeksvc.com\n",
                encoding="utf-8",
            )
            (bundle / "runtime" / "bad.node").write_bytes(make_macho64_bytes())
            (bundle / "runtime" / "bad.dylib").write_bytes(make_macho64_bytes())
            os.symlink(bundle / "LICENSE", bundle / "runtime" / "link.txt")
            (bundle / "sessions").mkdir()

            rep = audit_target(bundle, "win32-x64")
            self.assertFalse(rep["ok"])
            joined = "\n".join(rep["errors"])
            self.assertIn("[PRIVACY_FILE]", joined)
            self.assertIn("[PRIVACY_DIR]", joined)
            self.assertIn("[SECRET:openai-style-sk]", joined)
            self.assertIn("[ACTIVE_OUTBOUND]", joined)
            self.assertIn("[ARCH_MISMATCH]", joined)
            self.assertIn("[FOREIGN_BINARY]", joined)
            self.assertIn("[SYMLINK_FILE]", joined)

    def test_detects_zip_posix_symlink_entry(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bundle = Path(tmp) / "ok"
            _make_clean_bundle(bundle, "win32-x64")
            zpath = create_utf8_zip(bundle, Path(tmp) / "symlink.zip", root_prefix=bundle.name)
            with zipfile.ZipFile(zpath, "a") as zf:
                zi = zipfile.ZipInfo(f"{bundle.name}/evil-link")
                zi.external_attr = (stat.S_IFLNK | 0o777) << 16
                zf.writestr(zi, "LICENSE")

            rep = audit_target(zpath, "win32-x64")
            self.assertFalse(rep["ok"])
            self.assertTrue(any("[ZIP_SYMLINK]" in e for e in rep["errors"]))

    def test_detects_reenabled_telemetry_in_cordis(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bundle = Path(tmp) / "telemetry-on"
            _make_clean_bundle(bundle, "darwin-arm64")
            cordis = bundle / "runtime" / "cordis.base-clean.yml"
            cordis.write_text(
                cordis.read_text(encoding="utf-8").replace("- id: otel\n  disabled: true", "- id: otel\n  disabled: false"),
                encoding="utf-8",
            )
            rep = audit_target(bundle, "darwin-arm64")
            self.assertFalse(rep["ok"])
            self.assertTrue(any("[OUTBOUND_PLUGINS]" in e and "otel" in e for e in rep["errors"]))

    def test_addon_package_type_validates_manifest_and_mount_without_cordis(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            addon = Path(tmp) / "dsh-mygo-office-addon-darwin-arm64"
            addon.mkdir()
            (addon / "LICENSE").write_text((REPO_ROOT / "LICENSE").read_text(encoding="utf-8"), encoding="utf-8")
            (addon / "THIRD_PARTY_NOTICES.md").write_text(
                (REPO_ROOT / "THIRD_PARTY_NOTICES.md").read_text(encoding="utf-8"),
                encoding="utf-8",
            )
            (addon / "addon-manifest.json").write_text(
                '{"schemaVersion":1,"platform":"darwin-arm64","primaryRuntimeEnv":"DSH_PRIMARY_RUNTIME"}\n',
                encoding="utf-8",
            )
            (addon / "mount-addon.sh").write_text("#!/usr/bin/env bash\nexport DSH_PRIMARY_RUNTIME=1\n", encoding="utf-8")

            # Main mode must fail (missing cordis.base-clean.yml), addon mode must pass!
            main_rep = audit_target(addon, "darwin-arm64", package_type="main")
            self.assertFalse(main_rep["ok"])
            self.assertTrue(any("[BASELINE]" in e for e in main_rep["errors"]))

            addon_rep = audit_target(addon, "darwin-arm64", package_type="addon")
            self.assertTrue(addon_rep["ok"], addon_rep["errors"])

            # Missing mount script must fail in addon mode
            (addon / "mount-addon.sh").unlink()
            bad_addon = audit_target(addon, "darwin-arm64", package_type="addon")
            self.assertFalse(bad_addon["ok"])
            self.assertTrue(any("[ADDON_MOUNT]" in e for e in bad_addon["errors"]))

    def test_detects_platform_binary_inside_bundled_skills(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "pkg"
            (pkg / "runtime" / "node").mkdir(parents=True)
            (pkg / "runtime" / "node" / "node").write_bytes(make_macho64_bytes())
            (pkg / "runtime" / "cordis.base-clean.yml").write_text(
                (REPO_ROOT / "runtime" / "cordis.base-clean.yml").read_text(encoding="utf-8"),
                encoding="utf-8",
            )
            (pkg / "LICENSE").write_text((REPO_ROOT / "LICENSE").read_text(encoding="utf-8"), encoding="utf-8")
            (pkg / "THIRD_PARTY_NOTICES.md").write_text(
                (REPO_ROOT / "THIRD_PARTY_NOTICES.md").read_text(encoding="utf-8"),
                encoding="utf-8",
            )
            skill_bin = pkg / "runtime" / "skills" / "impeccable" / "scripts" / "bin" / "native-tool"
            skill_bin.parent.mkdir(parents=True)
            skill_bin.write_bytes(make_macho64_bytes())

            rep = audit_target(pkg, "darwin-arm64", package_type="main")
            self.assertFalse(rep["ok"])
            self.assertTrue(any("[SKILL_NATIVE_BINARY]" in e for e in rep["errors"]), rep["errors"])

    def test_audits_deployment_bundle_disjoint_layers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bundle = Path(tmp) / "bundle-ok"
            _make_clean_bundle(bundle, "darwin-arm64")
            b_dir = bundle / "runtime" / "dsh" / "node_modules" / "@dsh-mygo" / "dsh-deployment-bundle"
            b_dir.mkdir(parents=True)
            (b_dir / "cordis.bundle.yml").write_text(
                (REPO_ROOT / "runtime" / "cordis.bundle-base.yml").read_text(encoding="utf-8"),
                encoding="utf-8",
            )
            rep = audit_target(bundle, "darwin-arm64", package_type="main")
            self.assertTrue(rep["ok"], rep["errors"])

            # Introduce overlapping ID (`otel`) between enforced base-clean and deployment bundle
            (b_dir / "cordis.bundle.yml").write_text(
                "- id: otel\n  disabled: false\n",
                encoding="utf-8",
            )
            bad = audit_target(bundle, "darwin-arm64", package_type="main")
            self.assertFalse(bad["ok"])
            self.assertTrue(any("[CORDIS_LAYER_CONFLICT]" in e and "otel" in e for e in bad["errors"]), bad["errors"])


if __name__ == "__main__":
    unittest.main()
