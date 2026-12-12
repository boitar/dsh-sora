#!/usr/bin/env python3
"""
Windows x64 green portable (& optional non-UAC NSIS installer) packager for DSH Sora.

Builds:
  - Pure-Go (`CGO_ENABLED=0 GOOS=windows GOARCH=amd64 -ldflags="-H=windowsgui -s -w"`)
    executable without UPX packing and without any `.bat` launcher scripts.
  - Portable folder `<AppSlug>-win32-x64-<preset>/` containing `<AppSlug>.exe`,
    `runtime/`, `LICENSE`, and `THIRD_PARTY_NOTICES.md`.
  - UTF-8 Bit 11 (0x800) `.zip` archive and `7zz -mx=9` `.7z` archive.
  - Optional non-UAC `%LOCALAPPDATA%` NSIS installer when `--installer` is passed
    and `makensis` is available (gracefully skipped otherwise).
  - Automatically runs `audit_package.py` as a hard release gate.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from apply_overlay import apply_overlay
from audit_package import audit_target
from brand_icons import build_windows_syso_from_svg, resolve_brand_svg
from build_common import (
    DEFAULT_CACHE_DIR,
    assert_safe_cleanable_dir,
    build_go_binary,
    create_7z_archive,
    create_utf8_zip,
)
from build_runtime import build_runtime


def slugify_app_name(app_name: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", app_name.strip()).strip("-")
    return slug or "DSH-Sora"


_NSIS_SAFE_BRAND_RE = re.compile(r"^[\w .()\-]+$", re.UNICODE)
_NSIS_FORBIDDEN_CHARS = set('"$%<>|*?/\\`\x00\r\n\t')


def validate_nsis_brand_string(value: str, field_name: str) -> str:
    """Validate overlay brand fields to block NSIS directive / quote / control-char injection."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"NSIS {field_name} must be a non-empty string")
    cleaned = value.strip()
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F or ch in _NSIS_FORBIDDEN_CHARS for ch in cleaned):
        raise ValueError(f"Unsafe character in NSIS {field_name}: {value!r}")
    if not _NSIS_SAFE_BRAND_RE.fullmatch(cleaned):
        raise ValueError(f"NSIS {field_name} contains disallowed characters: {value!r}")
    return cleaned


def escape_nsis_string(value: str) -> str:
    """Escape NSIS double-quoted string metacharacters as defense-in-depth."""
    return (
        value.replace("$", "$$")
        .replace('"', '$\\"')
        .replace("\r", "$\\r")
        .replace("\n", "$\\n")
        .replace("\t", "$\\t")
    )


def render_nsis_script(app_name: str, exe_name: str, source_dir: Path, out_installer: Path) -> str:
    """Render a non-UAC (`RequestExecutionLevel user`, `$LOCALAPPDATA`) NSIS installer script."""
    safe_app_name = escape_nsis_string(validate_nsis_brand_string(app_name, "appName"))
    safe_exe_name = escape_nsis_string(validate_nsis_brand_string(exe_name, "exeName"))
    safe_source = escape_nsis_string(str(source_dir.resolve()))
    safe_out = escape_nsis_string(str(out_installer.resolve()))
    if any(ch in safe_source or ch in safe_out for ch in ("\r", "\n", "\x00")):
        raise ValueError("Unsafe newline or NUL in NSIS path")
    directories = {Path(".")}
    files = []
    for entry in sorted(source_dir.rglob("*")):
        rel = entry.relative_to(source_dir)
        if entry.is_symlink() or any(ch in str(rel) for ch in '*?"\\:\r\n'):
            raise ValueError(f"Unsafe NSIS entry: {rel}")
        if entry.is_dir():
            directories.add(rel)
        elif entry.is_file():
            files.append(rel)
        else:
            raise ValueError(f"Unsupported NSIS entry: {rel}")

    def suffix(rel: Path) -> str:
        return "".join("\\" + escape_nsis_string(part) for part in rel.parts)

    install = [f'  CreateDirectory "$INSTDIR{suffix(d)}"' for d in sorted(directories) if d.parts]
    uninstall = []
    previous = None
    for rel in files:
        if previous != rel.parent:
            install.append(f'  SetOutPath "$INSTDIR{suffix(rel.parent)}"')
            previous = rel.parent
        install.append(f'  File "{safe_source}{suffix(rel)}"')
        uninstall.append(f'  Delete "$INSTDIR{suffix(rel)}"')
    cleanup = [f'  RMDir "$INSTDIR{suffix(d)}"'
               for d in sorted(directories, key=lambda d: (len(d.parts), d), reverse=True)]
    return f"""Unicode True
Name "{safe_app_name}"
OutFile "{safe_out}"
InstallDir "$LOCALAPPDATA\\{safe_app_name}"
RequestExecutionLevel user

Page directory
Page instfiles

Section "Install"
  IfFileExists "$INSTDIR\\*.*" 0 ready
  FindFirst $0 $1 "$INSTDIR\\*.*"
  checkEntry:
    StrCmp $1 "" empty
    StrCmp $1 "." nextEntry
    StrCmp $1 ".." nextEntry
    FindClose $0
    IfFileExists "$INSTDIR\\Uninstall.exe" 0 reject
    IfFileExists "$INSTDIR\\Uninstall.exe\\*.*" reject
    IfFileExists "$INSTDIR\\{safe_exe_name}" 0 reject
    IfFileExists "$INSTDIR\\{safe_exe_name}\\*.*" reject ready
  reject:
    Abort "Please choose an empty directory or an existing {safe_app_name} installation."
  nextEntry:
    FindNext $0 $1
    Goto checkEntry
  empty:
    FindClose $0
  ready:
{chr(10).join(install)}
  CreateShortCut "$SMPROGRAMS\\{safe_app_name}.lnk" "$INSTDIR\\{safe_exe_name}"
  WriteUninstaller "$INSTDIR\\Uninstall.exe"
SectionEnd

Section "Uninstall"
  Delete "$SMPROGRAMS\\{safe_app_name}.lnk"
{chr(10).join(uninstall)}
  Delete "$INSTDIR\\Uninstall.exe"
{chr(10).join(cleanup)}
SectionEnd
"""


