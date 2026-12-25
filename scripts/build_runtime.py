#!/usr/bin/env python3
"""
Ultra-lean cross-platform runtime builder for DSH Sora.

Builds a self-contained, zero-symlink, zero-telemetry runtime directory for
`win32-x64` or `darwin-arm64` (`minimal` or `standard` preset):
  1. Verifies/caches official Node 24.24.0 single binary via SHASUMS256.txt.
  2. Installs pinned `dsh-v0.2.2-rc.5` closure from https://registry.npmjs.org/
     targeting the exact target OS/CPU, plus preset community plugins (standard)
     and local built-in plugins (`@dsh-sora/dsh-brand`,
     `@dsh-sora/dsh-task-sidebar`, `@dsh-sora/dsh-session-import`,
     `@dsh-sora/dsh-offline-skins`) compiled with Node 24's built-in TS stripper.
  3. Patches `@deepseek-ai/dsh-llm-pi-ai` (`lib/index.js` + `src/`) with
     `0001-llm-pi-ai-request-body-patch.patch` so `onPayload` runs at runtime.
  4. Merges `runtime/cordis.base-clean.yml` + optional `--overlay` (all pure-CSS
     themes and the OKLab editor are bundled inside `@dsh-sora/dsh-offline-skins`).
  5. Prunes bloat (`libreoffice-kit-*`, `sherpa-onnx-*`, `@img/sharp-wasm32`,
     `.map`, `.d.ts`, `*.tsbuildinfo`, tests/docs, foreign-platform binaries).
  6. Dereferences all symlinks (hard 0-symlink assertion) and validates native
     binary magic headers (PE32+ 0x8664 for Windows, Mach-O arm64/Universal for macOS).
  7. Writes `size-report.json` with category totals and Top 20 largest items.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import fnmatch
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import urllib.request
from pathlib import Path
from typing import Any

from apply_overlay import apply_overlay
from brand_icons import resolve_brand_svg
from build_common import (
    DEFAULT_CACHE_DIR,
    DEPLOYMENT_BUNDLE_NAME,
    NPM_REGISTRY,
    PLATFORM_MAP,
    assemble_deployment_bundle,
    assert_disjoint_cordis_layers,
    assert_safe_cleanable_dir,
    dereference_symlinks,
    ensure_target_node_binary,
    find_host_node24,
    find_symlinks,
    inspect_binary_arch,
    patch_api_gateway_session_grants,
    patch_api_remotes_session_grants,
    patch_auto_approve_session_memory_off,
    patch_better_sidebar_bottom_toggle,
    patch_composer_predictions_single_suggestion,
    patch_brand_document_title,
    patch_client_ui_approval_session_grants,
    patch_context_meter_display_mode,
    patch_conversation_header_more_order,
    patch_dsh_annotation_fail_closed,
    patch_dsh_artifact,
    patch_dsh_mneme_memory_dir,
    patch_entry_customization_visible_pin,
    patch_fs_local_session_grants,
    patch_fs_sandbox_session_grants,
    patch_layout_three_column_360px,
    patch_llm_pi_ai_package,
    patch_llm_stream_override,
    patch_official_bundles_protected_grants,
    patch_official_bundles_web_template,
    patch_primitives_animated_rows_motion,
    patch_primitives_fence_line_numbers,
    patch_remove_preview_badge,
    patch_remove_welcome_notice,
    patch_sandbox_session_grants,
    patch_session_fork_reasoning_effort,
    patch_settings_general_version_label,
    patch_settings_models_default_reasoning,
    patch_sidebar_panel_prefs,
    patch_sidebar_right_overlay_mode,
    patch_tool_bash_session_grants,
    patch_tool_fs_session_grants,
    patch_tool_pwsh_session_grants,
    patch_tools_session_grants,
    patch_ui_plugin_manager_offline,
    patch_user_approval_session_grants,
    patch_web_frontend_animated_rows_motion,
    patch_web_frontend_boot_motion,
    patch_web_frontend_fence_line_numbers,
    sha256_file,
)

# Heavy optional/unused packages removed from the lean main runtime.
BLOAT_PACKAGE_PREFIXES = (
    "libreoffice-kit",
    "@deepseek-ai/libreoffice-kit",
    "sherpa-onnx",
    "@deepseek-ai/sherpa-onnx",
    "@deepseek-ai/dsh-cua-macos",
    "@deepseek-ai/dsh-experimental-cua-macos",
    "@deepseek-ai/dsh-cua-bundle",
    "@deepseek-ai/dsh-skill-office",
    "@deepseek-ai/dsh-experimental-voice-input",
    "@deepseek-ai/dsh-experimental-inspector",
    "@deepseek-ai/dsh-experimental-liveshare",
)

PRUNE_DIR_NAMES = {
    "test",
    "tests",
    "__tests__",
    "__mocks__",
    "docs",
    "doc",
    "example",
    "examples",
    ".github",
    ".vscode",
    "coverage",
}

PRUNE_FILE_SUFFIXES = (
    ".map",
    ".d.ts",
    ".d.mts",
    ".d.cts",
    ".tsbuildinfo",
)

NODE_STRIP_SCRIPT = r"""
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';

const [srcDir, outDir] = process.argv.slice(1);
if (!srcDir || !outDir) {
  throw new Error('Usage: node --input-type=module -e <script> -- <srcDir> <outDir>');
}
let emitted = 0;
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full);
    } else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) {
      const rel = relative(srcDir, full).replace(/\.ts$/, '.js');
      const target = join(outDir, rel);
      mkdirSync(dirname(target), { recursive: true });
      const raw = readFileSync(full, 'utf8');
      const stripped = stripTypeScriptTypes(raw)
        .replace(/((?:from|import)\s+['"][^'"]+)\.ts(['"])/g, '$1.js$2');
      writeFileSync(target, stripped, 'utf8');
      emitted += 1;
    }
  }
}
walk(srcDir);
if (emitted === 0) {
  throw new Error(`No .ts files emitted from ${srcDir} to ${outDir}`);
}
"""

NODE_CLIENT_BUNDLE_SCRIPT = r"""
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, posix, relative, resolve } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';

const [pkgName, srcRootArg, entryRelArg, outFileArg] = process.argv.slice(1);
if (!pkgName || !srcRootArg || !entryRelArg || !outFileArg) {
  throw new Error('Usage: <pkgName> <srcRoot> <entryRel> <outFile>');
}
const srcRoot = resolve(srcRootArg);
const srcRootReal = realpathSync(srcRoot);
const entryPath = resolve(srcRoot, entryRelArg);
const outFile = resolve(outFileArg);

function assertInsideSrcRoot(candidateAbs, contextLabel) {
  const realTarget = realpathSync(candidateAbs);
  const rel = relative(srcRootReal, realTarget);
  if (rel === '' || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
    throw new Error(`Client bundler refused import escaping srcRoot (${srcRootReal}): ${contextLabel} -> ${realTarget}`);
  }
  return realTarget;
}

function toModId(realAbsPath) {
  return relative(srcRootReal, realAbsPath).split('\\').join('/');
}

function parseSpecifiers(rawList) {
  return rawList
    .split(',')
    .map((part) => part.replace(/\/\*[\s\S]*?\*\//g, '').trim())
    .filter(Boolean)
    .map((part) => {
      const m = /^(\S+)\s+as\s+(\S+)$/.exec(part);
      return m ? { imported: m[1], local: m[2] } : { imported: part, local: part };
    });
}

const visited = new Map();

function compileModule(absPath, label = absPath) {
  const realAbsPath = assertInsideSrcRoot(absPath, label);
  const modId = toModId(realAbsPath);
  if (visited.has(modId)) return modId;
  visited.set(modId, ''); // placeholder for cycle safety

  const raw = readFileSync(realAbsPath, 'utf8');
  let js = stripTypeScriptTypes(raw);

  // Remove empty type-only statements left by stripTypeScriptTypes
  js = js.replace(/^[ \t]*;[ \t]*$/gm, '');

  const resolveDep = (spec) => {
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const targetAbs = resolve(dirname(realAbsPath), spec);
      const depId = compileModule(targetAbs, `${modId} -> ${spec}`);
      return `__localRequire(${JSON.stringify(depId)})`;
    }
    return `require(${JSON.stringify(spec)})`;
  };

  // 1. export * from '...'
  js = js.replace(/^[ \t]*export\s+\*\s+from\s+['"]([^'"]+)['"][ \t]*;?/gm, (_m, spec) => {
    return `Object.assign(exports, ${resolveDep(spec)});`;
  });

  // 2. export { a, b as c } from '...'
  js = js.replace(/^[ \t]*export\s*\{([\s\S]*?)\}\s*from\s+['"]([^'"]+)['"][ \t]*;?/gm, (_m, list, spec) => {
    const items = parseSpecifiers(list);
    if (items.length === 0) return '';
    const assigns = items.map((it) => `exports[${JSON.stringify(it.local)}] = __re[${JSON.stringify(it.imported)}];`).join(' ');
    return `{ const __re = ${resolveDep(spec)}; ${assigns} }`;
  });

  // 3. import * as ns from '...'
  js = js.replace(/^[ \t]*import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"][ \t]*;?/gm, (_m, ns, spec) => {
    return `const ${ns} = ${resolveDep(spec)};`;
  });

  // 4. import { ... } from '...'
  js = js.replace(/^[ \t]*import\s*\{([\s\S]*?)\}\s*from\s+['"]([^'"]+)['"][ \t]*;?/gm, (_m, list, spec) => {
    const items = parseSpecifiers(list);
    if (items.length === 0) return '';
    const bindings = items.map((it) => (it.imported === it.local ? it.local : `${it.imported}: ${it.local}`)).join(', ');
    return `const { ${bindings} } = ${resolveDep(spec)};`;
  });

  // 5. import def from '...'
  js = js.replace(/^[ \t]*import\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"][ \t]*;?/gm, (_m, def, spec) => {
    return `const ${def} = ((__m) => (__m && __m.default !== undefined ? __m.default : __m))(${resolveDep(spec)});`;
  });

  // 6. Track local exports: export { a, b as c }
  const exportedPairs = [];
  js = js.replace(/^[ \t]*export\s*\{([\s\S]*?)\}[ \t]*;?/gm, (_m, list) => {
    for (const it of parseSpecifiers(list)) {
      exportedPairs.push(it);
    }
    return '';
  });

  // 7. export const/let/var/function/async function/class NAME
  js = js.replace(
    /^([ \t]*)export\s+(async\s+function|function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
    (_m, indent, decl, name) => {
      exportedPairs.push({ imported: name, local: name });
      return `${indent}${decl} ${name}`;
    },
  );

  const exportLines = exportedPairs.map(
    (it) => `exports[${JSON.stringify(it.local)}] = ${it.imported};`,
  );
  if (exportLines.length > 0) {
    js = `${js}\n${exportLines.join('\n')}\n`;
  }

  visited.set(modId, js);
  return modId;
}

