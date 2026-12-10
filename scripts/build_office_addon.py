#!/usr/bin/env python3
"""
Form-B Optional Office & Portable Python Add-on Packager for DSH MyGo.

Packages heavy document/office capabilities (`libreoffice-kit-<platform>` +
portable Python runtime coordinates and `DSH_PRIMARY_RUNTIME` mount scripts)
separately so the main desktop application stays ultra-lean.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from audit_package import audit_target
from build_common import (
    DEFAULT_CACHE_DIR,
    NPM_REGISTRY,
    PLATFORM_MAP,
    assert_safe_cleanable_dir,
    create_7z_archive,
    create_utf8_zip,
    dereference_symlinks,
    find_host_node24,
)

OFFICE_ADDON_SPECS: dict[str, dict[str, Any]] = {
    "win32-x64": {
        "libreofficePackage": "@deepseek-ai/dsh-skill-office",
        "libreofficePlatformHint": "libreoffice-kit-win32-x64",
        "portablePython": {
            "version": "3.12.9",
            "distribution": "python-build-standalone",
            "targetTriple": "x86_64-pc-windows-msvc",
            "archiveHint": "cpython-3.12.9-x86_64-pc-windows-msvc-install_only.tar.gz",
            "binRelative": "python/python.exe",
        },
        "mountScript": "mount-addon.ps1",
    },
    "darwin-arm64": {
        "libreofficePackage": "@deepseek-ai/dsh-skill-office",
        "libreofficePlatformHint": "libreoffice-kit-darwin-arm64",
        "portablePython": {
            "version": "3.12.9",
            "distribution": "python-build-standalone",
            "targetTriple": "aarch64-apple-darwin",
            "archiveHint": "cpython-3.12.9-aarch64-apple-darwin-install_only.tar.gz",
            "binRelative": "python/bin/python3",
        },
        "mountScript": "mount-addon.sh",
    },
}


def _render_mount_ps1() -> str:
    return r"""# Mount DSH MyGo Optional Office & Python Add-on (Windows PowerShell, no UAC)
param(
    [string]$PrimaryRuntime = $env:DSH_PRIMARY_RUNTIME
)

$AddonRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $PrimaryRuntime) {
    $PrimaryRuntime = Join-Path $AddonRoot "..\runtime"
}

$env:DSH_PRIMARY_RUNTIME = (Resolve-Path $PrimaryRuntime -ErrorAction SilentlyContinue).Path
if (-not $env:DSH_PRIMARY_RUNTIME) {
    $env:DSH_PRIMARY_RUNTIME = $PrimaryRuntime
}
$env:DSH_OFFICE_ADDON_DIR = $AddonRoot
$PythonDir = Join-Path $AddonRoot "python"
if (Test-Path $PythonDir) {
    $env:PATH = "$PythonDir;$env:PATH"
}
$AddonModules = Join-Path $AddonRoot "office-runtime\node_modules"
if (Test-Path $AddonModules) {
    $env:NODE_PATH = if ($env:NODE_PATH) { "$AddonModules;$env:NODE_PATH" } else { $AddonModules }
}

Write-Host "DSH MyGo Office Add-on mounted:"
Write-Host "  DSH_PRIMARY_RUNTIME = $env:DSH_PRIMARY_RUNTIME"
Write-Host "  DSH_OFFICE_ADDON_DIR = $env:DSH_OFFICE_ADDON_DIR"
"""


def _render_mount_sh() -> str:
    return """#!/usr/bin/env bash
# Mount DSH MyGo Optional Office & Python Add-on (macOS / POSIX)
# Usage: source ./mount-addon.sh [path-to-main-runtime]

ADDON_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PRIMARY_RUNTIME="${1:-${DSH_PRIMARY_RUNTIME:-${ADDON_ROOT}/../runtime}}"

export DSH_PRIMARY_RUNTIME="${PRIMARY_RUNTIME}"
export DSH_OFFICE_ADDON_DIR="${ADDON_ROOT}"

if [ -d "${ADDON_ROOT}/python/bin" ]; then
  export PATH="${ADDON_ROOT}/python/bin:${PATH}"
fi

