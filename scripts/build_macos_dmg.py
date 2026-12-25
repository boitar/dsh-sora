#!/usr/bin/env python3
"""
macOS Apple Silicon (`darwin-arm64`) `.app` & compressed `.dmg` packager for DSH Sora.

Builds:
  - Pure-Go (`CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 -ldflags="-s -w"`) binary.
  - `.app` bundle with Info.plist, Contents/MacOS/<slug>, Contents/Resources/runtime,
    LICENSE, and THIRD_PARTY_NOTICES.md.
  - `xattr -cr` + bottom-up per-binary ad-hoc `codesign --force --sign -`
    (explicitly never passing `--deep`).
  - Native compressed `hdiutil create -format UDZO` `.dmg` with `/Applications` link.
  - Automatically runs `audit_package.py` on both `.app` and `.dmg`.
"""

from __future__ import annotations

import argparse
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

from apply_overlay import apply_overlay
from audit_package import audit_target
from brand_icons import build_macos_icns, resolve_brand_svg
from build_common import DEFAULT_CACHE_DIR, assert_safe_cleanable_dir, build_go_binary
from build_runtime import build_runtime


def slugify_app_name(app_name: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", app_name.strip()).strip("-")
    return slug or "DSH-Sora"


_SEMVER_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$")
_APPLE_NUMERIC_VERSION_RE = re.compile(r"^\d+(?:\.\d+){0,2}$")


def normalize_apple_bundle_versions(
    version: str,
    build_version: str | None = None,
) -> tuple[str, str, str]:
    """
    Split a product release version (e.g. ``"0.2.9"`` or ``"0.2.9-rc"``) into:
      1. ``release_version``: display/release version string (e.g. ``"0.2.9"``)
      2. ``short_version``: Apple-compliant numeric ``CFBundleShortVersionString`` (``"0.2.9"``)
      3. ``bundle_version``: strictly numeric ``CFBundleVersion`` build number
         (e.g. ``"20900"`` for final ``0.2.9``, ``"20801"`` for ``0.2.9-rc``,
         ``"20803"`` for ``0.2.9-rc.2``) unless explicitly overridden.
    """
    release = version.strip()
    match = _SEMVER_RE.fullmatch(release)
    if not match:
        raise ValueError(f"Unsupported macOS bundle version format: {version!r}")
    major, minor, patch = int(match.group(1)), int(match.group(2)), int(match.group(3))
    prerelease = match.group(4)
    short_version = f"{major}.{minor}.{patch}"

    if build_version is not None:
        cleaned_build = build_version.strip()
        if not _APPLE_NUMERIC_VERSION_RE.fullmatch(cleaned_build):
            raise ValueError(f"CFBundleVersion must be 1-3 period-separated integers: {build_version!r}")
        return release, short_version, cleaned_build

    base_build = major * 1_000_000 + minor * 10_000 + patch * 100
    if prerelease is None:
        numeric_build = str(base_build)
    else:
        rc_match = re.search(r"(\d+)$", prerelease)
        rc_offset = min(98, int(rc_match.group(1))) if rc_match else 0
        numeric_build = str(max(1, base_build - 99 + rc_offset))
    return release, short_version, numeric_build


def render_info_plist(
    *,
    app_name: str,
    app_id: str,
    executable_name: str,
    version: str = "0.2.9",
    build_version: str | None = None,
) -> bytes:
    release_version, short_version, bundle_version = normalize_apple_bundle_versions(
        version,
        build_version=build_version,
    )
    plist_data = {
        "CFBundleDevelopmentRegion": "en",
        "CFBundleDisplayName": app_name,
        "CFBundleExecutable": executable_name,
        "CFBundleGetInfoString": f"{app_name} {release_version}",
        "CFBundleIconFile": "AppIcon",
        "CFBundleIdentifier": app_id,
        "CFBundleInfoDictionaryVersion": "6.0",
        "CFBundleName": app_name,
        "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": short_version,
        "CFBundleVersion": bundle_version,
        "DSHSoraReleaseVersion": release_version,
        "LSArchitecturePriority": ["arm64"],
        "LSMinimumSystemVersion": "13.0",
        "NSHighResolutionCapable": True,
        "NSPrincipalClass": "NSApplication",
    }
    return plistlib.dumps(plist_data, fmt=plistlib.FMT_XML, sort_keys=True)


def collect_signable_targets(app_bundle: Path) -> list[Path]:
    """
    Collect Mach-O targets inside `app_bundle` in strict bottom-up signing order:
    nested `.node` / `.dylib` -> bundled `node` binary -> main executable -> `.app` bundle.
    """
    nested: list[Path] = []
    for current, _dirs, files in os.walk(app_bundle / "Contents" / "Resources", followlinks=False):
        cur = Path(current)
        for fname in files:
            fpath = cur / fname
            low = fname.lower()
            if low.endswith((".node", ".dylib")) or (fname == "node" and cur.name == "node"):
                nested.append(fpath)

    # Sign deepest nested files first
    nested.sort(key=lambda p: (-len(p.parts), str(p)))

    macos_dir = app_bundle / "Contents" / "MacOS"
    executables = sorted(p for p in macos_dir.iterdir() if p.is_file()) if macos_dir.is_dir() else []

    return [*nested, *executables, app_bundle]


def adhoc_codesign_bottom_up(app_bundle: Path) -> list[str]:
    """Run `xattr -cr` and bottom-up `codesign --force --sign -` (never `--deep`)."""
    if sys.platform != "darwin":
        return []
    subprocess.run(["xattr", "-cr", str(app_bundle)], check=True)
    signed: list[str] = []
    for target in collect_signable_targets(app_bundle):
        subprocess.run(
            ["codesign", "--force", "--sign", "-", str(target)],
            check=True,
            capture_output=True,
            text=True,
        )
        signed.append(str(target))
    return signed


def build_macos_dmg(
    *,
    repo_dir: Path,
    preset: str,
    out_dir: Path,
    overlay_dir: Path | None = None,
    cache_dir: Path = DEFAULT_CACHE_DIR,
    skip_skins_download: bool = False,
    runtime_dir: Path | None = None,
) -> dict[str, Any]:
    repo_dir = repo_dir.resolve()
    out_dir = assert_safe_cleanable_dir(out_dir, repo_dir, label="macos --out-dir")
    out_dir.mkdir(parents=True, exist_ok=True)

    app_cfg = json.loads((repo_dir / "internal" / "config" / "defaults" / "app.json").read_text(encoding="utf-8"))
    overlay_app_json: Path | None = None
    overlay_stage: Path | None = None

    try:
        if overlay_dir is not None:
            overlay_stage = out_dir / ".mac-overlay-stage"
            apply_overlay(repo_dir, overlay_dir, overlay_stage)
            overlay_app_json = overlay_stage / "app.json"
            app_cfg = json.loads(overlay_app_json.read_text(encoding="utf-8"))

        app_name = app_cfg.get("appName", "DSH Sora")
        app_id = app_cfg.get("appId", "io.github.dsh-sora.app")
        slug = slugify_app_name(app_name)

        app_bundle = assert_safe_cleanable_dir(out_dir / f"{app_name}.app", repo_dir, label="macos appBundle")
        if app_bundle.exists():
            shutil.rmtree(app_bundle)

        contents_dir = app_bundle / "Contents"
        macos_dir = contents_dir / "MacOS"
        resources_dir = contents_dir / "Resources"
        macos_dir.mkdir(parents=True, exist_ok=True)
        resources_dir.mkdir(parents=True, exist_ok=True)

        # 1. Write Info.plist & native AppIcon.icns
        (contents_dir / "Info.plist").write_bytes(
            render_info_plist(app_name=app_name, app_id=app_id, executable_name=slug)
        )
        if sys.platform == "darwin":
            brand_svg = resolve_brand_svg(repo_dir, overlay_dir)
            build_macos_icns(brand_svg, resources_dir / "AppIcon.icns", cache_dir=cache_dir)

        # 2. Build Go arm64 binary (CGO_ENABLED=0)
        main_bin = macos_dir / slug
        build_go_binary(
            repo_dir,
            goos="darwin",
            goarch="arm64",
            output_bin=main_bin,
            ldflags="-s -w",
            overlay_app_json=overlay_app_json,
            staging_dir=out_dir,
        )
        main_bin.chmod(0o755)

        # 3. Assemble or copy lean runtime into Contents/Resources/runtime
        dst_runtime = resources_dir / "runtime"
        if runtime_dir is not None:
            shutil.copytree(runtime_dir.resolve(), dst_runtime, symlinks=False)
        else:
            build_runtime(
                repo_dir=repo_dir,
                platform="darwin-arm64",
                preset=preset,
                out_dir=dst_runtime,
                cache_dir=cache_dir,
                overlay_dir=overlay_dir,
                skip_skins_download=skip_skins_download,
            )

        # 4. Copy compliance notices
        shutil.copy2(repo_dir / "LICENSE", resources_dir / "LICENSE")
        shutil.copy2(repo_dir / "THIRD_PARTY_NOTICES.md", resources_dir / "THIRD_PARTY_NOTICES.md")

        # 5. Strip extended attributes & bottom-up ad-hoc codesign (never --deep)
        signed_targets = adhoc_codesign_bottom_up(app_bundle)

        # 6. Audit .app bundle before creating DMG
        app_audit = audit_target(app_bundle, "darwin-arm64")
        if not app_audit["ok"]:
            raise RuntimeError("macOS .app audit failed:\n  - " + "\n  - ".join(app_audit["errors"]))

        # 7. Create compressed UDZO .dmg with /Applications symlink
        dmg_name = f"{slug}-darwin-arm64-{preset}.dmg"
        dmg_path = out_dir / dmg_name
        if dmg_path.exists():
            dmg_path.unlink()

        dmg_audit = None
        if sys.platform == "darwin":
            with tempfile.TemporaryDirectory(prefix="dsh-sora-dmg-stage-") as stage_str:
                stage_dir = Path(stage_str)
                shutil.copytree(app_bundle, stage_dir / app_bundle.name, symlinks=False)
                os.symlink("/Applications", stage_dir / "Applications")
                subprocess.run(
                    [
                        "hdiutil",
                        "create",
                        "-volname",
                        app_name,
                        "-srcfolder",
                        str(stage_dir),
                        "-ov",
                        "-format",
                        "UDZO",
                        str(dmg_path),
                    ],
                    check=True,
                    capture_output=True,
                    text=True,
                )
            dmg_audit = audit_target(dmg_path, "darwin-arm64")
            if not dmg_audit["ok"]:
                raise RuntimeError("macOS .dmg audit failed:\n  - " + "\n  - ".join(dmg_audit["errors"]))

        return {
            "platform": "darwin-arm64",
            "preset": preset,
            "appBundle": str(app_bundle),
            "dmgPath": str(dmg_path) if dmg_path.is_file() else None,
            "dmgBytes": dmg_path.stat().st_size if dmg_path.is_file() else None,
            "uncompressedBytes": app_audit["uncompressedBytes"],
            "signedCount": len(signed_targets),
            "audit": {
                "app": app_audit,
                "dmg": dmg_audit,
            },
        }
    finally:
        if overlay_stage is not None and overlay_stage.exists():
            shutil.rmtree(overlay_stage, ignore_errors=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build macOS arm64 .app and .dmg for DSH Sora.")
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--preset", choices=("minimal", "standard"), default="minimal")
    parser.add_argument("--overlay", type=Path, default=None)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR)
    parser.add_argument("--runtime-dir", type=Path, default=None, help="Reuse a prebuilt darwin-arm64 runtime directory")
    parser.add_argument("--skip-skins-download", action="store_true")
    args = parser.parse_args(argv)

    res = build_macos_dmg(
        repo_dir=args.repo,
        preset=args.preset,
        out_dir=args.out_dir,
        overlay_dir=args.overlay,
        cache_dir=args.cache_dir,
        skip_skins_download=args.skip_skins_download,
        runtime_dir=args.runtime_dir,
    )
    print(json.dumps({k: v for k, v in res.items() if k != "audit"}, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