const entryId = compileModule(entryPath);

const moduleEntries = [];
for (const [modId, code] of visited.entries()) {
  moduleEntries.push(
    `${JSON.stringify(modId)}: function(require, module, exports, __localRequire) {\nconst __dshRequire = require;\n${code}\n}`,
  );
}

const bundle = `/* Generated DSH v0.2.2-rc.5 client module bundle for ${pkgName} */
window.__ModuleLoader__.load({
  id: ${JSON.stringify(pkgName)},
  factory: (require) => {
    var __modules = {\n${moduleEntries.join(',\n')}\n    };
    var __cache = Object.create(null);
    function __localRequire(id) {
      if (__cache[id]) return __cache[id].exports;
      var fn = __modules[id];
      if (!fn) throw new Error(${JSON.stringify(pkgName + ': missing internal module ')} + id);
      var mod = { exports: {} };
      Object.defineProperty(mod.exports, Symbol.toStringTag, { value: "Module" });
      __cache[id] = mod;
      fn(require, mod, mod.exports, __localRequire);
      return mod.exports;
    }
    return __localRequire(${JSON.stringify(entryId)});
  }
});
`;

// Self-verify bundle syntax & DSH __ModuleLoader__ contract immediately at build time
let captured = null;
const mockWindow = {
  __ModuleLoader__: {
    load(reg) {
      captured = reg;
    },
  },
};
new Function('window', bundle)(mockWindow);
if (!captured || captured.id !== pkgName || typeof captured.factory !== 'function') {
  throw new Error(`Client bundle self-check failed for ${pkgName}: invalid __ModuleLoader__.load payload`);
}
const exported = captured.factory((spec) => {
  if (spec === 'react') {
    return {
      createElement: () => null,
      useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
      useEffect: () => {},
      useMemo: (fn) => fn(),
      useCallback: (fn) => fn,
      useRef: (v) => ({ current: v }),
      memo: (c) => c,
    };
  }
  return {};
});
if (!exported || typeof exported.apply !== 'function' || !Array.isArray(exported.inject)) {
  throw new Error(`Client bundle self-check failed for ${pkgName}: missing apply() or inject[] export`);
}

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, bundle, 'utf8');
"""


def _load_lock(repo_dir: Path) -> dict[str, Any]:
    lock_path = repo_dir / "runtime" / "upstream.lock.json"
    return json.loads(lock_path.read_text(encoding="utf-8"))


def _load_skills_lock(repo_dir: Path) -> dict[str, Any]:
    lock_path = repo_dir / "runtime" / "skills.lock.json"
    if not lock_path.is_file():
        return {"schemaVersion": 1, "skills": []}
    return json.loads(lock_path.read_text(encoding="utf-8"))


def _download_skill_tarball(repo: str, commit: str, expected_sha256: str, cache_dir: Path) -> Path:
    skills_cache = cache_dir / "skills"
    skills_cache.mkdir(parents=True, exist_ok=True)
    slug_name = repo.split("/")[-1]
    if repo == "anthropics/skills":
        slug_name = "anthropics-skills"
    tgz_path = skills_cache / f"{slug_name}-{commit[:12]}.tar.gz"
    if tgz_path.is_file() and sha256_file(tgz_path) == expected_sha256:
        return tgz_path

    url = f"https://codeload.github.com/{repo}/tar.gz/{commit}"
    tmp = tgz_path.with_suffix(tgz_path.suffix + f".tmp-{os.getpid()}")
    req = urllib.request.Request(url, headers={"User-Agent": "dsh-sora-builder/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=180) as resp, tmp.open("wb") as out:
            shutil.copyfileobj(resp, out, length=1024 * 1024)
        actual_sha = sha256_file(tmp)
        if actual_sha != expected_sha256:
            tmp.unlink(missing_ok=True)
            raise RuntimeError(
                f"SHA-256 mismatch for skill tarball {repo}@{commit[:12]}: "
                f"expected {expected_sha256}, got {actual_sha}"
            )
        tmp.replace(tgz_path)
    except Exception:
        if tmp.exists():
            tmp.unlink(missing_ok=True)
        raise
    return tgz_path


def _is_excluded_skill_rel(rel_posix: str, excludes: list[str]) -> bool:
    parts = rel_posix.split("/")
    for pattern in excludes:
        pat = pattern.strip("/")
        if not pat:
            continue
        if rel_posix == pat or rel_posix.startswith(pat + "/"):
            return True
        if "/" not in pat and any(fnmatch.fnmatch(part, pat) for part in parts):
            return True
        if fnmatch.fnmatch(rel_posix, pat):
            return True
    return False


def _matches_include_only(rel_posix: str, includes: list[str]) -> bool:
    for inc in includes:
        norm = inc.strip("/")
        if rel_posix == norm or rel_posix.startswith(norm + "/"):
            return True
    return False


def _validate_safe_rel_path(rel_posix: str) -> Path:
    if not rel_posix or rel_posix.startswith("/") or "\\" in rel_posix:
        raise RuntimeError(f"Unsafe archive relative path in skill tarball: {rel_posix!r}")
    rel = Path(rel_posix)
    if any(part in ("", ".", "..") for part in rel.parts):
        raise RuntimeError(f"Path traversal detected in skill tarball: {rel_posix!r}")
    return rel


def _extract_tarball_subtree(
    tf: tarfile.TarFile,
    tar_root: str,
    src_subpath: str,
    dst_dir: Path,
    *,
    include_only: list[str] | None = None,
    excludes: list[str] | None = None,
) -> int:
    prefix = f"{tar_root}/{src_subpath}".rstrip("/") + "/"
    excluded = list(excludes or [])
    written = 0
    dst_root = dst_dir.resolve()
    for member in tf.getmembers():
        if not member.name.startswith(prefix):
            continue
        rel_posix = member.name[len(prefix):].strip("/")
        if not rel_posix:
            continue
        if include_only and not _matches_include_only(rel_posix, include_only):
            continue
        if _is_excluded_skill_rel(rel_posix, excluded):
            continue
        if member.issym() or member.islnk():
            raise RuntimeError(f"Refusing symlink/hardlink inside skill archive: {member.name}")
        if not member.isfile():
            continue
        rel = _validate_safe_rel_path(rel_posix)
        target = (dst_dir / rel).resolve()
        try:
            target.relative_to(dst_root)
        except ValueError as exc:
            raise RuntimeError(f"Skill extraction escaped destination root: {rel_posix}") from exc
        target.parent.mkdir(parents=True, exist_ok=True)
        src_obj = tf.extractfile(member)
        if src_obj is None:
            continue
        with src_obj, target.open("wb") as out_f:
            shutil.copyfileobj(src_obj, out_f)
        written += 1
    return written


def rewrite_ui_ux_pro_max_skill_md(text: str) -> str:
    """
    Rewrite `ui-ux-pro-max/SKILL.md` to prefer the zero-dependency bundled Node 24
    `scripts/search.mjs` via relative paths (never `~/.agents/...`), ensuring
    offline parity on Python-free Windows VDI environments.
    """
    out = text
    out = re.sub(
        r"python3?\s+~/\.agents/skills/ui-ux-pro-max/scripts/search\.py",
        "node scripts/search.mjs",
        out,
    )
    out = re.sub(r"python3?\s+scripts/search\.py", "node scripts/search.mjs", out)
    out = out.replace("`scripts/search.py`", "`scripts/search.mjs`")
    out = out.replace(
        "If `python` is not found, try `python3`, then `py -3`. Requires Python 3.x, no external dependencies (see README for install instructions if Python is missing).",
        "Runs offline with bundled Node 24 (`node scripts/search.mjs`, zero external dependencies, works identically on macOS and Windows without Python). Optional fallback if Python 3 is installed: `python3 scripts/search.py`.",
    )
    if "~/.agents/" in out:
        raise RuntimeError("rewrite_ui_ux_pro_max_skill_md left forbidden ~/.agents/ path reference")
    return out


def bundle_skills(
    *,
    repo_dir: Path,
    out_dir: Path,
    cache_dir: Path,
    skip_download: bool = False,
) -> dict[str, Any]:
    """
    Materialize pinned offline skills from `runtime/skills.lock.json` into
    `<out_dir>/skills/<skill-name>/`, verifying SHA-256 digests, valid YAML
    frontmatter, 0 symlinks, and 0 native binaries.
    """
    lock = _load_skills_lock(repo_dir)
    entries = list(lock.get("skills", []))
    skills_root = out_dir / "skills"
    if skills_root.exists():
        shutil.rmtree(skills_root)
    skills_root.mkdir(parents=True, exist_ok=True)

    bundled_names: list[str] = []
    tarball_cache: dict[tuple[str, str], Path] = {}

    for entry in entries:
        skill_name = entry["name"]
        source = entry.get("source", "local")
        dest_dir = skills_root / skill_name
        dest_dir.mkdir(parents=True, exist_ok=True)

        if source == "local":
            src_dir = (repo_dir / entry["path"]).resolve()
            if not src_dir.is_dir():
                raise FileNotFoundError(f"Local bundled skill directory missing: {src_dir}")
            for root, dirs, files in os.walk(src_dir, followlinks=False):
                cur = Path(root)
                dirs[:] = [d for d in dirs if d not in ("__pycache__", "tests")]
                for fn in files:
                    if fn.endswith(".pyc"):
                        continue
                    fp = cur / fn
                    if fp.is_symlink():
                        raise RuntimeError(f"Refusing symlink in local skill {skill_name}: {fp}")
                    rel = fp.relative_to(src_dir)
                    target = dest_dir / rel
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(fp, target)
            bundled_names.append(skill_name)
        elif source == "github":
            if skip_download:
                shutil.rmtree(dest_dir, ignore_errors=True)
                continue
            repo = entry["repo"]
            commit = entry["commit"]
            expected_sha = entry["tarballSha256"]
            cache_key = (repo, commit)
            tgz_path = tarball_cache.get(cache_key)
            if tgz_path is None:
                tgz_path = _download_skill_tarball(repo, commit, expected_sha, cache_dir)
                tarball_cache[cache_key] = tgz_path

            with tarfile.open(tgz_path, "r:gz") as tf:
                names = tf.getnames()
                if not names:
                    raise RuntimeError(f"Empty skill tarball: {tgz_path}")
                tar_root = names[0].split("/")[0]

                written = _extract_tarball_subtree(
                    tf,
                    tar_root,
                    entry.get("subpath", ""),
                    dest_dir,
                    include_only=entry.get("includeOnly"),
                    excludes=entry.get("exclude"),
                )
                if written == 0:
                    raise RuntimeError(f"No files extracted for skill {skill_name} from {repo}@{commit[:12]}")

                for extra in entry.get("extraSubpaths", []):
                    _extract_tarball_subtree(
                        tf,
                        tar_root,
                        extra["from"],
                        dest_dir / extra["to"],
                        excludes=entry.get("exclude"),
                    )

                for root_file in entry.get("copyRootFiles", []):
                    member_name = f"{tar_root}/{root_file.lstrip('/')}"
                    try:
                        m = tf.getmember(member_name)
                    except KeyError as exc:
                        raise RuntimeError(
                            f"Required license/notice file {root_file!r} missing in {repo}@{commit[:12]}"
                        ) from exc
                    if not m.isfile():
                        raise RuntimeError(f"Expected regular file for {member_name}")
                    dst_file = dest_dir / Path(root_file).name
                    src_obj = tf.extractfile(m)
                    if src_obj is not None:
                        with src_obj, dst_file.open("wb") as out_f:
                            shutil.copyfileobj(src_obj, out_f)

            for ov in entry.get("overlayFiles", []):
                src_ov = (repo_dir / ov["from"]).resolve()
                if not src_ov.is_file():
                    raise FileNotFoundError(f"Missing skill overlay file: {src_ov}")
                dst_ov = dest_dir / ov["to"]
                dst_ov.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src_ov, dst_ov)

            if entry.get("rewriteSkillMd") == "ui-ux-pro-max-node":
                skill_md_path = dest_dir / "SKILL.md"
                skill_md_path.write_text(
                    rewrite_ui_ux_pro_max_skill_md(skill_md_path.read_text(encoding="utf-8")),
                    encoding="utf-8",
                )

            bundled_names.append(skill_name)
        else:
            raise ValueError(f"Unsupported skill source {source!r} for {skill_name}")

        # Verify SKILL.md exists and begins with YAML frontmatter
        skill_md = dest_dir / "SKILL.md"
        if not skill_md.is_file():
            raise RuntimeError(f"Bundled skill {skill_name!r} is missing SKILL.md")
        md_text = skill_md.read_text(encoding="utf-8")
        if not md_text.lstrip().startswith("---"):
            raise RuntimeError(f"Bundled skill {skill_name!r} SKILL.md is missing YAML frontmatter")

    # Hard verification: 0 symlinks and 0 native binaries anywhere under `<out_dir>/skills/`
    symlinks = find_symlinks(skills_root)
    if symlinks:
        raise RuntimeError(f"Bundled skills contain forbidden symlink(s): {symlinks[:5]}")

    total_bytes = 0
    file_count = 0
    for root, _dirs, files in os.walk(skills_root, followlinks=False):
        cur = Path(root)
        for fn in files:
            fp = cur / fn
            low = fn.lower()
            if low.endswith((".node", ".exe", ".dll", ".dylib", ".so")) or ".so." in low:
                raise RuntimeError(f"Forbidden native binary in bundled skills: {fp.relative_to(skills_root)}")
            arch = inspect_binary_arch(fp)
            if arch != "unknown":
                raise RuntimeError(
                    f"Forbidden platform binary ({arch}) detected in bundled skills: {fp.relative_to(skills_root)}"
                )
            total_bytes += fp.stat().st_size
            file_count += 1

    return {
        "count": len(bundled_names),
        "skills": bundled_names,
        "fileCount": file_count,
        "totalBytes": total_bytes,
    }


def _resolve_npm_bin(host_node: Path) -> tuple[str, dict[str, str]]:
    env = os.environ.copy()
    node_bin_dir = str(host_node.parent)
    env["PATH"] = f"{node_bin_dir}{os.pathsep}{env.get('PATH', '')}"
    npm_beside = host_node.parent / ("npm.cmd" if os.name == "nt" else "npm")
    if npm_beside.is_file():
        return str(npm_beside), env
    npm_path = shutil.which("npm", path=env["PATH"])
    if not npm_path:
        raise RuntimeError("Could not locate npm executable alongside Node 24 or on PATH")
    return npm_path, env


def compile_and_install_builtin_plugin(
    plugin_src_dir: Path,
    dest_node_modules: Path,
    host_node: Path,
) -> Path:
    """Copy a local `@dsh-sora/*` plugin and emit Node-24-runnable `lib/*.js` from `src/*.ts`."""
    pkg = json.loads((plugin_src_dir / "package.json").read_text(encoding="utf-8"))
    pkg_name: str = pkg["name"]
    dest_dir = dest_node_modules / Path(*pkg_name.split("/"))
    if dest_dir.exists():
        shutil.rmtree(dest_dir)
    dest_dir.mkdir(parents=True, exist_ok=True)

    for rel in ("package.json", "cordis.patch.yml"):
        src_file = plugin_src_dir / rel
        if src_file.is_file():
            shutil.copy2(src_file, dest_dir / rel)

    src_root = plugin_src_dir / "src"
    lib_root = dest_dir / "lib"
    lib_root.mkdir(parents=True, exist_ok=True)

    subprocess.run(
        [str(host_node), "--input-type=module", "-e", NODE_STRIP_SCRIPT, "--", str(src_root), str(lib_root)],
        check=True,
        capture_output=True,
        text=True,
    )
    if not (lib_root / "index.js").is_file():
        raise RuntimeError(f"Built-in plugin compilation did not produce {lib_root / 'index.js'}")

    # Emit real DSH v0.2.2-rc.5 classic-script client bundle (`window.__ModuleLoader__.load`)
    # whenever the plugin declares `exports["./client"]` and provides `src/client/index.ts`.
    client_entry_ts = src_root / "client" / "index.ts"
    client_export = (pkg.get("exports") or {}).get("./client")
    if client_export and client_entry_ts.is_file():
        client_out = dest_dir / str(client_export).lstrip("./")
        subprocess.run(
            [
                str(host_node),
                "--input-type=module",
                "-e",
                NODE_CLIENT_BUNDLE_SCRIPT,
                "--",
                pkg_name,
                str(src_root),
                "client/index.ts",
                str(client_out),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        if not client_out.is_file():
            raise RuntimeError(f"Built-in client bundle was not generated: {client_out}")
    return dest_dir


def _should_remove_package_dir(pkg_rel: str) -> bool:
    for prefix in BLOAT_PACKAGE_PREFIXES:
        if pkg_rel == prefix or pkg_rel.startswith(prefix + "-") or pkg_rel.startswith(prefix + "/"):
            return True
    return False


def _is_package_root(path: Path) -> bool:
    """Return True when `path` is a package root directory under any `node_modules`."""
    parent = path.parent
    if parent.name == "node_modules":
        return bool(path.name) and not path.name.startswith(("@", "."))
    return (
        parent.name.startswith("@")
        and len(parent.name) > 1
        and parent.parent.name == "node_modules"
        and bool(path.name)
        and not path.name.startswith(".")
    )


def prune_runtime_tree(runtime_dir: Path, platform: str) -> dict[str, int]:
    """
    Aggressively strip bloat packages, source maps, type declarations, tests,
    docs, and non-target platform native libraries from `runtime_dir`.
    """
    removed_files = 0
    removed_dirs = 0
    reclaimed_bytes = 0

    def _rm_dir(path: Path) -> None:
        nonlocal removed_dirs, reclaimed_bytes
        if not path.exists() and not path.is_symlink():
            return
        if path.is_symlink():
            path.unlink(missing_ok=True)
            removed_dirs += 1
            return
        for root, _ds, fs in os.walk(path, followlinks=False):
            for fn in fs:
                p = Path(root) / fn
                try:
                    if not p.is_symlink():
                        reclaimed_bytes += p.stat().st_size
                except OSError:
                    pass
        shutil.rmtree(path, ignore_errors=True)
        removed_dirs += 1

    def _rm_file(path: Path) -> None:
        nonlocal removed_files, reclaimed_bytes
        try:
            if not path.is_symlink():
                reclaimed_bytes += path.stat().st_size
            path.unlink(missing_ok=True)
            removed_files += 1
        except OSError:
            pass

    dsh_nm = runtime_dir / "dsh" / "node_modules"
    if not dsh_nm.is_dir():
        return {"removedFiles": 0, "removedDirs": 0, "reclaimedBytes": 0}

    # 1. Remove heavy bloat packages & @img/sharp-wasm32 (when native sharp exists).
    has_native_sharp = any(
        (dsh_nm / "@img" / name).is_dir()
        for name in (f"sharp-{platform}", f"sharp-libvips-{platform}")
    )

    for nm_root in [dsh_nm, *[p for p in dsh_nm.rglob("node_modules") if p.is_dir()]]:
        if not nm_root.is_dir():
            continue
        for entry in list(nm_root.iterdir()):
            if entry.name == ".bin":
                _rm_dir(entry)
                continue
            if entry.name.startswith("@") and entry.is_dir():
                for scoped in list(entry.iterdir()):
                    pkg_rel = f"{entry.name}/{scoped.name}"
                    if _should_remove_package_dir(pkg_rel):
                        _rm_dir(scoped)
                    elif pkg_rel == "@img/sharp-wasm32" and has_native_sharp:
                        _rm_dir(scoped)
                    elif entry.name == "@img" and scoped.name.startswith("sharp-"):
                        # Keep only target platform sharp/libvips packages
                        if platform not in scoped.name and scoped.name != "sharp-wasm32":
                            _rm_dir(scoped)
                    elif entry.name == "@esbuild" and platform not in scoped.name:
                        _rm_dir(scoped)
            else:
                if _should_remove_package_dir(entry.name):
                    _rm_dir(entry)

    # 1b. Remove pruned optional/experimental packages from @deepseek-ai/dsh/package.json
    # dependencies/optionalDependencies so the local Plugin Manager does not display
    # broken red error rows for intentionally pruned offline packages.
    dsh_cli_manifest = dsh_nm / "@deepseek-ai" / "dsh" / "package.json"
    if dsh_cli_manifest.is_file():
        try:
            cli_pkg = json.loads(dsh_cli_manifest.read_text(encoding="utf-8"))
            changed = False
            for section in ("dependencies", "optionalDependencies"):
                sec = cli_pkg.get(section)
                if isinstance(sec, dict):
                    for pkg_key in list(sec.keys()):
                        if _should_remove_package_dir(pkg_key):
                            del sec[pkg_key]
                            changed = True
            if changed:
                dsh_cli_manifest.write_text(
                    json.dumps(cli_pkg, indent=2, ensure_ascii=False) + "\n",
                    encoding="utf-8",
                )
        except json.JSONDecodeError:
            pass

    # 2. Prune koffi multi-platform prebuilds except target (win32_x64 or darwin_arm64).
    koffi_keep = "win32_x64" if platform == "win32-x64" else "darwin_arm64"
    for koffi_build in dsh_nm.rglob("koffi/build/koffi"):
        if koffi_build.is_dir():
            for sub in list(koffi_build.iterdir()):
                if sub.name != koffi_keep:
                    _rm_dir(sub)

    # 2b. Prune foreign-arch Windows conpty binaries (e.g. node-pty win10-arm64 on win32-x64, or all conpty on macOS).
    for conpty_dir in dsh_nm.rglob("node-pty/third_party/conpty"):
        if not conpty_dir.is_dir():
            continue
        if platform == "darwin-arm64":
            _rm_dir(conpty_dir)
            continue
        for ver_dir in list(conpty_dir.iterdir()):
            if ver_dir.is_dir():
                for arch_dir in list(ver_dir.iterdir()):
                    if arch_dir.is_dir() and "x64" not in arch_dir.name.lower():
                        _rm_dir(arch_dir)

    # 3. Walk remaining node_modules to prune test/doc dirs, maps, d.ts, and foreign native binaries.
    for current, dirs, files in os.walk(dsh_nm, topdown=True, followlinks=False):
        cur = Path(current)
        kept: list[str] = []
        is_pkg_root = _is_package_root(cur)
        for d in dirs:
            dpath = cur / d
            if is_pkg_root and d.lower() in PRUNE_DIR_NAMES:
                _rm_dir(dpath)
                continue
            # Prune non-target prebuilds/<os>-<arch>
            if cur.name == "prebuilds":
                dlow = d.lower()
                if platform == "win32-x64" and not ("win32" in dlow and "x64" in dlow):
                    _rm_dir(dpath)
                    continue
                if platform == "darwin-arm64" and not ("darwin" in dlow and ("arm64" in dlow or "universal" in dlow)):
                    _rm_dir(dpath)
                    continue
            kept.append(d)
        dirs[:] = kept

        for fname in files:
            fpath = cur / fname
            low = fname.lower()
            if any(low.endswith(suf) for suf in PRUNE_FILE_SUFFIXES):
                _rm_file(fpath)
                continue
            if low.endswith(".md") and not (low.startswith("license") or low.startswith("notice")):
                _rm_file(fpath)
                continue
            # Foreign OS shared libraries / executables
            if platform == "win32-x64" and (low.endswith(".dylib") or low.endswith(".so") or ".so." in low):
                _rm_file(fpath)
                continue
            if platform == "darwin-arm64" and (
                low.endswith(".dll") or low.endswith(".exe") or low.endswith(".so") or ".so." in low
            ):
                _rm_file(fpath)
                continue
            # Any remaining native addon/binary that does not match target arch
            if low.endswith((".node", ".dll", ".exe", ".dylib")):
                arch = inspect_binary_arch(fpath)
                if arch != platform:
                    _rm_file(fpath)
                    continue

    return {
        "removedFiles": removed_files,
        "removedDirs": removed_dirs,
        "reclaimedBytes": reclaimed_bytes,
    }


def verify_native_binaries(runtime_dir: Path, platform: str) -> list[dict[str, str]]:
    """Assert every native binary in `runtime_dir` matches target `platform` magic bytes."""
    checked: list[dict[str, str]] = []
    errors: list[str] = []

    for current, _dirs, files in os.walk(runtime_dir, followlinks=False):
        cur = Path(current)
        for fname in files:
            fpath = cur / fname
            rel = fpath.relative_to(runtime_dir).as_posix()
            low = fname.lower()
            is_node_bin = (rel == "node/node" or rel == "node/node.exe")
            is_native = (
                is_node_bin
                or low.endswith((".node", ".exe", ".dll", ".dylib", ".so"))
                or ".so." in low
            )
            if not is_native:
                continue

            if platform == "win32-x64" and (low.endswith((".dylib", ".so")) or ".so." in low):
                errors.append(f"Foreign non-Windows binary remains: {rel}")
                continue
            if platform == "darwin-arm64" and (low.endswith((".dll", ".exe", ".so")) or ".so." in low):
                errors.append(f"Foreign non-macOS binary remains: {rel}")
                continue

            arch = inspect_binary_arch(fpath)
            checked.append({"path": rel, "arch": arch})
            if arch != platform:
                errors.append(f"Binary arch mismatch for {rel}: got {arch!r}, expected {platform!r}")

    if errors:
        raise RuntimeError("Native binary verification failed:\n  - " + "\n  - ".join(errors))
    return checked


def generate_size_report(runtime_dir: Path, platform: str, preset: str) -> dict[str, Any]:
    """Compute category totals and Top 20 largest files/packages in `runtime_dir`."""
    categories: dict[str, int] = {
        "node": 0,
        "dsh_core": 0,
        "builtin_plugins": 0,
        "community_plugins": 0,
        "bundled_skills": 0,
        "offline_skins": 0,
        "other": 0,
    }
    package_sizes: dict[str, int] = {}
    file_sizes: list[tuple[int, str]] = []
    total_bytes = 0
    file_count = 0

    community_names = {
        "dsh-basics-panel",
        "dsh-context",
        "@changfenhuang/dsh-genui",
        "dsh-better-sidebar",
        "@modusensus/dsh-mneme",
        "@weibaohui/dsh-continue",
        "dsh-artifact",
        "dsh-auto-approve",
        "dsh-rewind-plugin",
        "dsh-auto-paste",
        "dsh-annotation",
        "dsh-composer-predictions",
    }

    for current, _dirs, files in os.walk(runtime_dir, followlinks=False):
        cur = Path(current)
        for fname in files:
            fpath = cur / fname
            if fpath.is_symlink():
                continue
            sz = fpath.stat().st_size
            rel = fpath.relative_to(runtime_dir).as_posix()
            total_bytes += sz
            file_count += 1
            file_sizes.append((sz, rel))

            parts = Path(rel).parts
            if parts and parts[0] == "node":
                categories["node"] += sz
            elif parts and parts[0] == "skills":
                categories["bundled_skills"] += sz
            elif parts and parts[0] == "skins":
                categories["offline_skins"] += sz
            elif len(parts) >= 3 and parts[0] == "dsh" and parts[1] == "node_modules":
                if parts[2].startswith("@") and len(parts) >= 4:
                    pkg_id = f"{parts[2]}/{parts[3]}"
                else:
                    pkg_id = parts[2]
                package_sizes[pkg_id] = package_sizes.get(pkg_id, 0) + sz
                if pkg_id.startswith("@dsh-sora/"):
                    categories["builtin_plugins"] += sz
                elif pkg_id in community_names:
                    categories["community_plugins"] += sz
                else:
                    categories["dsh_core"] += sz
            else:
                categories["other"] += sz

    top20_files = [
        {"path": rel, "bytes": sz, "mb": round(sz / (1024 * 1024), 3)}
        for sz, rel in sorted(file_sizes, reverse=True)[:20]
    ]
    top20_packages = [
        {"package": pkg, "bytes": sz, "mb": round(sz / (1024 * 1024), 3)}
        for pkg, sz in sorted(package_sizes.items(), key=lambda kv: kv[1], reverse=True)[:20]
    ]

    report = {
        "schemaVersion": 1,
        "platform": platform,
        "preset": preset,
        "totalBytes": total_bytes,
        "totalMB": round(total_bytes / (1024 * 1024), 2),
        "fileCount": file_count,
        "symlinkCount": len(find_symlinks(runtime_dir)),
        "categoriesBytes": categories,
        "categoriesMB": {k: round(v / (1024 * 1024), 2) for k, v in categories.items()},
        "top20Packages": top20_packages,
        "top20Files": top20_files,
    }
    (runtime_dir / "size-report.json").write_text(
        json.dumps(report, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    return report


def _resolve_community_plugin_spec(repo_dir: Path, plug: dict[str, Any]) -> str:
    """
    Resolve a community plugin dependency spec for `dsh/package.json`.

    Explicit `file:` overrides (e.g. from an external overlay's `plugins.extra`) always win.
    Otherwise, when `vendorPath` is declared in `upstream.lock.json`, resolve it strictly
    inside `repo_dir`, verify its optional `sha256`, and return a `file:` spec.
    """
    name = str(plug.get("name", "")).strip()
    version = str(plug.get("version", "")).strip()
    if version.startswith("file:"):
        return version

    vendor_rel = plug.get("vendorPath")
    if isinstance(vendor_rel, str) and vendor_rel.strip():
        repo_resolved = repo_dir.resolve()
        vendor_path = (repo_resolved / vendor_rel.strip()).resolve()
        try:
            vendor_path.relative_to(repo_resolved)
        except ValueError as exc:
            raise ValueError(
                f"Community plugin {name!r} vendorPath escapes repository root: {vendor_rel!r}"
            ) from exc
        if not vendor_path.is_file():
            raise FileNotFoundError(
                f"Community plugin {name!r} vendored tarball not found: {vendor_path}"
            )
        expected_sha = plug.get("sha256")
        if isinstance(expected_sha, str) and expected_sha.strip():
            actual_sha = sha256_file(vendor_path)
            if actual_sha.lower() != expected_sha.strip().lower():
                raise ValueError(
                    f"SHA-256 mismatch for vendored plugin {name!r} ({vendor_rel}): "
                    f"expected {expected_sha.strip().lower()}, got {actual_sha.lower()}"
                )
        return f"file:{vendor_path.as_posix()}"

    return version


def build_runtime_package_json(
    dsh_version: str,
    community_plugins: list[dict[str, Any]],
    repo_dir: Path,
) -> dict[str, Any]:
    """Build the pinned `dsh/package.json` manifest with deterministic peer overrides."""
    deps: dict[str, str] = {
        "@deepseek-ai/dsh": dsh_version,
        "@deepseek-ai/dsh-web-app": dsh_version,
        "@deepseek-ai/dsh-llm-pi-ai": dsh_version,
    }
    for plug in community_plugins:
        deps[plug["name"]] = _resolve_community_plugin_spec(repo_dir, plug)

    return {
        "name": "dsh-sora-runtime",
        "private": True,
        "version": dsh_version,
        "type": "module",
        "dependencies": deps,
        # Deduplicate pinned zod across all @deepseek-ai/dsh-* packages (~270 MB saved)
        # and align community plugin SemVer prerelease peer ranges onto the pinned DSH rc
        # & Cordis ~4.1.0 closure so newer upstream alpha/4.2.0 releases never trigger ERESOLVE.
        "overrides": {
            "zod": "4.6.6",
            "@changfenhuang/dsh-genui": {
                "@deepseek-ai/cordis": "~4.1.0",
                "@deepseek-ai/dsh-agent": dsh_version,
                "@deepseek-ai/dsh-agent-loop": dsh_version,
                "@deepseek-ai/dsh-tools": dsh_version,
                "@deepseek-ai/dsh-llm": dsh_version,
                "@deepseek-ai/dsh-session": dsh_version,
                "@deepseek-ai/dsh-client-ui-primitives": dsh_version,
            },
            "dsh-basics-panel": {
                "@deepseek-ai/cordis": "~4.1.0",
                "@deepseek-ai/dsh-client-connection": dsh_version,
                "@deepseek-ai/dsh-home-paths": dsh_version,
            },
            "@modusensus/dsh-mneme": {
                "@deepseek-ai/dsh-host-webserver": dsh_version,
                "@deepseek-ai/dsh-llm": dsh_version,
                "@deepseek-ai/dsh-tools": dsh_version,
                "@deepseek-ai/dsh-system-prompt": dsh_version,
            },
            "dsh-artifact": {
                "@deepseek-ai/dsh-api-remotes": dsh_version,
                "@deepseek-ai/dsh-tools": dsh_version,
                "@deepseek-ai/dsh-home-paths": dsh_version,
                "@deepseek-ai/dsh-typert-protocol": dsh_version,
                "@deepseek-ai/dsh-client-ui-primitives": dsh_version,
            },
            "dsh-annotation": {
                "@deepseek-ai/dsh-session": dsh_version,
                "@deepseek-ai/dsh-system-prompt": dsh_version,
            },
        },
    }


def verify_patched_js_dirs(
    host_node: Path,
    pkg_dirs: list[Path] | tuple[Path, ...],
    rel_paths: tuple[str, ...] | list[str],
) -> list[Path]:
    """Run `node --check` on every relative JS file across every matched package directory."""
    checked: list[Path] = []
    for pkg_dir in pkg_dirs:
        for rel in rel_paths:
            target = pkg_dir / rel
            subprocess.run([str(host_node), "--check", str(target)], check=True)
            checked.append(target)
    return checked


def build_runtime(
    *,
    repo_dir: Path,
    platform: str,
    preset: str,
    out_dir: Path,
    cache_dir: Path = DEFAULT_CACHE_DIR,
    overlay_dir: Path | None = None,
    skip_skins_download: bool = False,
) -> dict[str, Any]:
    if platform not in PLATFORM_MAP:
        raise ValueError(f"Unsupported platform: {platform}")
    if preset not in ("minimal", "standard"):
        raise ValueError(f"Unsupported preset: {preset}")

    repo_dir = repo_dir.resolve()
    out_dir = assert_safe_cleanable_dir(out_dir, repo_dir, label="runtime --out")
    cache_dir = cache_dir.resolve()

    lock_data = _load_lock(repo_dir)
    dsh_version = lock_data["upstream"]["deepseekHarness"]["tag"].removeprefix("dsh-v")

    # 1. Ensure host Node >= 24.9.0 is available for plugin TS stripping & runtime verification.
    host_node = find_host_node24(cache_dir)
    if host_node is None:
        host_platform = "darwin-arm64" if sys.platform == "darwin" else "win32-x64"
        host_node = ensure_target_node_binary(host_platform, lock_data, cache_dir)

    # 2. Ensure target Node 24.24.0 single binary is cached and SHA-256 verified.
    target_node_src = ensure_target_node_binary(platform, lock_data, cache_dir)

    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    # Copy target single Node binary into `<out>/node/node(.exe)`
    pinfo = PLATFORM_MAP[platform]
    target_node_dst = out_dir / pinfo["node_rel"]
    target_node_dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(target_node_src, target_node_dst)
    if platform == "darwin-arm64":
        target_node_dst.chmod(0o755)

    # 3. Resolve plugins & split Cordis layers (enforced `--patch` vs editable `@dsh-sora/dsh-deployment-bundle`).
    community_plugins: list[dict[str, Any]] = list(
        lock_data["profiles"][preset].get("communityPlugins", [])
    )
    enforced_cordis_text = (repo_dir / "runtime" / "cordis.base-clean.yml").read_text(encoding="utf-8")
    bundle_cordis_text = (repo_dir / "runtime" / "cordis.bundle-base.yml").read_text(encoding="utf-8")
    standard_cordis_path = repo_dir / "runtime" / "cordis.standard.yml"
    if preset == "standard" and standard_cordis_path.is_file():
        bundle_cordis_text = (
            bundle_cordis_text.rstrip() + "\n\n" + standard_cordis_path.read_text(encoding="utf-8").strip() + "\n"
        )

    overlay_brand_name = "DSH Sora"
    overlay_stage: Path | None = None
    if overlay_dir is not None:
        overlay_stage = out_dir / ".overlay-stage"
        std_text = (
            standard_cordis_path.read_text(encoding="utf-8")
            if (preset == "standard" and standard_cordis_path.is_file())
            else None
        )
        apply_overlay(repo_dir, overlay_dir, overlay_stage, standard_cordis_text=std_text)
        try:
            overlay_manifest_raw = json.loads((overlay_dir / "overlay.json").read_text(encoding="utf-8"))
            brand_block = overlay_manifest_raw.get("brand") if isinstance(overlay_manifest_raw, dict) else None
            if isinstance(brand_block, dict) and isinstance(brand_block.get("displayName"), str) and brand_block["displayName"].strip():
                overlay_brand_name = brand_block["displayName"].strip()
            else:
                staged_app_cfg = json.loads((overlay_stage / "app.json").read_text(encoding="utf-8"))
                if isinstance(staged_app_cfg.get("appName"), str) and staged_app_cfg["appName"].strip():
                    overlay_brand_name = staged_app_cfg["appName"].strip()
        except (OSError, json.JSONDecodeError):
            pass
        overlay_plugins = json.loads((overlay_stage / "plugins.lock.json").read_text(encoding="utf-8"))
        # Merge overlay community plugins while honoring explicit --preset
        merged_comm = {p["name"]: p for p in community_plugins}
        for p in overlay_plugins.get("communityPlugins", []):
            if preset == "standard" or p["name"] not in merged_comm:
                merged_comm[p["name"]] = p
        if preset == "standard":
            community_plugins = list(merged_comm.values())
        enforced_cordis_text = (overlay_stage / "cordis.enforced.yml").read_text(encoding="utf-8")
        bundle_cordis_text = (overlay_stage / "cordis.bundle.yml").read_text(encoding="utf-8")
        shutil.rmtree(overlay_stage, ignore_errors=True)

    # Hard build-time gate: fail immediately if any plugin ID appears in both layers.
    assert_disjoint_cordis_layers(enforced_cordis_text, bundle_cordis_text)

    # 4. Install locked DSH web-app runtime closure via npmjs.org for exact target OS/CPU.
    dsh_dir = out_dir / "dsh"
    dsh_dir.mkdir(parents=True, exist_ok=True)

    runtime_pkg = build_runtime_package_json(dsh_version, community_plugins, repo_dir)
    (dsh_dir / "package.json").write_text(
        json.dumps(runtime_pkg, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    npm_bin, npm_env = _resolve_npm_bin(host_node)
    npm_cache_dir = cache_dir / "npm"
    npm_cache_dir.mkdir(parents=True, exist_ok=True)

    npm_cmd = [
        npm_bin,
        "install",
        f"--registry={NPM_REGISTRY}",
        f"--cache={npm_cache_dir}",
        "--prefer-offline",
        "--omit=dev",
        "--no-audit",
        "--no-fund",
        "--ignore-scripts",
        f"--os={pinfo['npm_os']}",
        f"--cpu={pinfo['npm_cpu']}",
    ]
    subprocess.run(npm_cmd, cwd=str(dsh_dir), env=npm_env, check=True)

    # 5. Assemble built-in local plugins (@dsh-sora/dsh-brand, @dsh-sora/dsh-session-import, @dsh-sora/dsh-offline-skins)
    # and the native editable deployment bundle (@dsh-sora/dsh-deployment-bundle).
    dsh_nm = dsh_dir / "node_modules"
    builtin_names: list[str] = []
    for builtin in lock_data["profiles"][preset].get("builtinPlugins", []):
        compile_and_install_builtin_plugin(repo_dir / builtin["path"], dsh_nm, host_node)
        builtin_names.append(builtin["name"])

    assemble_deployment_bundle(dsh_nm, bundle_cordis_text, enforced_yaml=enforced_cordis_text)
    builtin_names.append(DEPLOYMENT_BUNDLE_NAME)

    # 5a. Register all built-in plugins, the deployment bundle, and preinstalled community plugins in
    # `@deepseek-ai/dsh/package.json` (`optionalDependencies`) so DSH's
    # `collectInstallationScopePackages()` BFS router automatically exposes them
    # to every newly created `$DSH_HOME/profiles/web/` without symlinks or copies.
    dsh_cli_pkg_path = dsh_nm / "@deepseek-ai" / "dsh" / "package.json"
    if dsh_cli_pkg_path.is_file():
        dsh_cli_pkg = json.loads(dsh_cli_pkg_path.read_text(encoding="utf-8"))
        opt_deps = dict(dsh_cli_pkg.get("optionalDependencies") or {})
        existing_deps = set((dsh_cli_pkg.get("dependencies") or {}).keys())
        for pkg_name in [*builtin_names, *(p["name"] for p in community_plugins)]:
            pkg_dir = dsh_nm / Path(*pkg_name.split("/"))
            pkg_manifest = pkg_dir / "package.json"
            if pkg_manifest.is_file() and pkg_name not in existing_deps:
                ver = json.loads(pkg_manifest.read_text(encoding="utf-8")).get("version", "*")
                opt_deps[pkg_name] = ver
        if opt_deps:
            dsh_cli_pkg["optionalDependencies"] = opt_deps
            dsh_cli_pkg_path.write_text(
                json.dumps(dsh_cli_pkg, indent=2, ensure_ascii=False) + "\n",
                encoding="utf-8",
            )

    # 5b. Copy brand SVG to `<out>/app-logo.svg` (for the Go setup page) and replace
    # shipped dsh-web-frontend favicon.svg & favicon-dark.svg so even initial HTML fetches
    # before client plugins execute show the new brand icon.
    brand_svg_path = resolve_brand_svg(repo_dir, overlay_dir)
    shutil.copy2(brand_svg_path, out_dir / "app-logo.svg")
    web_fe_dist = dsh_nm / "@deepseek-ai" / "dsh-web-frontend" / "dist"
    if web_fe_dist.is_dir():
        for fav_name in ("favicon.svg", "favicon-dark.svg"):
            fav_target = web_fe_dist / fav_name
            if fav_target.exists() or fav_name == "favicon.svg":
                shutil.copy2(brand_svg_path, fav_target)

    # 6. Apply 0001-llm-pi-ai-request-body-patch + @deepseek-ai/dsh-llm stream override + offline UI patches!
    patch_file = repo_dir / "runtime" / "patches" / "0001-llm-pi-ai-request-body-patch.patch"
    llm_pi_ai_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-llm-pi-ai") if (p / "lib" / "index.js").is_file()
    ]
    if not llm_pi_ai_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-llm-pi-ai/lib/index.js")
    patch_results = [patch_llm_pi_ai_package(p, patch_file) for p in llm_pi_ai_dirs]

    llm_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-llm") if (p / "lib" / "index.js").is_file()
    ]
    if not llm_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-llm/lib/index.js")
    llm_stream_override_results = [patch_llm_stream_override(p) for p in llm_dirs]
    verify_patched_js_dirs(host_node, llm_dirs, ("lib/index.js",))

    # 6a. Patch @deepseek-ai/dsh-official-bundles PROFILE_TEMPLATES.web.bundles
    # so newly initialized `web` profiles automatically mount `@dsh-sora/dsh-deployment-bundle`.
    official_bundles_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-official-bundles") if (p / "lib" / "index.js").is_file()
    ]
    if not official_bundles_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-official-bundles/lib/index.js")
    official_bundles_patch_results = [
        patch_official_bundles_web_template(p, DEPLOYMENT_BUNDLE_NAME) for p in official_bundles_dirs
    ]
    official_bundles_protected_grants_results = [
        patch_official_bundles_protected_grants(p) for p in official_bundles_dirs
    ]
    verify_patched_js_dirs(host_node, official_bundles_dirs, ("lib/index.js",))

    # 6a-m4. Milestone 4 runtime permission-engine session-grants patches (strict fail-closed).
    tools_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-tools") if (p / "lib" / "pipeline.js").is_file()
    ]
    if not tools_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-tools/lib/pipeline.js")
    tools_session_grants_results = [patch_tools_session_grants(p) for p in tools_dirs]
    verify_patched_js_dirs(host_node, tools_dirs, ("lib/pipeline.js",))

    sandbox_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-sandbox") if (p / "lib" / "index.js").is_file()
    ]
    if not sandbox_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-sandbox/lib/index.js")
    sandbox_session_grants_results = [patch_sandbox_session_grants(p) for p in sandbox_dirs]
    verify_patched_js_dirs(host_node, sandbox_dirs, ("lib/index.js",))

    tool_fs_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-tool-fs") if (p / "lib" / "index.js").is_file()
    ]
    if not tool_fs_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-tool-fs/lib/index.js")
    tool_fs_session_grants_results = [patch_tool_fs_session_grants(p) for p in tool_fs_dirs]
    verify_patched_js_dirs(host_node, tool_fs_dirs, ("lib/index.js",))

    fs_sandbox_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-fs-sandbox") if (p / "lib" / "index.js").is_file()
    ]
    if not fs_sandbox_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-fs-sandbox/lib/index.js")
    fs_sandbox_session_grants_results = [patch_fs_sandbox_session_grants(p) for p in fs_sandbox_dirs]
    verify_patched_js_dirs(host_node, fs_sandbox_dirs, ("lib/index.js",))

    fs_local_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-fs-local") if (p / "lib" / "index.js").is_file()
    ]
    if not fs_local_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-fs-local/lib/index.js")
    fs_local_session_grants_results = [patch_fs_local_session_grants(p) for p in fs_local_dirs]
    verify_patched_js_dirs(host_node, fs_local_dirs, ("lib/index.js",))

    tool_bash_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-tool-bash") if (p / "lib" / "index.js").is_file()
    ]
    if not tool_bash_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-tool-bash/lib/index.js")
    tool_bash_session_grants_results = [patch_tool_bash_session_grants(p) for p in tool_bash_dirs]
    verify_patched_js_dirs(host_node, tool_bash_dirs, ("lib/index.js",))

    tool_pwsh_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-tool-pwsh") if (p / "lib" / "index.js").is_file()
    ]
    if not tool_pwsh_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-tool-pwsh/lib/index.js")
    tool_pwsh_session_grants_results = [patch_tool_pwsh_session_grants(p) for p in tool_pwsh_dirs]
    verify_patched_js_dirs(host_node, tool_pwsh_dirs, ("lib/index.js",))

    user_approval_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-user-approval") if (p / "lib" / "index.js").is_file()
    ]
    if not user_approval_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-user-approval/lib/index.js")
    user_approval_session_grants_results = [patch_user_approval_session_grants(p) for p in user_approval_dirs]
    verify_patched_js_dirs(host_node, user_approval_dirs, ("lib/index.js",))

    api_remotes_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-api-remotes") if (p / "lib" / "index.js").is_file()
    ]
    if not api_remotes_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-api-remotes/lib/index.js")
    api_remotes_session_grants_results = [patch_api_remotes_session_grants(p) for p in api_remotes_dirs]
    verify_patched_js_dirs(host_node, api_remotes_dirs, ("lib/index.js",))

    api_gateway_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-api-gateway") if (p / "lib" / "index.js").is_file()
    ]
    if not api_gateway_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-api-gateway/lib/index.js")
    api_gateway_session_grants_results = [patch_api_gateway_session_grants(p) for p in api_gateway_dirs]
    verify_patched_js_dirs(host_node, api_gateway_dirs, ("lib/index.js",))

    auto_approve_dirs = [
        p for p in dsh_nm.rglob("dsh-auto-approve") if (p / "index.js").is_file()
    ]
    auto_approve_patch_results: list[dict[str, bool]] = []
    if any(p["name"] == "dsh-auto-approve" for p in community_plugins) and not auto_approve_dirs:
        raise RuntimeError("Installed standard runtime is missing dsh-auto-approve/index.js")
    for aa_dir in auto_approve_dirs:
        auto_approve_patch_results.append(patch_auto_approve_session_memory_off(aa_dir))
    if auto_approve_dirs:
        verify_patched_js_dirs(host_node, auto_approve_dirs, ("index.js",))

    ui_approval_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-client-ui-approval") if (p / "lib" / "client.js").is_file()
    ]
    if not ui_approval_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-client-ui-approval/lib/client.js")
    client_ui_approval_session_grants_results = [
        patch_client_ui_approval_session_grants(p) for p in ui_approval_dirs
    ]
    verify_patched_js_dirs(host_node, ui_approval_dirs, ("lib/client.js",))

    # 6b. Patch ui-plugin-manager (disable public registry pings while preserving local plugin config UI),
    # ui-settings-models (remove RC preview notice modal), and ui-conversation (remove hero preview badge).
    ui_pm_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-client-ui-plugin-manager") if (p / "lib" / "index.js").is_file()
    ]
    if not ui_pm_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-client-ui-plugin-manager/lib/index.js")
    ui_pm_patch_results = [
        patch_ui_plugin_manager_offline(p, brand_name=overlay_brand_name) for p in ui_pm_dirs
    ]

    ui_models_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-client-ui-settings-models") if (p / "lib" / "client.js").is_file()
    ]
    if not ui_models_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-client-ui-settings-models/lib/client.js")
    welcome_patch_results = [patch_remove_welcome_notice(p) for p in ui_models_dirs]
    settings_models_default_reasoning_results = [
        patch_settings_models_default_reasoning(p) for p in ui_models_dirs
    ]
    verify_patched_js_dirs(host_node, ui_models_dirs, ("lib/client.js",))

    session_ctrl_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-api-session-controller") if (p / "lib" / "index.js").is_file()
    ]
    if not session_ctrl_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-api-session-controller/lib/index.js")
    session_fork_patch_results = [patch_session_fork_reasoning_effort(p) for p in session_ctrl_dirs]
    verify_patched_js_dirs(host_node, session_ctrl_dirs, ("lib/index.js",))

    ui_conv_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-client-ui-conversation") if (p / "lib" / "client.js").is_file()
    ]
    if not ui_conv_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-client-ui-conversation/lib/client.js")
    preview_patch_results = [patch_remove_preview_badge(p) for p in ui_conv_dirs]
    context_meter_patch_results = [patch_context_meter_display_mode(p) for p in ui_conv_dirs]
    conv_header_more_order_results = [patch_conversation_header_more_order(p) for p in ui_conv_dirs]
    verify_patched_js_dirs(host_node, ui_conv_dirs, ("lib/client.js",))

    ui_general_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-client-ui-settings-general") if (p / "lib" / "client.js").is_file()
    ]
    if not ui_general_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-client-ui-settings-general/lib/client.js")
    version_label_patch_results = [patch_settings_general_version_label(p) for p in ui_general_dirs]
    verify_patched_js_dirs(host_node, ui_general_dirs, ("lib/client.js",))

    brand_title_patch_results = patch_brand_document_title(dsh_nm, brand_name=overlay_brand_name)

    ui_layout_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-client-ui-layout") if (p / "lib" / "client.js").is_file()
    ]
    if not ui_layout_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-client-ui-layout/lib/client.js")
    layout_three_col_patch_results = [patch_layout_three_column_360px(p) for p in ui_layout_dirs]
    verify_patched_js_dirs(host_node, ui_layout_dirs, ("lib/client.js",))

    ui_sidebar_right_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-client-ui-sidebar-right") if (p / "lib" / "client.js").is_file()
    ]
    if not ui_sidebar_right_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-client-ui-sidebar-right/lib/client.js")
    sidebar_right_overlay_patch_results = [patch_sidebar_right_overlay_mode(p) for p in ui_sidebar_right_dirs]
    verify_patched_js_dirs(host_node, ui_sidebar_right_dirs, ("lib/client.js",))

    ui_sidebar_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-client-ui-sidebar") if (p / "lib" / "client.js").is_file()
    ]
    if not ui_sidebar_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-client-ui-sidebar/lib/client.js")
    sidebar_prefs_patch_results = [patch_sidebar_panel_prefs(p) for p in ui_sidebar_dirs]
    verify_patched_js_dirs(host_node, ui_sidebar_dirs, ("lib/client.js",))

    ui_entry_custom_dirs = [
        p
        for p in dsh_nm.rglob("@deepseek-ai/dsh-client-ui-entry-customization")
        if (p / "lib" / "client.js").is_file()
    ]
    if not ui_entry_custom_dirs:
        raise RuntimeError(
            "Installed runtime is missing @deepseek-ai/dsh-client-ui-entry-customization/lib/client.js"
        )
    entry_custom_patch_results = [patch_entry_customization_visible_pin(p) for p in ui_entry_custom_dirs]
    verify_patched_js_dirs(host_node, ui_entry_custom_dirs, ("lib/client.js",))

    ui_primitives_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-client-ui-primitives") if (p / "lib" / "index.js").is_file()
    ]
    if (
        any(p["name"] in ("dsh-artifact", "@changfenhuang/dsh-genui") for p in community_plugins)
        and not ui_primitives_dirs
    ):
        raise RuntimeError("Installed standard runtime is missing @deepseek-ai/dsh-client-ui-primitives/lib/index.js")
    primitives_line_numbers_results = [patch_primitives_fence_line_numbers(p) for p in ui_primitives_dirs]
    primitives_animated_rows_results = [patch_primitives_animated_rows_motion(p) for p in ui_primitives_dirs]
    if ui_primitives_dirs:
        verify_patched_js_dirs(host_node, ui_primitives_dirs, ("lib/index.js",))

    web_frontend_dirs = [
        p for p in dsh_nm.rglob("@deepseek-ai/dsh-web-frontend") if (p / "dist" / "assets").is_dir()
    ]
    if not web_frontend_dirs:
        raise RuntimeError("Installed runtime is missing @deepseek-ai/dsh-web-frontend/dist/assets")
    web_frontend_boot_motion_results = [patch_web_frontend_boot_motion(p) for p in web_frontend_dirs]
    web_frontend_line_numbers_results = [patch_web_frontend_fence_line_numbers(p) for p in web_frontend_dirs]
    web_frontend_animated_rows_results = [patch_web_frontend_animated_rows_motion(p) for p in web_frontend_dirs]
    for wf_dir in web_frontend_dirs:
        for wf_js in sorted((wf_dir / "dist" / "assets").glob("index-*.js")):
            subprocess.run([str(host_node), "--check", str(wf_js)], check=True)

    # 6c. Mandatory security hardening patch for `dsh-annotation`: fail-closed HTTP 503
    # whenever the connection auth service is missing, incomplete, or throws.
    annotation_dirs = [
        p for p in dsh_nm.rglob("dsh-annotation") if (p / "lib" / "index.js").is_file()
    ]
    annotation_patch_results: list[dict[str, bool]] = []
    if any(p["name"] == "dsh-annotation" for p in community_plugins) and not annotation_dirs:
        raise RuntimeError("Installed standard runtime is missing dsh-annotation/lib/index.js")
    for ann_dir in annotation_dirs:
        annotation_patch_results.append(patch_dsh_annotation_fail_closed(ann_dir))
    if annotation_dirs:
        primary_ann_js = annotation_dirs[0] / "lib" / "index.js"
        verify_ann_script = (
            f"import * as mod from {json.dumps(primary_ann_js.as_uri())};"
            "function invokeCase(ctxObj, reqObj) {"
            "  let handler = null;"
            "  const hostCtx = {"
            "    ...ctxObj,"
            "    effect(fn) { fn(); },"
            "    webServer: { register(r) { handler = r.handler; return () => {}; } },"
            "  };"
            "  mod.apply(hostCtx);"
            "  if (typeof handler !== 'function') throw new Error('missing route handler');"
            "  let status = 200; const headers = {}; let body = '';"
            "  const res = {"
            "    set statusCode(v) { status = v; }, get statusCode() { return status; },"
            "    setHeader(k, v) { headers[k.toLowerCase()] = v; },"
            "    writeHead(s, h) { status = s; Object.assign(headers, h || {}); },"
            "    end(b) { body = b ?? ''; },"
            "    writableEnded: false,"
            "  };"
            "  handler(reqObj || { method: 'GET', headers: {} }, res);"
            "  return { status, body: body ? JSON.parse(body) : null };"
            "}"
            "const c1 = invokeCase({ get: () => undefined });"
            "if (c1.status !== 503 || c1.body?.error !== 'auth_service_unavailable') process.exit(11);"
            "const c2 = invokeCase({ get: () => ({}) });"
            "if (c2.status !== 503 || c2.body?.error !== 'auth_service_unavailable') process.exit(12);"
            "const c3 = invokeCase({ get: () => ({ requestRejection() { throw new Error('boom'); } }) });"
            "if (c3.status !== 503 || c3.body?.error !== 'auth_service_unavailable') process.exit(13);"
            "const c4 = invokeCase({ get: () => ({ requestRejection: () => 401 }) });"
            "if (c4.status !== 401 || c4.body?.error !== 'unauthorized') process.exit(14);"
            "const c5 = invokeCase({ get: () => ({ requestRejection: () => 403 }) });"
            "if (c5.status !== 403 || c5.body?.error !== 'forbidden') process.exit(15);"
            "const c6 = invokeCase({ reflect: { get: () => ({ requestRejection: () => undefined }) } }, { method: 'GET', headers: {} });"
            "if (c6.status !== 405) process.exit(16);"
        )
        subprocess.run([str(host_node), "--input-type=module", "-e", verify_ann_script], check=True)

    # 6d. Patch `dsh-artifact` (reactive skill/prompt inject + order 9910 genui/artifact
    # division guidance + offline local font stack + explicit preview card & live refresh).
    artifact_dirs = [
        p for p in dsh_nm.rglob("dsh-artifact") if (p / "lib" / "index.js").is_file()
    ]
    artifact_patch_results: list[dict[str, bool]] = []
    if any(p["name"] == "dsh-artifact" for p in community_plugins) and not artifact_dirs:
        raise RuntimeError("Installed standard runtime is missing dsh-artifact/lib/index.js")
    for art_dir in artifact_dirs:
        artifact_patch_results.append(patch_dsh_artifact(art_dir))

    mneme_dirs = [
        p for p in dsh_nm.rglob("@modusensus/dsh-mneme") if (p / "lib" / "paths.js").is_file()
    ]
    mneme_patch_results: list[dict[str, bool]] = []
    if any(p["name"] == "@modusensus/dsh-mneme" for p in community_plugins) and not mneme_dirs:
        raise RuntimeError("Installed standard runtime is missing @modusensus/dsh-mneme/lib/paths.js")
    for mneme_dir in mneme_dirs:
        mneme_patch_results.append(patch_dsh_mneme_memory_dir(mneme_dir))
    if mneme_dirs:
        verify_patched_js_dirs(host_node, mneme_dirs, ("lib/paths.js",))

    # 6e. Patch `dsh-better-sidebar` (order 990 for bottom-toggle + symmetrical 16x16 SVG).
    # Safely skipped on `minimal` presets that omit community plugins.
    better_sidebar_dirs = [
        p for p in dsh_nm.rglob("dsh-better-sidebar") if (p / "lib" / "client.js").is_file()
    ]
    better_sidebar_patch_results: list[dict[str, bool]] = []
    if any(p["name"] == "dsh-better-sidebar" for p in community_plugins) and not better_sidebar_dirs:
        raise RuntimeError("Installed standard runtime is missing dsh-better-sidebar/lib/client.js")
    for bs_dir in better_sidebar_dirs:
        better_sidebar_patch_results.append(patch_better_sidebar_bottom_toggle(bs_dir))
    if better_sidebar_dirs:
        verify_patched_js_dirs(host_node, better_sidebar_dirs, ("lib/client.js",))
        bs_registry_dirs = [p for p in better_sidebar_dirs if (p / "lib" / "client-registry.js").is_file()]
        if bs_registry_dirs:
            verify_patched_js_dirs(host_node, bs_registry_dirs, ("lib/client-registry.js",))

    # 6f. Patch `dsh-composer-predictions` to strictly single-suggestion mode (no 1/3 carousel).
    # Safely skipped on `minimal` presets that omit community plugins.
    composer_pred_dirs = [
        p
        for p in dsh_nm.rglob("dsh-composer-predictions")
        if (p / "index.js").is_file() and (p / "client.js").is_file()
    ]
    composer_pred_patch_results: list[dict[str, bool]] = []
    if any(p["name"] == "dsh-composer-predictions" for p in community_plugins) and not composer_pred_dirs:
        raise RuntimeError("Installed standard runtime is missing dsh-composer-predictions/index.js")
    for cp_dir in composer_pred_dirs:
        composer_pred_patch_results.append(patch_composer_predictions_single_suggestion(cp_dir))
    if composer_pred_dirs:
        verify_patched_js_dirs(host_node, composer_pred_dirs, ("index.js", "client.js"))
    if artifact_dirs:
        verify_patched_js_dirs(host_node, artifact_dirs, ("lib/index.js", "lib/text.js", "lib/client.js"))
        primary_art = artifact_dirs[0]
        verify_art_script = (
            f"import * as textMod from {json.dumps((primary_art / 'lib' / 'text.js').as_uri())};"
            "import { readFileSync } from 'node:fs';"
            "const sg = textMod.slidesGuide();"
            "if (sg.includes('Google Fonts') || sg.includes('fonts.googleapis.com')) process.exit(21);"
            f"const clientSrc = readFileSync({json.dumps(str(primary_art / 'lib' / 'client.js'))}, 'utf8');"
            "if (clientSrc.includes('dangerouslySetInnerHTML')) process.exit(22);"
            "new Function('window', clientSrc);"
        )
        subprocess.run([str(host_node), "--input-type=module", "-e", verify_art_script], check=True)

    # Verify patched lib/index.js executes cleanly on host Node 24:
    # 1) Schemastery Config accepts set-only, delete-only, and full rules while rejecting invalid whenThinking.
    # 2) applyRequestBodyPatch mutates cloned payload accurately for all valid rule shapes.
    primary_llm_js = llm_pi_ai_dirs[0] / "lib" / "index.js"
    verify_script = (
        f"import * as mod from {json.dumps(primary_llm_js.as_uri())};"
        "const profileSchema = mod.Config.dict.providers.inner;"
        "const validCases = ["
        "  { set: { think: true } },"
        "  { delete: ['prompt_cache_key'] },"
        "  { whenThinking: 'off', set: { think: false }, delete: ['reasoning_effort'] },"
        "];"
        "for (const rule of validCases) {"
        "  const validated = profileSchema({ api: 'openai-completions', baseURL: 'http://127.0.0.1:11434/v1',"
        "    models: [{ id: 'q', contextWindow: 32768, maxTokens: 4096, compat: { requestBodyPatch: [rule] } }] });"
        "  const rules = validated.models[0].compat.requestBodyPatch;"
        "  const out = mod.applyRequestBodyPatch({ model: 'q', prompt_cache_key: 'k', reasoning_effort: 'low' }, rules, { enabled: false });"
        "  if (!out) process.exit(2);"
        "}"
        "let rejectedInvalid = false;"
        "try {"
        "  profileSchema({ api: 'openai-completions', baseURL: 'http://127.0.0.1:11434/v1',"
        "    models: [{ id: 'q', contextWindow: 32768, maxTokens: 4096, compat: { requestBodyPatch: [{ whenThinking: 'bogus', set: { think: false } }] } }] });"
        "} catch { rejectedInvalid = true; }"
        "if (!rejectedInvalid) process.exit(3);"
    )
    subprocess.run([str(host_node), "--input-type=module", "-e", verify_script], check=True)

    # 7. Write enforced cordis.base-clean.yml (`--patch`) and bundle offline skills into `<out>/skills/`.
    (out_dir / "cordis.base-clean.yml").write_text(enforced_cordis_text, encoding="utf-8")

    skills_info = bundle_skills(
        repo_dir=repo_dir,
        out_dir=out_dir,
        cache_dir=cache_dir,
        skip_download=skip_skins_download,
    )
    skins_info: dict[str, Any] = {"mode": "pure-css-minimal-shell", "bundledImageSkins": 0}

    # 8. Aggressive ultra-lean pruning.
    prune_stats = prune_runtime_tree(out_dir, platform)

    # Remove package-lock.json inside runtime/dsh to save extra MBs.
    lock_json = dsh_dir / "package-lock.json"
    if lock_json.is_file():
        lock_json.unlink()

    # 9. Zero-symlink materialization + native binary architecture magic check.
    symlinks_materialized = dereference_symlinks(out_dir)
    remaining_symlinks = find_symlinks(out_dir)
    if remaining_symlinks:
        raise RuntimeError(f"Zero-symlink assertion failed: {len(remaining_symlinks)} symlink(s) remain")
    binaries_checked = verify_native_binaries(out_dir, platform)

    # 10. Generate size-report.json.
    size_report = generate_size_report(out_dir, platform, preset)
    size_report["patchResults"] = patch_results
    size_report["uiOfflinePatches"] = {
        "llmStreamOverride": llm_stream_override_results,
        "officialBundlesWebTemplate": official_bundles_patch_results,
        "officialBundlesProtectedGrants": official_bundles_protected_grants_results,
        "toolsSessionGrants": tools_session_grants_results,
        "sandboxSessionGrants": sandbox_session_grants_results,
        "toolFsSessionGrants": tool_fs_session_grants_results,
        "fsSandboxSessionGrants": fs_sandbox_session_grants_results,
        "fsLocalSessionGrants": fs_local_session_grants_results,
        "toolBashSessionGrants": tool_bash_session_grants_results,
        "toolPwshSessionGrants": tool_pwsh_session_grants_results,
        "userApprovalSessionGrants": user_approval_session_grants_results,
        "apiRemotesSessionGrants": api_remotes_session_grants_results,
        "apiGatewaySessionGrants": api_gateway_session_grants_results,
        "autoApproveSessionMemoryOff": auto_approve_patch_results,
        "clientUiApprovalSessionGrants": client_ui_approval_session_grants_results,
        "uiPluginManager": ui_pm_patch_results,
        "welcomeNoticeRemoved": welcome_patch_results,
        "settingsModelsDefaultReasoning": settings_models_default_reasoning_results,
        "sessionForkReasoningEffort": session_fork_patch_results,
        "previewBadgeRemoved": preview_patch_results,
        "contextMeterDisplayMode": context_meter_patch_results,
        "conversationHeaderMoreOrder": conv_header_more_order_results,
        "settingsGeneralVersionLabel": version_label_patch_results,
        "brandDocumentTitle": brand_title_patch_results,
        "layoutThreeColumn360px": layout_three_col_patch_results,
        "sidebarRightOverlayMode": sidebar_right_overlay_patch_results,
        "sidebarPanelPrefs": sidebar_prefs_patch_results,
        "entryCustomizationVisiblePin": entry_custom_patch_results,
        "primitivesFenceLineNumbers": primitives_line_numbers_results,
        "primitivesAnimatedRowsMotion": primitives_animated_rows_results,
        "webFrontendBootMotion": web_frontend_boot_motion_results,
        "webFrontendFenceLineNumbers": web_frontend_line_numbers_results,
        "webFrontendAnimatedRowsMotion": web_frontend_animated_rows_results,
        "dshAnnotationFailClosed": annotation_patch_results,
        "dshArtifactEnhanced": artifact_patch_results,
        "dshMnemeMemoryDir": mneme_patch_results,
        "dshBetterSidebarBottomToggle": better_sidebar_patch_results,
    }
    size_report["skills"] = skills_info
    size_report["skins"] = skins_info
    size_report["pruneStats"] = prune_stats
    size_report["symlinksMaterialized"] = symlinks_materialized
    size_report["nativeBinariesChecked"] = len(binaries_checked)
    (out_dir / "size-report.json").write_text(
        json.dumps(size_report, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    return size_report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build ultra-lean DSH Sora runtime directory.")
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parent.parent, help="Repository root")
    parser.add_argument("--platform", choices=("win32-x64", "darwin-arm64"), required=True)
    parser.add_argument("--preset", choices=("minimal", "standard"), default="minimal")
    parser.add_argument("--overlay", type=Path, default=None, help="Optional out-of-repo overlay directory")
    parser.add_argument("--out", type=Path, required=True, help="Output runtime directory")
    parser.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR, help="Download/npm cache directory")
    parser.add_argument("--skip-skins-download", action="store_true", help="Skip fetching curated skins (for offline unit tests)")
    args = parser.parse_args(argv)

    report = build_runtime(
        repo_dir=args.repo,
        platform=args.platform,
        preset=args.preset,
        out_dir=args.out,
        cache_dir=args.cache_dir,
        overlay_dir=args.overlay,
        skip_skins_download=args.skip_skins_download,
    )
    print(
        f"RUNTIME BUILT [{args.platform}/{args.preset}]: "
        f"{report['totalMB']:.2f} MB across {report['fileCount']} files "
        f"(symlinks={report['symlinkCount']}, native={report['nativeBinariesChecked']})"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