if [ -d "${ADDON_ROOT}/office-runtime/node_modules" ]; then
  export NODE_PATH="${ADDON_ROOT}/office-runtime/node_modules${NODE_PATH:+:${NODE_PATH}}"
fi

echo "DSH MyGo Office Add-on mounted:"
echo "  DSH_PRIMARY_RUNTIME=${DSH_PRIMARY_RUNTIME}"
echo "  DSH_OFFICE_ADDON_DIR=${DSH_OFFICE_ADDON_DIR}"
"""


def _render_addon_readme(platform: str, spec: dict[str, Any]) -> str:
    mount_cmd = (
        r".\mount-addon.ps1 -PrimaryRuntime C:\path\to\DSH-MyGo\runtime"
        if platform == "win32-x64"
        else "source ./mount-addon.sh /Applications/DSH\\ MyGo.app/Contents/Resources/runtime"
    )
    return f"""# DSH MyGo Optional Office & Python Add-on ({platform})

This optional Form-B extension package provides offline document conversion
(`{spec['libreofficePlatformHint']}`) and portable Python runtime metadata
(`Python {spec['portablePython']['version']}` / `{spec['portablePython']['targetTriple']}`)
without increasing the size of the primary DSH MyGo desktop package.

## Mounting Against Primary Runtime (`DSH_PRIMARY_RUNTIME`)

1. Extract this archive next to your DSH MyGo installation (or any user-writable directory).
2. Optional: place a standalone Python runtime under `./python/` (`{spec['portablePython']['binRelative']}`).
3. Mount the extension into your shell session before launching DSH MyGo:

```text
{mount_cmd}
```

