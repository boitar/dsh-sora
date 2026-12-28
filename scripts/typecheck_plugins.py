#!/usr/bin/env python3
"""
Strict TypeScript (`tsc --noEmit`) gate for built-in `@dsh-sora/*` plugins.

Locates `tsc` and `@types/node` from:
  1. `DSH_SORA_TSC` env var (optional explicit path to `tsc` JS/binary),
  2. Cached toolchain under `~/.cache/dsh-sora/typecheck-tools/` (installed on
     demand via Node 24 from https://registry.npmjs.org/ — zero bytes added to
     the shipped runtime bundle).

Usage:
  python3 scripts/typecheck_plugins.py
  python3 scripts/typecheck_plugins.py --plugin session-import
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

from build_common import DEFAULT_CACHE_DIR, NPM_REGISTRY, find_host_node24

DEFAULT_PLUGINS = (
    "session-import",
    "offline-skins",
    "brand",
    "task-sidebar",
    "prompt-stash",
    "session-grants",
    "turbo-mode",
    "privacy-mask",
    "git-workbench",
    "workflow",
)


def ensure_typecheck_tools(cache_dir: Path, host_node: Path) -> tuple[Path, Path]:
    """Return `(tsc_js_path, type_roots_dir)`, caching `typescript` + `@types/node` outside the repo."""
    tools_dir = cache_dir / "typecheck-tools"
    tsc_js = tools_dir / "node_modules" / "typescript" / "bin" / "tsc"
    types_dir = tools_dir / "node_modules" / "@types"
    if tsc_js.is_file() and (types_dir / "node").is_dir():
        return tsc_js, types_dir

    tools_dir.mkdir(parents=True, exist_ok=True)
    pkg_json = tools_dir / "package.json"
    pkg_json.write_text(
        json.dumps(
            {
                "name": "dsh-sora-typecheck-tools",
                "private": True,
                "dependencies": {
                    "typescript": "^5.8.3",
                    "@types/node": "^24.0.0",
                },
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    env = os.environ.copy()
    env["PATH"] = f"{host_node.parent}{os.pathsep}{env.get('PATH', '')}"
    npm_bin = host_node.parent / ("npm.cmd" if os.name == "nt" else "npm")
    npm_cache = cache_dir / "npm"
    npm_cache.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            str(npm_bin),
            "install",
            "--prefix",
            str(tools_dir),
            f"--registry={NPM_REGISTRY}",
            f"--cache={npm_cache}",
            "--no-audit",
            "--no-fund",
            "--ignore-scripts",
        ],
        env=env,
        check=True,
    )
    if not tsc_js.is_file():
        raise RuntimeError(f"Failed to install typescript compiler into {tools_dir}")
    return tsc_js, types_dir


def typecheck_plugins(
    repo_dir: Path,
    plugins: tuple[str, ...] | list[str] = DEFAULT_PLUGINS,
    *,
    cache_dir: Path = DEFAULT_CACHE_DIR,
) -> None:
    repo_dir = repo_dir.resolve()
    host_node = find_host_node24(cache_dir)
    if host_node is None:
        raise RuntimeError("Host Node >= 24.9.0 not found; cannot run tsc --noEmit")

    tsc_env = os.environ.get("DSH_SORA_TSC", "").strip()
    if tsc_env:
        tsc_js = Path(tsc_env)
        types_dir = tsc_js.parent.parent.parent / "@types"
    else:
        tsc_js, types_dir = ensure_typecheck_tools(cache_dir, host_node)

    for plugin in plugins:
        tsconfig = repo_dir / "plugins" / plugin / "tsconfig.json"
        if not tsconfig.is_file():
            raise FileNotFoundError(f"Missing tsconfig.json for plugin {plugin!r}: {tsconfig}")
        cmd = [str(host_node), str(tsc_js), "--noEmit", "-p", str(tsconfig)]
        if types_dir.is_dir():
            cmd.extend(["--typeRoots", str(types_dir)])
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode != 0:
            detail = (res.stdout + "\n" + res.stderr).strip()
            raise RuntimeError(f"tsc --noEmit failed for plugins/{plugin}:\n{detail}")
        print(f"TYPECHECK PASSED: plugins/{plugin}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run strict tsc --noEmit across built-in DSH Sora plugins.")
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--plugin", action="append", default=[], help="Specific plugin directory name (repeatable)")
    parser.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR)
    args = parser.parse_args(argv)

    targets = args.plugin if args.plugin else list(DEFAULT_PLUGINS)
    typecheck_plugins(args.repo, targets, cache_dir=args.cache_dir)
    return 0


if __name__ == "__main__":
    sys.exit(main())
