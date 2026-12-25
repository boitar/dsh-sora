#!/usr/bin/env python3
"""
Release-package redline hard auditor for DSH Sora.

Audits staged build directories and final archives (`.zip`, `.7z`, `.dmg`):
  1. Zero real `sk-...` API keys, PEM keys, or private user artifacts
     (`.credentials.yaml`, `.env`, `sessions/`, `logs/`, `installation-id`).
  2. Zero POSIX symlinks in staged payload or ZIP (`0o120000` external_attr).
     (Inside a macOS `.dmg`, only the standard root `/Applications` link is permitted.)
  3. 100% native binary architecture magic match (`.node`, `.exe`, `.dll`,
     `.dylib`, `.so`, bundled `node`, and desktop main binary) with zero
     foreign-platform shared libraries.
  4. Zero active public outbound configuration:
       - `cordis.base-clean.yml` locks `host: '127.0.0.1'`
       - All 17 cloud telemetry / account / market / feedback / search plugin IDs disabled
       - Zero active config references to `dsh-otel-collector.deepseeksvc.com`,
         `dsh-market.com`, or `platform.deepseek.com`
  5. Open-source compliance files `LICENSE` and `THIRD_PARTY_NOTICES.md` present.
  6. Prints compressed and uncompressed size summary (optional `--json-out`).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from typing import Any

from build_common import assert_disjoint_cordis_layers, inspect_binary_arch

SECRET_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("openai-style-sk", re.compile(r"(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{12,}")),
    ("pem-private-key", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----")),
]

FORBIDDEN_PRIVACY_NAMES = {
    ".credentials.yaml",
    ".env",
    "installation-id",
}
FORBIDDEN_BUNDLED_MODEL_NAMES = {
    "model_int8.onnx",
    "model_int8.onnx_data",
}
FORBIDDEN_PRIVACY_DIRS = {
    "sessions",
    "logs",
}

REQUIRED_DISABLED_IDS = (
    "otel",
    "session-telemetry-otel",
    "session-log-deepseek",
    "desktop-product-telemetry",
    "product-analytics",
    "deepseek-account",
    "llm-deepseek-account",
    "llm-deepseek",
    "ui-settings-account",
    "ui-account-notifications",
    "plugin-package-inventory-deepseek",
    "command-feedback",
    "message-feedback",
    "ui-message-feedback",
    "web-search-deepseek",
    "web-deepseek-api",
)

FORBIDDEN_ACTIVE_HOSTS = (
    "dsh-otel-collector.deepseeksvc.com",
    "dsh-market.com",
    "platform.deepseek.com",
)

TEXT_AUDIT_EXTS = {".yml", ".yaml", ".json", ".toml", ".ini", ".env", ".txt", ".md", ".plist"}
NATIVE_EXTS = {".node", ".exe", ".dll", ".dylib", ".so"}


def _format_mb(nbytes: int) -> str:
    return f"{nbytes / (1024 * 1024):.2f} MB"


def _audit_cordis_file(cordis_path: Path, errors: list[str]) -> None:
    text = cordis_path.read_text(encoding="utf-8", errors="ignore")
    if "host: '127.0.0.1'" not in text and 'host: "127.0.0.1"' not in text:
        errors.append(f"[OUTBOUND_HOST] {cordis_path.name} does not lock host to '127.0.0.1'")

    # Parse simple row blocks `- id: <name>` -> `disabled: true` / `registryProbeEnabled: false`
    disabled_map: dict[str, bool] = {}
    pm_probe_disabled = False
    current_id: str | None = None
    for raw in text.splitlines():
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        m_id = re.match(r"^-\s+id:\s+([A-Za-z0-9_.-]+)\s*$", raw)
        if m_id:
            current_id = m_id.group(1)
            continue
        if current_id:
            if re.match(r"^  disabled:\s*true\s*$", raw):
                disabled_map[current_id] = True
            elif re.match(r"^  disabled:\s*false\s*$", raw):
                disabled_map[current_id] = False
            elif current_id == "ui-plugin-manager" and re.match(r"^\s+registryProbeEnabled:\s*false\s*$", raw):
                pm_probe_disabled = True

    missing_disabled = [pid for pid in REQUIRED_DISABLED_IDS if disabled_map.get(pid) is not True]
    if missing_disabled:
        errors.append(
            f"[OUTBOUND_PLUGINS] Missing disabled: true for {len(missing_disabled)} cloud/telemetry plugin(s): "
            + ", ".join(missing_disabled)
        )
    if disabled_map.get("ui-plugin-manager") is not True and not pm_probe_disabled:
        errors.append(
            "[OUTBOUND_PLUGINS] ui-plugin-manager must either set `registryProbeEnabled: false` or `disabled: true`"
        )


def _check_active_outbound_config(rel: str, text: str, errors: list[str]) -> None:
    # Skip third-party notices, docs, lock metadata, and explicit block-list configs (`blockedMarketHosts`).
    base = Path(rel).name.lower()
    if base in ("third_party_notices.md", "license", "readme.md", "skins.lock.json", "size-report.json"):
        return
    if "node_modules/" in rel:
        return

    for lineno, line in enumerate(text.splitlines(), 1):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if "blockedmarkethosts" in stripped.lower():
            continue
        for host in FORBIDDEN_ACTIVE_HOSTS:
            if host in stripped.lower():
                # Allow explicit blocklist lines like `- dsh-market.com` inside offline-skins config
                if "offline-skins" in rel and stripped.startswith("-"):
                    continue
                errors.append(f"[ACTIVE_OUTBOUND] Active reference to {host!r} in {rel}:{lineno}")


def _is_native_binary_candidate(path: Path, rel: str) -> bool:
    ext = path.suffix.lower()
    if ext in NATIVE_EXTS or ".so." in path.name.lower():
        return True
    if path.name == "node" and ("/node/node" in f"/{rel}" or rel.endswith("bin/node")):
        return True
    if "/Contents/MacOS/" in f"/{rel}":
        return True
    return False


def audit_directory(
    root_dir: Path,
    platform: str,
    *,
    allow_dmg_applications_link: bool = False,
    package_type: str = "main",
) -> dict[str, Any]:
    if package_type not in ("main", "addon"):
        raise ValueError(f"Unsupported package_type {package_type!r}; expected 'main' or 'addon'")

    root_dir = root_dir.resolve()
    errors: list[str] = []
    total_bytes = 0
    file_count = 0
    native_checked = 0
    found_license = False
    found_notices = False
    found_cordis = False
    enforced_cordis_paths: list[Path] = []
    bundle_cordis_paths: list[Path] = []
    found_addon_manifest = False
    found_addon_mount = False
    expected_mount_script = "mount-addon.ps1" if platform == "win32-x64" else "mount-addon.sh"

    for current, dirs, files in os.walk(root_dir, followlinks=False):
        cur = Path(current)
        rel_dir = cur.relative_to(root_dir).as_posix()

        # Check directory symlinks and privacy dirs
        kept_dirs: list[str] = []
        for d in dirs:
            dpath = cur / d
            rel_d = dpath.relative_to(root_dir).as_posix()
            if dpath.is_symlink():
                if allow_dmg_applications_link and rel_d == "Applications":
                    continue
                errors.append(f"[SYMLINK_DIR] Symlink directory not allowed in release package: {rel_d}")
                continue
            if d in FORBIDDEN_PRIVACY_DIRS and "node_modules/" not in f"{rel_d}/":
                # Only flag top-level / runtime / $DSH_HOME privacy directories, not npm package internals
                parts = Path(rel_d).parts
                if "node_modules" not in parts:
                    errors.append(f"[PRIVACY_DIR] Forbidden user data directory in package: {rel_d}")
            kept_dirs.append(d)
        dirs[:] = kept_dirs

        for fname in files:
            fpath = cur / fname
            rel = fpath.relative_to(root_dir).as_posix()

            if fpath.is_symlink():
                if allow_dmg_applications_link and rel == "Applications":
                    continue
                errors.append(f"[SYMLINK_FILE] Symlink file not allowed in release package: {rel}")
                continue

            try:
                st = fpath.stat()
            except OSError as exc:
                errors.append(f"[STAT_ERROR] Cannot stat {rel}: {exc}")
                continue

            file_count += 1
            total_bytes += st.st_size

            # Privacy artifacts & forbidden bundled ML model weights
            if fname in FORBIDDEN_PRIVACY_NAMES or fname.startswith(".env."):
                errors.append(f"[PRIVACY_FILE] Forbidden sensitive file in package: {rel}")
            fname_lower = fname.lower()
            if (
                fname_lower in FORBIDDEN_BUNDLED_MODEL_NAMES
                or fname_lower.endswith(".onnx")
                or fname_lower.endswith(".onnx_data")
            ):
                errors.append(
                    f"[BUNDLED_MODEL_WEIGHT] Forbidden ONNX model weight bundled in release package: {rel}"
                )

            # Required open-source compliance files
            if fname == "LICENSE" and "node_modules" not in Path(rel).parts:
                found_license = True
            if fname == "THIRD_PARTY_NOTICES.md" and "node_modules" not in Path(rel).parts:
                found_notices = True

            # Cordis baseline verification (main package)
            if fname == "cordis.base-clean.yml":
                found_cordis = True
                enforced_cordis_paths.append(fpath)
                _audit_cordis_file(fpath, errors)

            if rel.endswith("dsh/node_modules/@dsh-sora/dsh-deployment-bundle/cordis.bundle.yml"):
                bundle_cordis_paths.append(fpath)
                try:
                    b_content = fpath.read_text(encoding="utf-8")
                    _check_active_outbound_config("dsh-deployment-bundle/cordis.bundle.yml", b_content, errors)
                except OSError as exc:
                    errors.append(f"[BUNDLE_READ] Cannot read {rel}: {exc}")

            # Add-on manifest & mount script verification (addon package)
            if fname == "addon-manifest.json" and "node_modules" not in Path(rel).parts:
                found_addon_manifest = True
                try:
                    manifest = json.loads(fpath.read_text(encoding="utf-8"))
                    if manifest.get("platform") != platform:
                        errors.append(
                            f"[ADDON_MANIFEST] addon-manifest.json platform={manifest.get('platform')!r}, expected {platform!r}"
                        )
                    if manifest.get("primaryRuntimeEnv") != "DSH_PRIMARY_RUNTIME":
                        errors.append(
                            "[ADDON_MANIFEST] addon-manifest.json missing primaryRuntimeEnv='DSH_PRIMARY_RUNTIME'"
                        )
                except Exception as exc:
                    errors.append(f"[ADDON_MANIFEST] Invalid addon-manifest.json: {exc}")

            if fname == expected_mount_script and "node_modules" not in Path(rel).parts:
                found_addon_mount = True

            # Native binary magic & foreign-platform checks
            ext = fpath.suffix.lower()
            in_bundled_skills = "skills" in Path(rel).parts and "node_modules" not in Path(rel).parts
            if in_bundled_skills:
                skill_arch = inspect_binary_arch(fpath)
                if skill_arch != "unknown" or ext in NATIVE_EXTS or ".so." in fname.lower():
                    errors.append(
                        f"[SKILL_NATIVE_BINARY] Platform binary ({skill_arch}) not allowed inside bundled skills: {rel}"
                    )
            if platform == "win32-x64" and (ext in (".dylib", ".so") or ".so." in fname.lower()):
                errors.append(f"[FOREIGN_BINARY] Non-Windows library in win32-x64 package: {rel}")
            elif platform == "darwin-arm64" and (ext in (".dll", ".exe", ".so") or ".so." in fname.lower()):
                errors.append(f"[FOREIGN_BINARY] Non-macOS binary in darwin-arm64 package: {rel}")
            elif _is_native_binary_candidate(fpath, rel):
                arch = inspect_binary_arch(fpath)
                native_checked += 1
                if arch != platform:
                    errors.append(
                        f"[ARCH_MISMATCH] Native binary {rel} has arch={arch!r}, expected {platform!r}"
                    )

            # Secret & outbound config scan on text/config files (bounded to 4 MiB)
            if st.st_size <= 4 * 1024 * 1024 and (
                ext in TEXT_AUDIT_EXTS or fname == "cordis.base-clean.yml"
            ):
                try:
                    content = fpath.read_text(encoding="utf-8")
                except (UnicodeDecodeError, OSError):
                    content = ""
                if content:
                    for label, pat in SECRET_PATTERNS:
                        if pat.search(content):
                            errors.append(f"[SECRET:{label}] Potential secret in packaged file: {rel}")
                    _check_active_outbound_config(rel, content, errors)

    if not found_license:
        errors.append("[COMPLIANCE] Missing LICENSE file in packaged artifact")
    if not found_notices:
        errors.append("[COMPLIANCE] Missing THIRD_PARTY_NOTICES.md file in packaged artifact")
    if package_type == "main":
        if not found_cordis:
            errors.append("[BASELINE] Missing runtime/cordis.base-clean.yml in packaged artifact")
        for ep in enforced_cordis_paths:
            for bp in bundle_cordis_paths:
                try:
                    assert_disjoint_cordis_layers(
                        ep.read_text(encoding="utf-8", errors="ignore"),
                        bp.read_text(encoding="utf-8", errors="ignore"),
                    )
                except ValueError as exc:
                    errors.append(f"[CORDIS_LAYER_CONFLICT] {exc}")
    else:
        if not found_addon_manifest:
            errors.append("[ADDON_MANIFEST] Missing addon-manifest.json in office add-on package")
        if not found_addon_mount:
            errors.append(f"[ADDON_MOUNT] Missing {expected_mount_script} in office add-on package")

    return {
        "target": str(root_dir),
        "platform": platform,
        "packageType": package_type,
        "ok": len(errors) == 0,
        "errors": errors,
        "fileCount": file_count,
        "nativeBinariesChecked": native_checked,
        "uncompressedBytes": total_bytes,
        "compressedBytes": None,
    }


def audit_zip_archive(zip_path: Path, platform: str, *, package_type: str = "main") -> dict[str, Any]:
    zip_path = zip_path.resolve()
    errors: list[str] = []
    with zipfile.ZipFile(zip_path, "r") as zf:
        for info in zf.infolist():
            mode = (info.external_attr >> 16) & 0o170000
            if mode == stat.S_IFLNK:
                errors.append(f"[ZIP_SYMLINK] ZIP entry is a POSIX symlink (0o120000): {info.filename}")

    with tempfile.TemporaryDirectory(prefix="dsh-sora-audit-zip-") as tmp:
        tmp_path = Path(tmp)
        with zipfile.ZipFile(zip_path, "r") as zf:
            zf.extractall(tmp_path)
        res = audit_directory(tmp_path, platform, package_type=package_type)
        res["errors"] = errors + res["errors"]
        res["ok"] = len(res["errors"]) == 0
        res["target"] = str(zip_path)
        res["compressedBytes"] = zip_path.stat().st_size
        return res


def audit_7z_archive(archive_path: Path, platform: str, *, package_type: str = "main") -> dict[str, Any]:
    archive_path = archive_path.resolve()
    seven_zip = shutil.which("7zz") or shutil.which("7z")
    if not seven_zip:
        raise RuntimeError("7zz or 7z is required to audit .7z archives")

    with tempfile.TemporaryDirectory(prefix="dsh-sora-audit-7z-") as tmp:
        tmp_path = Path(tmp)
        subprocess.run(
            [seven_zip, "x", "-y", f"-o{tmp_path}", str(archive_path)],
            check=True,
            capture_output=True,
            text=True,
        )
        res = audit_directory(tmp_path, platform, package_type=package_type)
        res["target"] = str(archive_path)
        res["compressedBytes"] = archive_path.stat().st_size
        return res


def audit_dmg_archive(dmg_path: Path, platform: str, *, package_type: str = "main") -> dict[str, Any]:
    dmg_path = dmg_path.resolve()
    with tempfile.TemporaryDirectory(prefix="dsh-sora-audit-dmg-") as mount_point:
        subprocess.run(
            [
                "hdiutil",
                "attach",
                "-nobrowse",
                "-readonly",
                "-mountpoint",
                mount_point,
                str(dmg_path),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        try:
            res = audit_directory(
                Path(mount_point),
                platform,
                allow_dmg_applications_link=True,
                package_type=package_type,
            )
            res["target"] = str(dmg_path)
            res["compressedBytes"] = dmg_path.stat().st_size
            return res
        finally:
            subprocess.run(
                ["hdiutil", "detach", mount_point, "-quiet"],
                capture_output=True,
                text=True,
            )


def audit_target(target: Path, platform: str, *, package_type: str = "main") -> dict[str, Any]:
    if target.is_dir():
        return audit_directory(target, platform, package_type=package_type)
    suffix = target.suffix.lower()
    if suffix == ".zip":
        return audit_zip_archive(target, platform, package_type=package_type)
    if suffix == ".7z":
        return audit_7z_archive(target, platform, package_type=package_type)
    if suffix == ".dmg":
        return audit_dmg_archive(target, platform, package_type=package_type)
    raise ValueError(f"Unsupported audit target (expected dir/.zip/.7z/.dmg): {target}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Release redline auditor for DSH Sora packages.")
    parser.add_argument("--target", type=Path, required=True, help="Directory, .zip, .7z, or .dmg to audit")
    parser.add_argument("--platform", choices=("win32-x64", "darwin-arm64"), required=True, help="Target platform")
    parser.add_argument(
        "--package-type",
        choices=("main", "addon"),
        default="main",
        help="Package kind to audit: 'main' desktop bundle or 'addon' Form-B office extension",
    )
    parser.add_argument("--json-out", type=Path, help="Optional path to write JSON audit report")
    args = parser.parse_args(argv)

    report = audit_target(args.target, args.platform, package_type=args.package_type)
    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    comp_str = _format_mb(report["compressedBytes"]) if report["compressedBytes"] is not None else "n/a"
    print(
        f"PACKAGE AUDIT [{args.platform}/{args.package_type}] {args.target.name}: "
        f"uncompressed={_format_mb(report['uncompressedBytes'])} "
        f"compressed={comp_str} "
        f"files={report['fileCount']} native={report['nativeBinariesChecked']}"
    )
    if not report["ok"]:
        print(f"PACKAGE AUDIT FAILED ({len(report['errors'])} issue(s)):", file=sys.stderr)
        for err in report["errors"]:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print("PACKAGE AUDIT PASSED (0 issues).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