The mount script exports `DSH_PRIMARY_RUNTIME`, `DSH_OFFICE_ADDON_DIR`, `NODE_PATH`,
and prepends `./python` to `PATH` with zero administrator privileges required.
"""


def build_office_addon(
    *,
    repo_dir: Path,
    platform: str,
    out_dir: Path,
    cache_dir: Path = DEFAULT_CACHE_DIR,
    offline_manifest_only: bool = False,
) -> dict[str, Any]:
    if platform not in OFFICE_ADDON_SPECS:
        raise ValueError(f"Unsupported platform {platform!r}; expected one of {sorted(OFFICE_ADDON_SPECS)}")

    repo_dir = repo_dir.resolve()
    out_dir = assert_safe_cleanable_dir(out_dir, repo_dir, label="office-addon --out-dir")
    out_dir.mkdir(parents=True, exist_ok=True)

    lock_data = json.loads((repo_dir / "runtime" / "upstream.lock.json").read_text(encoding="utf-8"))
    dsh_version = lock_data["upstream"]["deepseekHarness"]["tag"].removeprefix("dsh-v")
    spec = OFFICE_ADDON_SPECS[platform]
    pinfo = PLATFORM_MAP[platform]

    bundle_name = f"dsh-mygo-office-addon-{platform}"
    stage_dir = assert_safe_cleanable_dir(out_dir / bundle_name, repo_dir, label="office-addon stageDir")
    if stage_dir.exists():
        shutil.rmtree(stage_dir)
    stage_dir.mkdir(parents=True, exist_ok=True)

    # 1. Optional npm installation of @deepseek-ai/dsh-skill-office (skipped in manifest-only mode).
    installed_office_pkg = False
    if not offline_manifest_only:
        host_node = find_host_node24(cache_dir)
        npm_path = shutil.which("npm")
        if host_node and (host_node.parent / "npm").is_file():
            npm_path = str(host_node.parent / "npm")
        if npm_path:
            office_dir = stage_dir / "office-runtime"
            office_dir.mkdir(parents=True, exist_ok=True)
            (office_dir / "package.json").write_text(
                json.dumps(
                    {
                        "name": f"dsh-mygo-office-addon-{platform}",
                        "private": True,
                        "version": dsh_version,
                        "dependencies": {spec["libreofficePackage"]: dsh_version},
                    },
                    indent=2,
                )
                + "\n",
                encoding="utf-8",
            )
            env = os.environ.copy()
            if host_node:
                env["PATH"] = f"{host_node.parent}{os.pathsep}{env.get('PATH', '')}"
            npm_cache = cache_dir / "npm"
            npm_cache.mkdir(parents=True, exist_ok=True)
            subprocess.run(
                [
                    npm_path,
                    "install",
                    f"--registry={NPM_REGISTRY}",
                    f"--cache={npm_cache}",
                    "--omit=dev",
                    "--no-audit",
                    "--no-fund",
                    "--ignore-scripts",
                    f"--os={pinfo['npm_os']}",
                    f"--cpu={pinfo['npm_cpu']}",
                ],
                cwd=str(office_dir),
                env=env,
                check=True,
            )
            installed_office_pkg = True

    # 2. Write addon-manifest.json, mount script, README, and compliance notices.
    manifest = {
        "schemaVersion": 1,
        "addon": "office-python",
        "platform": platform,
        "dshVersion": dsh_version,
        "primaryRuntimeEnv": "DSH_PRIMARY_RUNTIME",
        "libreoffice": {
            "package": spec["libreofficePackage"],
            "platformHint": spec["libreofficePlatformHint"],
            "bundled": installed_office_pkg,
        },
        "portablePython": spec["portablePython"],
        "mountScript": spec["mountScript"],
    }
    (stage_dir / "addon-manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    mount_path = stage_dir / spec["mountScript"]
    if platform == "win32-x64":
        mount_path.write_text(_render_mount_ps1(), encoding="utf-8")
    else:
        mount_path.write_text(_render_mount_sh(), encoding="utf-8")
        mount_path.chmod(0o755)

    (stage_dir / "README.md").write_text(_render_addon_readme(platform, spec), encoding="utf-8")
    shutil.copy2(repo_dir / "LICENSE", stage_dir / "LICENSE")
    shutil.copy2(repo_dir / "THIRD_PARTY_NOTICES.md", stage_dir / "THIRD_PARTY_NOTICES.md")

    dereference_symlinks(stage_dir)

    dir_audit = audit_target(stage_dir, platform, package_type="addon")
    if not dir_audit["ok"]:
        raise RuntimeError("Office add-on directory audit failed:\n  - " + "\n  - ".join(dir_audit["errors"]))

    zip_path = create_utf8_zip(stage_dir, out_dir / f"{bundle_name}.zip", root_prefix=bundle_name)
    zip_audit = audit_target(zip_path, platform, package_type="addon")
    if not zip_audit["ok"]:
        raise RuntimeError("Office add-on ZIP audit failed:\n  - " + "\n  - ".join(zip_audit["errors"]))

    seven_z_path = create_7z_archive(stage_dir, out_dir / f"{bundle_name}.7z")
    seven_z_audit = None
    if seven_z_path is not None:
        seven_z_audit = audit_target(seven_z_path, platform, package_type="addon")
        if not seven_z_audit["ok"]:
            raise RuntimeError("Office add-on 7z audit failed:\n  - " + "\n  - ".join(seven_z_audit["errors"]))

    return {
        "platform": platform,
        "stageDir": str(stage_dir),
        "zipPath": str(zip_path),
        "zipBytes": zip_path.stat().st_size,
        "sevenZPath": str(seven_z_path) if seven_z_path else None,
        "sevenZBytes": seven_z_path.stat().st_size if seven_z_path else None,
        "officePackageBundled": installed_office_pkg,
        "audit": {
            "dir": dir_audit,
            "zip": zip_audit,
            "sevenZ": seven_z_audit,
        },
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build optional Form-B Office/Python add-on pack for DSH MyGo.")
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--platform", choices=("win32-x64", "darwin-arm64"), required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR)
    parser.add_argument(
        "--offline-manifest-only",
        action="store_true",
        help="Generate manifest, mount scripts, and archives without downloading npm office packages",
    )
    args = parser.parse_args(argv)

    res = build_office_addon(
        repo_dir=args.repo,
        platform=args.platform,
        out_dir=args.out_dir,
        cache_dir=args.cache_dir,
        offline_manifest_only=args.offline_manifest_only,
    )
    print(json.dumps({k: v for k, v in res.items() if k != "audit"}, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