def build_windows_package(
    *,
    repo_dir: Path,
    preset: str,
    out_dir: Path,
    overlay_dir: Path | None = None,
    cache_dir: Path = DEFAULT_CACHE_DIR,
    installer: bool = False,
    skip_skins_download: bool = False,
    runtime_dir: Path | None = None,
) -> dict[str, Any]:
    repo_dir = repo_dir.resolve()
    out_dir = assert_safe_cleanable_dir(out_dir, repo_dir, label="windows --out-dir")
    out_dir.mkdir(parents=True, exist_ok=True)

    # 1. Load brand config (merging --overlay into an isolated staging dir if provided).
    app_cfg = json.loads((repo_dir / "internal" / "config" / "defaults" / "app.json").read_text(encoding="utf-8"))
    overlay_app_json: Path | None = None
    overlay_stage: Path | None = None
    win_syso_path: Path | None = None

    try:
        if overlay_dir is not None:
            overlay_stage = out_dir / ".win-overlay-stage"
            apply_overlay(repo_dir, overlay_dir, overlay_stage)
            overlay_app_json = overlay_stage / "app.json"
            app_cfg = json.loads(overlay_app_json.read_text(encoding="utf-8"))

        app_name = validate_nsis_brand_string(app_cfg.get("appName", "DSH Sora"), "appName")
        slug = slugify_app_name(app_name)
        bundle_name = f"{slug}-win32-x64-{preset}"
        bundle_dir = assert_safe_cleanable_dir(out_dir / bundle_name, repo_dir, label="windows bundleDir")
        if bundle_dir.exists():
            shutil.rmtree(bundle_dir)
        bundle_dir.mkdir(parents=True, exist_ok=True)

        # 2. Generate pure-Python Windows amd64 COFF .syso icon resource & build GUI exe (CGO_ENABLED=0, NO UPX!).
        brand_svg = resolve_brand_svg(repo_dir, overlay_dir)
        win_syso_path = out_dir / f".win-rsrc-{os.getpid()}.syso"
        build_windows_syso_from_svg(brand_svg, win_syso_path, cache_dir=cache_dir)

        exe_name = f"{slug}.exe"
        exe_path = bundle_dir / exe_name
        build_go_binary(
            repo_dir,
            goos="windows",
            goarch="amd64",
            output_bin=exe_path,
            ldflags="-H=windowsgui -s -w",
            overlay_app_json=overlay_app_json,
            windows_syso_path=win_syso_path,
            staging_dir=out_dir,
        )

        # 3. Assemble or copy lean runtime.
        dst_runtime = bundle_dir / "runtime"
        if runtime_dir is not None:
            shutil.copytree(runtime_dir.resolve(), dst_runtime, symlinks=False)
        else:
            build_runtime(
                repo_dir=repo_dir,
                platform="win32-x64",
                preset=preset,
                out_dir=dst_runtime,
                cache_dir=cache_dir,
                overlay_dir=overlay_dir,
                skip_skins_download=skip_skins_download,
            )

        # 4. Copy compliance notices (zero .bat launchers!).
        shutil.copy2(repo_dir / "LICENSE", bundle_dir / "LICENSE")
        shutil.copy2(repo_dir / "THIRD_PARTY_NOTICES.md", bundle_dir / "THIRD_PARTY_NOTICES.md")

        # 5. Audit staged portable directory before archiving.
        dir_audit = audit_target(bundle_dir, "win32-x64")
        if not dir_audit["ok"]:
            raise RuntimeError("Windows directory audit failed:\n  - " + "\n  - ".join(dir_audit["errors"]))

        # 6. Create UTF-8 Bit 11 .zip & 7zz -mx=9 .7z archives and audit them.
        zip_path = create_utf8_zip(bundle_dir, out_dir / f"{bundle_name}.zip", root_prefix=bundle_name)
        zip_audit = audit_target(zip_path, "win32-x64")
        if not zip_audit["ok"]:
            raise RuntimeError("Windows ZIP audit failed:\n  - " + "\n  - ".join(zip_audit["errors"]))

        seven_z_path = create_7z_archive(bundle_dir, out_dir / f"{bundle_name}.7z")
        seven_z_audit = None
        if seven_z_path is not None:
            seven_z_audit = audit_target(seven_z_path, "win32-x64")
            if not seven_z_audit["ok"]:
                raise RuntimeError("Windows 7z audit failed:\n  - " + "\n  - ".join(seven_z_audit["errors"]))

        # 7. Optional non-UAC NSIS installer.
        installer_path: Path | None = None
        installer_status = "not-requested"
        if installer:
            makensis = shutil.which("makensis")
            if not makensis:
                installer_status = "skipped-makensis-not-found"
                print("NOTE: --installer requested, but makensis was not found on PATH; skipping NSIS installer.")
            else:
                nsi_path = out_dir / f"{bundle_name}.nsi"
                installer_path = out_dir / f"{bundle_name}-Setup.exe"
                nsi_path.write_text(
                    render_nsis_script(app_name, exe_name, bundle_dir, installer_path),
                    encoding="utf-8",
                )
                subprocess.run([makensis, str(nsi_path)], check=True)
                installer_status = "built"

        return {
            "platform": "win32-x64",
            "preset": preset,
            "bundleDir": str(bundle_dir),
            "exePath": str(exe_path),
            "zipPath": str(zip_path),
            "zipBytes": zip_path.stat().st_size,
            "sevenZPath": str(seven_z_path) if seven_z_path else None,
            "sevenZBytes": seven_z_path.stat().st_size if seven_z_path else None,
            "uncompressedBytes": dir_audit["uncompressedBytes"],
            "installerStatus": installer_status,
            "installerPath": str(installer_path) if installer_path else None,
            "audit": {
                "dir": dir_audit,
                "zip": zip_audit,
                "sevenZ": seven_z_audit,
            },
        }
    finally:
        if overlay_stage is not None and overlay_stage.exists():
            shutil.rmtree(overlay_stage, ignore_errors=True)
        if win_syso_path is not None and win_syso_path.exists():
            win_syso_path.unlink(missing_ok=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build Windows x64 portable package for DSH Sora.")
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--preset", choices=("minimal", "standard"), default="minimal")
    parser.add_argument("--overlay", type=Path, default=None)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR)
    parser.add_argument("--runtime-dir", type=Path, default=None, help="Reuse a prebuilt win32-x64 runtime directory")
    parser.add_argument("--installer", action="store_true", help="Also build non-UAC NSIS installer when makensis exists")
    parser.add_argument("--skip-skins-download", action="store_true")
    args = parser.parse_args(argv)

    res = build_windows_package(
        repo_dir=args.repo,
        preset=args.preset,
        out_dir=args.out_dir,
        overlay_dir=args.overlay,
        cache_dir=args.cache_dir,
        installer=args.installer,
        skip_skins_download=args.skip_skins_download,
        runtime_dir=args.runtime_dir,
    )
    print(json.dumps({k: v for k, v in res.items() if k != "audit"}, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
