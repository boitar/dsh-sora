#!/usr/bin/env python3
"""
Shared build, verification, and cross-platform packaging helpers for DSH Sora.

Provides:
  - Automatic host Node >= 24.9.0 detection (nvm / fnm / homebrew / cache / PATH)
  - Target Node 24.24.0 download + official SHASUMS256.txt verification & caching
  - Native binary architecture magic inspection (PE32+ x86_64, Mach-O arm64 / Universal)
  - Recursive symlink dereferencing & 0-symlink assertion
  - UTF-8 Bit 11 (0x800) deterministic ZIP creation
  - Clean temporary Go build workspace with optional overlay app.json embedding
  - Surgical runtime patching of @deepseek-ai/dsh-llm-pi-ai (lib/index.js + src/)
"""

from __future__ import annotations

import hashlib
import html
import json
import os
import re
import shutil
import stat
import struct
import subprocess
import tarfile
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

NPM_REGISTRY = "https://registry.npmjs.org/"
MIN_NODE_VERSION = (24, 9, 0)
DEFAULT_CACHE_DIR = Path.home() / ".cache" / "dsh-sora"

# Mach-O & PE constants
PE_MACHINE_AMD64 = 0x8664
MACHO_CPU_TYPE_ARM64 = 0x0100000C
MACHO_MAGIC_64_LE = 0xCFFAEDFE
MACHO_MAGIC_64_BE = 0xFEEDFACF
MACHO_FAT_MAGIC_BE = 0xCAFEBABE
MACHO_FAT_CIGAM_LE = 0xBEBAFECA
MACHO_FAT64_MAGIC_BE = 0xCAFEBABF
MACHO_FAT64_CIGAM_LE = 0xBFBAFECA

PLATFORM_MAP = {
    "win32-x64": {
        "lock_key": "windows-amd64",
        "npm_os": "win32",
        "npm_cpu": "x64",
        "goos": "windows",
        "goarch": "amd64",
        "node_rel": Path("node") / "node.exe",
        "archive_node_rel": "node.exe",
    },
    "darwin-arm64": {
        "lock_key": "darwin-arm64",
        "npm_os": "darwin",
        "npm_cpu": "arm64",
        "goos": "darwin",
        "goarch": "arm64",
        "node_rel": Path("node") / "node",
        "archive_node_rel": "bin/node",
    },
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_semver(raw: str) -> tuple[int, int, int] | None:
    m = re.search(r"(\d+)\.(\d+)\.(\d+)", raw.strip())
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def _probe_node_version(node_bin: Path) -> tuple[int, int, int] | None:
    if not node_bin.is_file() or not os.access(node_bin, os.X_OK):
        return None
    try:
        res = subprocess.run(
            [str(node_bin), "-v"],
            check=True,
            capture_output=True,
            text=True,
            timeout=10,
        )
        return parse_semver(res.stdout)
    except Exception:
        return None


def find_host_node24(cache_dir: Path | None = None) -> Path | None:
    """Locate an executable host Node >= 24.9.0 across env, cache, nvm, fnm, homebrew, and PATH."""
    candidates: list[Path] = []
    if env_node := os.environ.get("DSH_SORA_NODE24", "").strip():
        candidates.append(Path(env_node))

    search_caches = [DEFAULT_CACHE_DIR]
    if cache_dir is not None:
        search_caches.insert(0, cache_dir)

    for cdir in search_caches:
        node_root = cdir / "node"
        if node_root.is_dir():
            for child in sorted(node_root.iterdir(), reverse=True):
                if child.is_dir() and child.name.startswith("node-v24"):
                    candidates.append(child / "bin" / "node")
                    candidates.append(child / "node.exe")

    home = Path.home()
    for nvm_root in (home / ".nvm" / "versions" / "node", home / ".fnm" / "node-versions"):
        if nvm_root.is_dir():
            for child in sorted(nvm_root.iterdir(), reverse=True):
                if child.name.startswith("v24"):
                    candidates.append(child / "bin" / "node")
                    candidates.append(child / "installation" / "bin" / "node")

    for brew_path in (
        Path("/opt/homebrew/opt/node@24/bin/node"),
        Path("/usr/local/opt/node@24/bin/node"),
        Path("/opt/homebrew/bin/node"),
    ):
        candidates.append(brew_path)

    if which_node := shutil.which("node"):
        candidates.append(Path(which_node))

    seen: set[Path] = set()
    for cand in candidates:
        try:
            resolved = cand.resolve()
        except OSError:
            continue
        if resolved in seen:
            continue
        seen.add(resolved)
        ver = _probe_node_version(resolved)
        if ver is not None and ver >= MIN_NODE_VERSION:
            return resolved
    return None


def _download_file(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + f".tmp-{os.getpid()}")
    req = urllib.request.Request(url, headers={"User-Agent": "dsh-sora-builder/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=120) as resp, tmp.open("wb") as out:
            shutil.copyfileobj(resp, out, length=1024 * 1024)
        tmp.replace(dest)
    except Exception:
        if tmp.exists():
            tmp.unlink(missing_ok=True)
        raise


def _parse_shasums(text: str) -> dict[str, str]:
    table: dict[str, str] = {}
    for line in text.splitlines():
        parts = line.strip().split()
        if len(parts) >= 2 and re.fullmatch(r"[0-9a-fA-F]{64}", parts[0]):
            table[parts[1].lstrip("*")] = parts[0].lower()
    return table


def ensure_target_node_binary(
    platform: str,
    lock_data: dict[str, Any],
    cache_dir: Path,
) -> Path:
    """
    Download (if not cached), SHA-256 verify against official SHASUMS256.txt,
    and extract the single Node binary for `platform` (`win32-x64` or `darwin-arm64`).
    """
    if platform not in PLATFORM_MAP:
        raise ValueError(f"Unsupported platform {platform!r}; expected one of {sorted(PLATFORM_MAP)}")

    pinfo = PLATFORM_MAP[platform]
    node_lock = lock_data["upstream"]["node"]
    version = node_lock["version"]
    target_meta = node_lock["targets"][pinfo["lock_key"]]
    archive_name = target_meta["archive"]
    archive_url = target_meta["url"]

    node_cache = cache_dir / "node"
    node_cache.mkdir(parents=True, exist_ok=True)

    extracted_dir = node_cache / archive_name.replace(".tar.gz", "").replace(".zip", "")
    binary_path = extracted_dir / pinfo["archive_node_rel"]
    if binary_path.is_file():
        return binary_path

    shasums_path = node_cache / f"SHASUMS256-v{version}.txt"
    if not shasums_path.is_file():
        _download_file(f"https://nodejs.org/dist/v{version}/SHASUMS256.txt", shasums_path)
    shasums = _parse_shasums(shasums_path.read_text(encoding="utf-8"))
    expected_sha = shasums.get(archive_name)
    if not expected_sha:
        raise RuntimeError(f"Official SHASUMS256.txt for v{version} does not list {archive_name}")

    archive_path = node_cache / archive_name
    if not archive_path.is_file() or sha256_file(archive_path) != expected_sha:
        _download_file(archive_url, archive_path)
        actual_sha = sha256_file(archive_path)
        if actual_sha != expected_sha:
            archive_path.unlink(missing_ok=True)
            raise RuntimeError(
                f"SHA-256 mismatch for {archive_name}: expected {expected_sha}, got {actual_sha}"
            )

    if extracted_dir.exists():
        shutil.rmtree(extracted_dir)

    if archive_name.endswith(".tar.gz"):
        with tarfile.open(archive_path, "r:gz") as tf:
            tf.extractall(node_cache, filter="data")
    elif archive_name.endswith(".zip"):
        with zipfile.ZipFile(archive_path, "r") as zf:
            zf.extractall(node_cache)
    else:
        raise ValueError(f"Unsupported Node archive format: {archive_name}")

    if not binary_path.is_file():
        raise FileNotFoundError(f"Expected Node binary not found after extraction: {binary_path}")
    return binary_path


def inspect_binary_arch(path: Path) -> str:
    """
    Inspect native executable/shared-library magic bytes and return one of:
      - 'win32-x64'
      - 'win32-other'
      - 'darwin-arm64'
      - 'darwin-other'
      - 'linux-elf'
      - 'unknown'
    """
    try:
        with path.open("rb") as f:
            header = f.read(4096)
    except OSError:
        return "unknown"

    if len(header) < 4:
        return "unknown"

    # 1. Windows PE (MZ ... PE\0\0 + Machine)
    if header[:2] == b"MZ" and len(header) >= 64:
        pe_offset = struct.unpack_from("<I", header, 0x3C)[0]
        if pe_offset + 6 <= len(header):
            sig = header[pe_offset : pe_offset + 4]
            if sig == b"PE\x00\x00":
                machine = struct.unpack_from("<H", header, pe_offset + 4)[0]
                return "win32-x64" if machine == PE_MACHINE_AMD64 else "win32-other"
        else:
            # Handle rare PE headers past 4 KiB
            try:
                with path.open("rb") as f:
                    f.seek(pe_offset)
                    pe_hdr = f.read(6)
                if len(pe_hdr) == 6 and pe_hdr[:4] == b"PE\x00\x00":
                    machine = struct.unpack_from("<H", pe_hdr, 4)[0]
                    return "win32-x64" if machine == PE_MACHINE_AMD64 else "win32-other"
            except OSError:
                return "unknown"

    # 2. ELF
    if header[:4] == b"\x7fELF":
        return "linux-elf"

    # 3. Mach-O 64-bit thin or Universal/Fat
    magic_be = struct.unpack_from(">I", header, 0)[0]
    if magic_be == MACHO_MAGIC_64_LE and len(header) >= 8:
        cputype = struct.unpack_from("<I", header, 4)[0]
        return "darwin-arm64" if cputype == MACHO_CPU_TYPE_ARM64 else "darwin-other"
    if magic_be == MACHO_MAGIC_64_BE and len(header) >= 8:
        cputype = struct.unpack_from(">I", header, 4)[0]
        return "darwin-arm64" if cputype == MACHO_CPU_TYPE_ARM64 else "darwin-other"

    if magic_be in (MACHO_FAT_MAGIC_BE, MACHO_FAT64_MAGIC_BE) and len(header) >= 8:
        nfat = struct.unpack_from(">I", header, 4)[0]
        stride = 20 if magic_be == MACHO_FAT_MAGIC_BE else 32
        for i in range(min(nfat, 16)):
            off = 8 + i * stride
            if off + 4 > len(header):
                break
            cputype = struct.unpack_from(">I", header, off)[0]
            if cputype == MACHO_CPU_TYPE_ARM64:
                return "darwin-arm64"
        return "darwin-other"

    if magic_be in (MACHO_FAT_CIGAM_LE, MACHO_FAT64_CIGAM_LE) and len(header) >= 8:
        nfat = struct.unpack_from("<I", header, 4)[0]
        stride = 20 if magic_be == MACHO_FAT_CIGAM_LE else 32
        for i in range(min(nfat, 16)):
            off = 8 + i * stride
            if off + 4 > len(header):
                break
            cputype = struct.unpack_from("<I", header, off)[0]
            if cputype == MACHO_CPU_TYPE_ARM64:
                return "darwin-arm64"
        return "darwin-other"

    return "unknown"


def find_symlinks(root_dir: Path) -> list[Path]:
    found: list[Path] = []
    for current, dirs, files in os.walk(root_dir, followlinks=False):
        cur = Path(current)
        for d in dirs:
            p = cur / d
            if p.is_symlink():
                found.append(p)
        for f in files:
            p = cur / f
            if p.is_symlink():
                found.append(p)
    return sorted(found)


SAFE_IN_REPO_OUTPUT_ROOTS = {".build", "dist", "build", "out"}


def assert_safe_cleanable_dir(
    target_dir: Path,
    repo_dir: Path | None = None,
    *,
    label: str = "output directory",
) -> Path:
    """
    Validate that `target_dir` is safe to delete/recreate via `shutil.rmtree`.
    Refuses filesystem root, user home directory, any directory containing `.git`,
    the repository root itself, any ancestor of the repository, or any tracked
    subdirectory inside the repository outside `.build`/`dist`/`build`/`out`.
    """
    resolved = target_dir.resolve()

    if resolved == resolved.parent:
        raise ValueError(f"Refusing to clean filesystem root as {label}: {resolved}")

    try:
        home = Path.home().resolve()
        if resolved == home:
            raise ValueError(f"Refusing to clean user home directory as {label}: {resolved}")
    except RuntimeError:
        pass

    if (resolved / ".git").exists():
        raise ValueError(f"Refusing to clean Git repository directory as {label}: {resolved}")

    if repo_dir is not None:
        repo_resolved = repo_dir.resolve()
        if resolved == repo_resolved:
            raise ValueError(f"Refusing to clean repository root as {label}: {resolved}")
        if resolved in repo_resolved.parents:
            raise ValueError(
                f"Refusing to clean ancestor of repository as {label}: {resolved} (repo: {repo_resolved})"
            )
        try:
            rel = resolved.relative_to(repo_resolved)
            if not rel.parts or rel.parts[0] not in SAFE_IN_REPO_OUTPUT_ROOTS:
                raise ValueError(
                    f"Refusing to clean tracked path inside repository as {label}: {rel.as_posix()} "
                    f"(must live under one of {sorted(SAFE_IN_REPO_OUTPUT_ROOTS)})"
                )
        except ValueError as exc:
            # `relative_to` raises ValueError when `resolved` is outside `repo_resolved` (safe).
            if "Refusing to clean" in str(exc):
                raise

    return resolved


def dereference_symlinks(root_dir: Path, max_passes: int = 8) -> int:
    """
    Materialize all symlinks under `root_dir` into regular files/directories,
    asserting that every symlink target resolves strictly inside `root_dir`
    (refusing out-of-root escapes, broken links, and directory cycles) and that
    0 symlinks remain.
    """
    real_root = root_dir.resolve()
    replaced = 0
    for _ in range(max_passes):
        symlinks = find_symlinks(root_dir)
        if not symlinks:
            return replaced
        # Process deepest symlinks first so nested links are validated before copying parent dirs.
        symlinks.sort(key=lambda p: (-len(p.parts), str(p)))
        for link in symlinks:
            if not link.is_symlink():
                continue
            try:
                target = link.resolve(strict=True)
            except OSError as exc:
                raise RuntimeError(f"Broken symlink in staged tree: {link} ({exc})") from exc

            # Security guard: symlink target MUST resolve strictly inside real_root.
            try:
                target.relative_to(real_root)
            except ValueError as exc:
                raise RuntimeError(
                    f"Refusing symlink escaping staged root: {link} -> {target} (root: {real_root})"
                ) from exc

            # Guard against directory cycle (symlink pointing to itself or an ancestor).
            if target.is_dir():
                try:
                    link.parent.resolve().relative_to(target)
                    raise RuntimeError(f"Cyclic directory symlink in staged tree: {link} -> {target}")
                except ValueError:
                    pass
                link.unlink()
                # Preserve inner symlinks on copy so they are also vetted on the next pass.
                shutil.copytree(target, link, symlinks=True)
                replaced += 1
            else:
                tmp = link.with_name(f".mat-{os.getpid()}-{link.name}")
                shutil.copy2(target, tmp)
                link.unlink()
                tmp.replace(link)
                replaced += 1

    remaining = find_symlinks(root_dir)
    if remaining:
        raise RuntimeError(f"Failed to materialize {len(remaining)} symlink(s): {remaining[:5]}")
    return replaced


class _UTF8ZipInfo(zipfile.ZipInfo):
    """ZipInfo subclass that unconditionally sets UTF-8 General Purpose Bit 11 (0x800)."""

    def _encodeFilenameFlags(self) -> tuple[bytes, int]:
        return self.filename.encode("utf-8"), self.flag_bits | 0x800


def create_utf8_zip(source_dir: Path, zip_path: Path, root_prefix: str | None = None) -> Path:
    """
    Pack `source_dir` into a ZIP archive with UTF-8 Bit 11 (0x800) set on every
    entry and zero symlinks allowed.
    """
    symlinks = find_symlinks(source_dir)
    if symlinks:
        raise RuntimeError(f"Refusing to zip directory containing symlinks: {symlinks[:3]}")

    zip_path.parent.mkdir(parents=True, exist_ok=True)
    if zip_path.exists():
        zip_path.unlink()

    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for current, dirs, files in os.walk(source_dir, followlinks=False):
            dirs.sort()
            files.sort()
            cur = Path(current)
            for fname in files:
                fpath = cur / fname
                rel = fpath.relative_to(source_dir).as_posix()
                arcname = f"{root_prefix}/{rel}" if root_prefix else rel
                st = fpath.stat()
                zi = _UTF8ZipInfo(arcname)
                zi.compress_type = zipfile.ZIP_DEFLATED
                zi.flag_bits |= 0x800
                zi.external_attr = (stat.S_IFREG | (st.st_mode & 0o777)) << 16
                with fpath.open("rb") as src:
                    zf.writestr(zi, src.read(), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    return zip_path


def create_7z_archive(source_dir: Path, out_7z: Path) -> Path | None:
    """Pack `source_dir` using `7zz a -t7z -mx=9` (returns None if 7zz/7z is unavailable)."""
    seven_zip = shutil.which("7zz") or shutil.which("7z")
    if not seven_zip:
        return None
    out_7z.parent.mkdir(parents=True, exist_ok=True)
    if out_7z.exists():
        out_7z.unlink()
    subprocess.run(
        [seven_zip, "a", "-t7z", "-mx=9", "-m0=lzma2", str(out_7z.resolve()), source_dir.name],
        cwd=str(source_dir.parent.resolve()),
        check=True,
        capture_output=True,
        text=True,
    )
    return out_7z


def build_go_binary(
    repo_dir: Path,
    *,
    goos: str,
    goarch: str,
    output_bin: Path,
    ldflags: str,
    overlay_app_json: Path | None = None,
    windows_syso_path: Path | None = None,
    staging_dir: Path | None = None,
) -> Path:
    """
    Build `cmd/dsh-sora` with CGO_ENABLED=0. When `overlay_app_json` or
    `windows_syso_path` is provided, stages an isolated temporary Go source copy
    so tracked repository files are NEVER mutated.
    """
    output_bin.parent.mkdir(parents=True, exist_ok=True)
    build_cwd = repo_dir.resolve()
    temp_src: Path | None = None

    try:
        if overlay_app_json is not None or windows_syso_path is not None:
            base_stage = staging_dir or output_bin.parent
            temp_src = base_stage / f".go-build-src-{os.getpid()}"
            if temp_src.exists():
                shutil.rmtree(temp_src)
            temp_src.mkdir(parents=True, exist_ok=True)
            for item in ("go.mod", "go.sum", "cmd", "internal", "runtime"):
                src_item = repo_dir / item
                dst_item = temp_src / item
                if src_item.is_dir():
                    shutil.copytree(src_item, dst_item)
                elif src_item.is_file():
                    shutil.copy2(src_item, dst_item)
            if overlay_app_json is not None:
                shutil.copy2(overlay_app_json, temp_src / "internal" / "config" / "defaults" / "app.json")
            if windows_syso_path is not None and goos == "windows":
                shutil.copy2(windows_syso_path, temp_src / "cmd" / "dsh-sora" / "rsrc_windows_amd64.syso")
            build_cwd = temp_src

        env = os.environ.copy()
        env["CGO_ENABLED"] = "0"
        env["GOOS"] = goos
        env["GOARCH"] = goarch

        subprocess.run(
            [
                "go",
                "build",
                "-trimpath",
                f"-ldflags={ldflags}",
                "-o",
                str(output_bin.resolve()),
                "./cmd/dsh-sora",
            ],
            cwd=str(build_cwd),
            env=env,
            check=True,
        )
        return output_bin
    finally:
        if temp_src is not None and temp_src.exists():
            shutil.rmtree(temp_src, ignore_errors=True)


# ── Runtime patching for @deepseek-ai/dsh-llm-pi-ai (lib/index.js + src/) ────

_LLM_PI_AI_HELPERS_JS = r"""
const REQUEST_BODY_PATCH_WHEN_THINKING = ["always", "on", "off"];
const FORBIDDEN_PATCH_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
function parseRequestBodyPatchPath(path) {
	if (typeof path !== "string" || path.length === 0) throw new Error("requestBodyPatch path must be a non-empty string");
	const segments = path.split(".");
	for (const segment of segments) {
		if (segment.length === 0) throw new Error(`requestBodyPatch path "${path}" contains an empty segment`);
		if (FORBIDDEN_PATCH_PATH_SEGMENTS.has(segment)) throw new Error(`requestBodyPatch path "${path}" uses forbidden prototype segment "${segment}"`);
	}
	return segments;
}
function isPlainPatchRecord(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}
function resolveRequestBodyPatchValue(value, state) {
	if (typeof value === "object" && value !== null && "$var" in value) {
		if (value.omitWhenOff === true && !state.enabled) return { apply: false };
		switch (value.$var) {
			case "thinking.enabled": return { apply: true, resolved: state.enabled };
			case "thinking.effort": return state.effort === void 0 ? { apply: false } : { apply: true, resolved: state.effort };
			case "thinking.budget": return state.budget === void 0 ? { apply: false } : { apply: true, resolved: state.budget };
		}
	}
	return { apply: true, resolved: value };
}
function setSafeRequestBodyPatchPath(root, path, value) {
	const segments = parseRequestBodyPatchPath(path);
	let current = root;
	for (let i = 0; i < segments.length - 1; i += 1) {
		const seg = segments[i];
		const existing = Object.prototype.hasOwnProperty.call(current, seg) ? current[seg] : void 0;
		if (isPlainPatchRecord(existing)) {
			current = existing;
		} else {
			const next = {};
			Object.defineProperty(current, seg, { value: next, writable: true, enumerable: true, configurable: true });
			current = next;
		}
	}
	Object.defineProperty(current, segments[segments.length - 1], { value, writable: true, enumerable: true, configurable: true });
}
function deleteSafeRequestBodyPatchPath(root, path) {
	const segments = parseRequestBodyPatchPath(path);
	let current = root;
	for (let i = 0; i < segments.length - 1; i += 1) {
		const seg = segments[i];
		if (!Object.prototype.hasOwnProperty.call(current, seg)) return;
		const next = current[seg];
		if (!isPlainPatchRecord(next)) return;
		current = next;
	}
	const leaf = segments[segments.length - 1];
	if (Object.prototype.hasOwnProperty.call(current, leaf)) delete current[leaf];
}
function applyRequestBodyPatch(payload, rules, state) {
	if (!Array.isArray(rules) || rules.length === 0 || !isPlainPatchRecord(payload)) return void 0;
	const cloned = structuredClone(payload);
	for (const rule of rules) {
		const condition = rule.whenThinking ?? "always";
		if (condition === "on" && !state.enabled) continue;
		if (condition === "off" && state.enabled) continue;
		if (rule.set !== void 0) {
			for (const [path, rawValue] of Object.entries(rule.set)) {
				const { apply, resolved } = resolveRequestBodyPatchValue(rawValue, state);
				if (apply) setSafeRequestBodyPatchPath(cloned, path, resolved);
				else parseRequestBodyPatchPath(path);
			}
		}
		if (rule.delete !== void 0) {
			for (const path of rule.delete) deleteSafeRequestBodyPatchPath(cloned, path);
		}
	}
	return cloned;
}
function configuredRequestBodyPatch(compat) {
	const rules = compat?.requestBodyPatch;
	return rules === void 0 || rules.length === 0 ? void 0 : rules;
}
function validateRequestBodyPatchRules(provider, site, rules) {
	if (!Array.isArray(rules)) invalid(provider, `${site} sets compat "requestBodyPatch", which must be an array of patch rules`);
	for (let i = 0; i < rules.length; i += 1) {
		const rule = rules[i];
		if (!isPlainPatchRecord(rule)) invalid(provider, `${site} compat.requestBodyPatch[${i}] must be an object`);
		if (rule.whenThinking !== void 0 && !REQUEST_BODY_PATCH_WHEN_THINKING.includes(rule.whenThinking)) {
			invalid(provider, `${site} compat.requestBodyPatch[${i}].whenThinking must be one of ${REQUEST_BODY_PATCH_WHEN_THINKING.join(", ")}`);
		}
		if (rule.set !== void 0) {
			if (!isPlainPatchRecord(rule.set)) invalid(provider, `${site} compat.requestBodyPatch[${i}].set must be an object`);
			for (const path of Object.keys(rule.set)) {
				try { parseRequestBodyPatchPath(path); } catch (err) { invalid(provider, `${site} compat.requestBodyPatch[${i}].set: ${err.message}`); }
			}
		}
		if (rule.delete !== void 0) {
			if (!Array.isArray(rule.delete)) invalid(provider, `${site} compat.requestBodyPatch[${i}].delete must be an array of strings`);
			for (const path of rule.delete) {
				try { parseRequestBodyPatchPath(path); } catch (err) { invalid(provider, `${site} compat.requestBodyPatch[${i}].delete: ${err.message}`); }
			}
		}
	}
}
const DEFAULT_SESSION_ID_HEADERS = ["x-session-id", "x-deepseek-harness-session-id"];
const COMPACTION_HEADER_NAME = "x-deepseek-harness-compact";
const SESSION_ID_HEADER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const SESSION_ID_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
function validateSessionIdHeaderName(name) {
	if (typeof name !== "string" || !SESSION_ID_HEADER_NAME_RE.test(name)) {
		throw new Error(`sessionIdHeaders entry ${JSON.stringify(name)} must match /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/`);
	}
	return name;
}
function sanitizeSessionIdHeaderValue(sessionId) {
	if (typeof sessionId !== "string") return void 0;
	if (SESSION_ID_CONTROL_CHAR_RE.test(sessionId)) return void 0;
	const trimmed = sessionId.trim();
	return trimmed.length === 0 ? void 0 : trimmed;
}
function injectSessionIdHeaders(opts) {
	const headerNames = opts.sessionIdHeaders === void 0 ? DEFAULT_SESSION_ID_HEADERS : opts.sessionIdHeaders;
	if (!Array.isArray(headerNames)) throw new Error("sessionIdHeaders must be an array of HTTP header names");
	const validatedNames = headerNames.map(validateSessionIdHeaderName);
	const out = {};
	const presentLower = /* @__PURE__ */ new Set();
	if (opts.existingHeaders !== void 0) {
		for (const [k, v] of Object.entries(opts.existingHeaders)) {
			out[k] = v;
			presentLower.add(k.toLowerCase());
		}
	}
	if (opts.modelHeaders !== void 0) {
		for (const k of Object.keys(opts.modelHeaders)) presentLower.add(k.toLowerCase());
	}
	if (validatedNames.length === 0) return out;
	const safeSessionId = sanitizeSessionIdHeaderValue(opts.sessionId);
	if (safeSessionId !== void 0) {
		for (const name of validatedNames) {
			const lower = name.toLowerCase();
			if (presentLower.has(lower)) continue;
			out[name] = safeSessionId;
			presentLower.add(lower);
		}
	}
	if (opts.purpose === "compaction" && !presentLower.has(COMPACTION_HEADER_NAME)) {
		out[COMPACTION_HEADER_NAME] = "1";
		presentLower.add(COMPACTION_HEADER_NAME);
	}
	return out;
}
function configuredSessionIdHeaders(compat) {
	if (compat === void 0 || !Object.prototype.hasOwnProperty.call(compat, "sessionIdHeaders")) return void 0;
	const headers = compat.sessionIdHeaders;
	return headers === void 0 ? void 0 : [...headers];
}
function validateSessionIdHeaders(provider, site, headers) {
	if (!Array.isArray(headers)) invalid(provider, `${site} sets compat "sessionIdHeaders", which must be an array of HTTP header names`);
	for (let i = 0; i < headers.length; i += 1) {
		try { validateSessionIdHeaderName(headers[i]); } catch (err) { invalid(provider, `${site} compat.sessionIdHeaders[${i}]: ${err.message}`); }
	}
}
"""


def patch_llm_pi_ai_js(js_path: Path) -> bool:
    """
    Patch `@deepseek-ai/dsh-llm-pi-ai/lib/index.js` in-place so the actual
    executed JS runtime supports `compat.requestBodyPatch` (via pi-ai's `onPayload`
    hook) AND `compat.sessionIdHeaders` / `buildPiOptions` session-affinity HTTP
    header injection. Idempotent: returns False if already patched, True when newly patched.
    """
    text = js_path.read_text(encoding="utf-8")
    idempotency_markers = (
        "applyRequestBodyPatch",
        "requestBodyPatches",
        "DEFAULT_SESSION_ID_HEADERS",
        "injectSessionIdHeaders",
        "buildPiOptions",
        "sessionIdHeaders: catalog?.sessionIdHeaders",
        "modelDefaultReasonings: catalog?.modelDefaultReasonings",
        "defaultReasoning: z.union(THINKING_LEVELS)",
    )
    if all(marker in text for marker in idempotency_markers):
        return False

    replacements: list[tuple[str, str]] = [
        (
            "function configuredCompatEntries(compat) {\n\treturn Object.entries(compat ?? {}).flatMap(([field, value]) => {",
            _LLM_PI_AI_HELPERS_JS.strip()
            + "\nfunction configuredCompatEntries(compat) {\n\treturn Object.entries(compat ?? {}).flatMap(([field, value]) => {\n\t\tif (field === \"requestBodyPatch\" || field === \"sessionIdHeaders\") return [];",
        ),
        (
            "function assertOfferedCompatFields(provider, site, compat) {\n\tfor (const [field, value] of Object.entries(compat ?? {})) {",
            "function assertOfferedCompatFields(provider, site, compat) {\n\tfor (const [field, value] of Object.entries(compat ?? {})) {\n"
            "\t\tif (field === \"requestBodyPatch\") {\n"
            "\t\t\tif (value == null) invalid(provider, `${site} sets compat \"requestBodyPatch\" with no value; give it an array of patch rules or remove the key`);\n"
            "\t\t\tvalidateRequestBodyPatchRules(provider, site, value);\n"
            "\t\t\tcontinue;\n"
            "\t\t}\n"
            "\t\tif (field === \"sessionIdHeaders\") {\n"
            "\t\t\tif (value == null) invalid(provider, `${site} sets compat \"sessionIdHeaders\" with no value; give it an array of HTTP header names (or [] to disable) or remove the key`);\n"
            "\t\t\tvalidateSessionIdHeaders(provider, site, value);\n"
            "\t\t\tcontinue;\n"
            "\t\t}",
        ),
        (
            "\tconst configuredMaxTokens = /* @__PURE__ */ new Map();",
            "\tconst configuredMaxTokens = /* @__PURE__ */ new Map();\n"
            "\tconst requestBodyPatches = /* @__PURE__ */ new Map();\n"
            "\tconst routeRequestBodyPatch = configuredRequestBodyPatch(request.compat);\n"
            "\tconst sessionIdHeaders = /* @__PURE__ */ new Map();\n"
            "\tconst routeSessionIdHeaders = configuredSessionIdHeaders(request.compat);\n"
            "\tconst modelDefaultReasonings = /* @__PURE__ */ new Map();\n"
            "\tconst supportedThinkingLevelsFor = (resolved) => {\n"
            "\t\tif (!resolved.reasoning) return [\"off\"];\n"
            "\t\treturn THINKING_LEVELS.filter((level) => {\n"
            "\t\t\tconst mapped = resolved.thinkingLevelMap?.[level];\n"
            "\t\t\tif (mapped === null) return false;\n"
            "\t\t\tif (level === \"xhigh\" || level === \"max\") return mapped !== void 0;\n"
            "\t\t\treturn true;\n"
            "\t\t});\n"
            "\t};",
        ),
        (
            "\t\tif (entry.maxTokens !== void 0) configuredMaxTokens.set(entry.id, entry.maxTokens);\n"
            "\t\treturn {\n"
            "\t\t\t...base,\n"
            "\t\t\tid: entry.id,\n"
            "\t\t\tname: entry.name ?? base?.name ?? entry.id,\n"
            "\t\t\tapi,\n"
            "\t\t\tprovider,\n"
            "\t\t\tbaseUrl,\n"
            "\t\t\tinput: declaredInput(entry.input) ?? base?.input ?? [...request.defaultInput],\n"
            "\t\t\tcost: base?.cost ?? NO_COST,\n"
            "\t\t\tcontextWindow,\n"
            "\t\t\tmaxTokens,\n"
            "\t\t\t...resolveModelReasoning(provider, entry, base),\n"
            "\t\t\t...resolveModelCompat(provider, entry, request.compat, base, api)\n"
            "\t\t};",
            "\t\tif (entry.maxTokens !== void 0) configuredMaxTokens.set(entry.id, entry.maxTokens);\n"
            "\t\tconst effectiveBodyPatch = configuredRequestBodyPatch(entry.compat) ?? routeRequestBodyPatch;\n"
            "\t\tif (effectiveBodyPatch !== void 0) requestBodyPatches.set(entry.id, effectiveBodyPatch);\n"
            "\t\tconst effectiveSessionIdHeaders = configuredSessionIdHeaders(entry.compat) ?? routeSessionIdHeaders;\n"
            "\t\tif (effectiveSessionIdHeaders !== void 0) sessionIdHeaders.set(entry.id, effectiveSessionIdHeaders);\n"
            "\t\tconst resolvedModel = {\n"
            "\t\t\t...base,\n"
            "\t\t\tid: entry.id,\n"
            "\t\t\tname: entry.name ?? base?.name ?? entry.id,\n"
            "\t\t\tapi,\n"
            "\t\t\tprovider,\n"
            "\t\t\tbaseUrl,\n"
            "\t\t\tinput: declaredInput(entry.input) ?? base?.input ?? [...request.defaultInput],\n"
            "\t\t\tcost: base?.cost ?? NO_COST,\n"
            "\t\t\tcontextWindow,\n"
            "\t\t\tmaxTokens,\n"
            "\t\t\t...resolveModelReasoning(provider, entry, base),\n"
            "\t\t\t...resolveModelCompat(provider, entry, request.compat, base, api)\n"
            "\t\t};\n"
            "\t\tconst rawDefaultReasoning = entry.defaultReasoning;\n"
            "\t\tif (rawDefaultReasoning !== void 0) {\n"
            "\t\t\tif (typeof rawDefaultReasoning !== \"string\" || !THINKING_LEVELS.includes(rawDefaultReasoning)) {\n"
            "\t\t\t\tconst msg = `model \"${entry.id}\" defaultReasoning ${JSON.stringify(rawDefaultReasoning)} must be one of ${THINKING_LEVELS.join(\", \")}`;\n"
            "\t\t\t\tif (validation === \"strict\") invalid(provider, msg);\n"
            "\t\t\t\tconsole.warn(`[llm-pi-ai] ignoring invalid defaultReasoning for provider \"${provider}\": ${msg}`);\n"
            "\t\t\t} else {\n"
            "\t\t\t\tconst supported = supportedThinkingLevelsFor(resolvedModel);\n"
            "\t\t\t\tif (!resolvedModel.reasoning || !supported.includes(rawDefaultReasoning)) {\n"
            "\t\t\t\t\tconst detail = resolvedModel.reasoning ? supported.join(\", \") : \"reasoning disabled\";\n"
            "\t\t\t\t\tconst msg = `model \"${entry.id}\" defaultReasoning \"${rawDefaultReasoning}\" is not supported (${detail})`;\n"
            "\t\t\t\t\tif (validation === \"strict\") invalid(provider, msg);\n"
            "\t\t\t\t\tconsole.warn(`[llm-pi-ai] ignoring unsupported defaultReasoning for provider \"${provider}\": ${msg}`);\n"
            "\t\t\t\t} else {\n"
            "\t\t\t\t\tmodelDefaultReasonings.set(entry.id, rawDefaultReasoning);\n"
            "\t\t\t\t}\n"
            "\t\t\t}\n"
            "\t\t}\n"
            "\t\treturn resolvedModel;",
        ),
        (
            "\treturn {\n\t\tmodels: serviceableModels,\n\t\tconfiguredMaxTokens,\n\t\tmodelErrors\n\t};",
            "\treturn {\n\t\tmodels: serviceableModels,\n\t\tconfiguredMaxTokens,\n\t\trequestBodyPatches,\n\t\tsessionIdHeaders,\n\t\tmodelDefaultReasonings,\n\t\tmodelErrors\n\t};",
        ),
        (
            "\tsupportsStrictTools: z.boolean()\n});",
            # Note: `z` in @deepseek-ai/dsh-llm-pi-ai is @deepseek-ai/schemastery, where
            # object properties are optional by default unless `.required()` is called.
            # `sessionIdHeaders` is wrapped in `z.union([z.array(z.string())])` so
            # omitted values stay `undefined` instead of schemastery materializing `[]`.
            "\tsupportsStrictTools: z.boolean(),\n"
            "\trequestBodyPatch: z.array(z.object({\n"
            "\t\twhenThinking: z.union(REQUEST_BODY_PATCH_WHEN_THINKING),\n"
            "\t\tset: z.dict(chatTemplateKwarg),\n"
            "\t\tdelete: z.array(z.string())\n"
            "\t})),\n"
            "\tsessionIdHeaders: z.union([z.array(z.string())])\n"
            "});",
        ),
        (
            "\treasoningEfforts: z.union([z.const(false), reasoningEfforts]),\n\tcompat: compatProfile",
            "\treasoningEfforts: z.union([z.const(false), reasoningEfforts]),\n\tdefaultReasoning: z.union(THINKING_LEVELS),\n\tcompat: compatProfile",
        ),
        (
            "\t\t\tconfiguredMaxTokens: catalog?.configuredMaxTokens ?? /* @__PURE__ */ new Map(),",
            "\t\t\tconfiguredMaxTokens: catalog?.configuredMaxTokens ?? /* @__PURE__ */ new Map(),\n"
            "\t\t\trequestBodyPatches: catalog?.requestBodyPatches ?? /* @__PURE__ */ new Map(),\n"
            "\t\t\tsessionIdHeaders: catalog?.sessionIdHeaders ?? /* @__PURE__ */ new Map(),\n"
            "\t\t\tmodelDefaultReasonings: catalog?.modelDefaultReasonings ?? /* @__PURE__ */ new Map(),",
        ),
        (
            "function requestHeaders(configured, options, baseURL, prepare) {\n"
            "\ttry {\n"
            "\t\tconst initial = new Headers();\n"
            "\t\tfor (const [name, value] of Object.entries(configured ?? {})) initial.set(name, value);\n"
            "\t\tconst request = Object.freeze({\n"
            "\t\t\tprovider: options.provider,\n"
            "\t\t\tmodel: options.model,\n"
            "\t\t\tbaseURL,\n"
            "\t\t\t...options.sessionId === void 0 ? {} : { sessionId: options.sessionId },\n"
            "\t\t\t...options.purpose === void 0 ? {} : { purpose: options.purpose }\n"
            "\t\t});\n"
            "\t\tconst headers = prepare === void 0 ? initial : prepare(request, initial);\n"
            "\t\tfor (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value);\n"
            "\t\treturn Object.fromEntries(headers);\n"
            "\t} catch (error) {\n"
            "\t\tthrow new LlmError(`pi-ai request header preparation failed for provider \"${options.provider}\": ${requestHeaderDiagnostic(error)}`, \"REQUEST_HEADERS\", { cause: error });\n"
            "\t}\n"
            "}",
            "function requestHeaders(configured, options, baseURL, prepare, modelHeaders, sessionIdHeaders) {\n"
            "\ttry {\n"
            "\t\tconst initial = new Headers();\n"
            "\t\tfor (const [name, value] of Object.entries(configured ?? {})) initial.set(name, value);\n"
            "\t\tconst request = Object.freeze({\n"
            "\t\t\tprovider: options.provider,\n"
            "\t\t\tmodel: options.model,\n"
            "\t\t\tbaseURL,\n"
            "\t\t\t...options.sessionId === void 0 ? {} : { sessionId: options.sessionId },\n"
            "\t\t\t...options.purpose === void 0 ? {} : { purpose: options.purpose }\n"
            "\t\t});\n"
            "\t\tconst headers = prepare === void 0 ? initial : prepare(request, initial);\n"
            "\t\tfor (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value);\n"
            "\t\treturn injectSessionIdHeaders({\n"
            "\t\t\tsessionId: options.sessionId === void 0 ? void 0 : String(options.sessionId),\n"
            "\t\t\tpurpose: options.purpose,\n"
            "\t\t\tsessionIdHeaders,\n"
            "\t\t\tmodelHeaders,\n"
            "\t\t\texistingHeaders: Object.fromEntries(headers)\n"
            "\t\t});\n"
            "\t} catch (error) {\n"
            "\t\tthrow new LlmError(`pi-ai request header preparation failed for provider \"${options.provider}\": ${requestHeaderDiagnostic(error)}`, \"REQUEST_HEADERS\", { cause: error });\n"
            "\t}\n"
            "}\n"
            "function buildPiOptions(request, profile, model, reasoning, apiKey, signal, prepareHeaders) {\n"
            "\tconst effectiveReasoning = reasoning ?? request.reasoningEffort ?? profile.modelDefaultReasonings?.get(model.id) ?? profile.reasoning;\n"
            "\tconst bodyPatchRules = profile.requestBodyPatches?.get(model.id);\n"
            "\tconst thinkingEnabled = effectiveReasoning !== void 0 && effectiveReasoning !== \"off\";\n"
            "\tconst mappedEffort = thinkingEnabled ? model.thinkingLevelMap?.[effectiveReasoning] : void 0;\n"
            "\tconst thinkingEffort = thinkingEnabled ? (typeof mappedEffort === \"string\" && mappedEffort.length > 0 ? mappedEffort : effectiveReasoning) : void 0;\n"
            "\tconst thinkingBudget = thinkingEnabled && profile.thinkingBudgets !== void 0 && Object.prototype.hasOwnProperty.call(profile.thinkingBudgets, effectiveReasoning) ? profile.thinkingBudgets[effectiveReasoning] : void 0;\n"
            "\tconst configuredSessionHeaders = profile.sessionIdHeaders?.get(model.id);\n"
            "\tconst headers = requestHeaders(profile.headers, request, model.baseUrl, prepareHeaders, model.headers, configuredSessionHeaders);\n"
            "\treturn {\n"
            "\t\t...profileOptions(profile, effectiveReasoning, apiKey),\n"
            "\t\t...request.temperature === void 0 ? {} : { temperature: request.temperature },\n"
            "\t\t...request.maxTokens === void 0 ? {} : { maxTokens: request.maxTokens },\n"
            "\t\t...request.sessionId === void 0 ? {} : { sessionId: String(request.sessionId) },\n"
            "\t\t...bodyPatchRules === void 0 || bodyPatchRules.length === 0 ? {} : {\n"
            "\t\t\tonPayload: (payload) => applyRequestBodyPatch(payload, bodyPatchRules, {\n"
            "\t\t\t\tenabled: thinkingEnabled,\n"
            "\t\t\t\t...thinkingEffort === void 0 ? {} : { effort: thinkingEffort },\n"
            "\t\t\t\t...thinkingBudget === void 0 ? {} : { budget: thinkingBudget }\n"
            "\t\t\t})\n"
            "\t\t},\n"
            "\t\t...signal === void 0 ? {} : { signal },\n"
            "\t\theaders\n"
            "\t};\n"
            "}",
        ),
        (
            "\t\tconst defaultLevel = describableReasoningLevel(resolvedModel, profile.reasoning);",
            "\t\tconst defaultLevel = describableReasoningLevel(resolvedModel, profile.modelDefaultReasonings?.get(model) ?? profile.reasoning);",
        ),
        (
            "\t\t\tconst reasoning = resolveReasoningLevel(model, options.reasoningEffort ?? profile.reasoning);",
            "\t\t\tconst reasoning = resolveReasoningLevel(model, options.reasoningEffort ?? profile.modelDefaultReasonings?.get(model.id) ?? profile.reasoning);",
        ),
        (
            "\t\t\t\tconst iterator = toStreamChunks(snapshot.models.streamSimple(model, context, {\n"
            "\t\t\t\t\t...profileOptions(profile, reasoning, apiKey),\n"
            "\t\t\t\t\t...options.temperature === void 0 ? {} : { temperature: options.temperature },\n"
            "\t\t\t\t\t...options.maxTokens === void 0 ? {} : { maxTokens: options.maxTokens },\n"
            "\t\t\t\t\t...options.sessionId === void 0 ? {} : { sessionId: String(options.sessionId) },\n"
            "\t\t\t\t\tsignal: watchdog.signal,\n"
            "\t\t\t\t\theaders: requestHeaders(profile.headers, options, model.baseUrl, this.config.prepareHeaders)\n"
            "\t\t\t\t}),",
            "\t\t\t\tconst iterator = toStreamChunks(snapshot.models.streamSimple(model, context, buildPiOptions(options, profile, model, reasoning, apiKey, watchdog.signal, this.config.prepareHeaders)),",
        ),
    ]

    for idx, (old, new) in enumerate(replacements, 1):
        if old not in text:
            raise RuntimeError(
                f"Failed to apply llm-pi-ai runtime JS patch hunk #{idx} to {js_path}: anchor not found"
            )
        text = text.replace(old, new, 1)

    export_line = (
        "export { applyRequestBodyPatch, parseRequestBodyPatchPath, DEFAULT_SESSION_ID_HEADERS, "
        "COMPACTION_HEADER_NAME, validateSessionIdHeaderName, sanitizeSessionIdHeaderValue, "
        "injectSessionIdHeaders, buildPiOptions, reasoningInfo, resolveProfiles };"
    )
    if export_line not in text:
        text = text.rstrip() + "\n" + export_line + "\n"

    js_path.write_text(text, encoding="utf-8")
    return True


def patch_llm_pi_ai_package(pkg_dir: Path, patch_file: Path) -> dict[str, bool]:
    """
    Apply `0001-llm-pi-ai-request-body-patch.patch` to `src/` (when present) AND
    patch the executed runtime bundle `lib/index.js`. Any failure while patching
    present `src/` files aborts the build rather than silently continuing.
    """
    lib_js = pkg_dir / "lib" / "index.js"
    if not lib_js.is_file():
        raise FileNotFoundError(f"Expected compiled llm-pi-ai bundle missing: {lib_js}")

    js_patched = patch_llm_pi_ai_js(lib_js)
    src_patched = False

    src_dir = pkg_dir / "src"
    if src_dir.is_dir():
        if not patch_file.is_file():
            raise FileNotFoundError(f"Required llm-pi-ai source patch missing: {patch_file}")

        expected_symbols: tuple[tuple[Path, tuple[str, ...]], ...] = (
            (
                src_dir / "catalog.ts",
                (
                    "applyRequestBodyPatch",
                    "DEFAULT_SESSION_ID_HEADERS",
                    "validateSessionIdHeaderName",
                    "injectSessionIdHeaders",
                    "modelDefaultReasonings",
                ),
            ),
            (src_dir / "config.ts", ("requestBodyPatch", "sessionIdHeaders", "defaultReasoning", "modelDefaultReasonings")),
            (src_dir / "adapter.ts", ("onPayload", "buildPiOptions", "injectSessionIdHeaders", "modelDefaultReasonings")),
        )
        missing_sources = [str(src_file) for src_file, _syms in expected_symbols if not src_file.is_file()]
        if missing_sources:
            raise RuntimeError(
                f"Expected llm-pi-ai source file(s) missing under {src_dir}: {', '.join(missing_sources)}"
            )

        already_patched = all(
            all(sym in src_file.read_text(encoding="utf-8") for sym in syms)
            for src_file, syms in expected_symbols
        )
        if not already_patched:
            patch_bin = shutil.which("patch")
            if not patch_bin:
                raise RuntimeError(
                    f"Cannot apply {patch_file} to {pkg_dir}: `patch` executable not found on PATH"
                )
            res = subprocess.run(
                [patch_bin, "-p4", "--batch", "--forward", "-d", str(pkg_dir), "-i", str(patch_file.resolve())],
                capture_output=True,
                text=True,
            )
            if res.returncode != 0:
                raise RuntimeError(
                    f"Failed to apply {patch_file.name} to {pkg_dir}/src (exit {res.returncode}):\n"
                    f"stdout: {res.stdout.strip()}\nstderr: {res.stderr.strip()}"
                )
            src_patched = True

        # Verify expected patched symbols exist in src/{catalog,config,adapter}.ts.
        for src_file, symbols in expected_symbols:
            content = src_file.read_text(encoding="utf-8")
            for symbol in symbols:
                if symbol not in content:
                    raise RuntimeError(
                        f"Source patch verification failed: expected symbol {symbol!r} in {src_file}"
                    )

    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


# ── Offline plugin-manager & RC preview notice surgical runtime patches ───────

def patch_ui_plugin_manager_offline(pkg_dir: Path, *, brand_name: str = "DSH Sora") -> dict[str, bool]:
    """
    Keep `@deepseek-ai/dsh-client-ui-plugin-manager`'s local plugin management and
    configuration UI intact while completely disabling public npm/npmmirror ping
    probes (`https://registry.npmjs.org/-/ping` and `https://registry.npmmirror.com/-/ping`)
    in BOTH `lib/index.js` and `src/index.ts`, and replacing residual upstream
    product naming in the Add Plugin safety guide with `brand_name`.
    """
    lib_js = pkg_dir / "lib" / "index.js"
    if not lib_js.is_file():
        raise FileNotFoundError(f"Expected compiled ui-plugin-manager bundle missing: {lib_js}")

    js_text = lib_js.read_text(encoding="utf-8")
    js_patched = False
    if "/* dsh-sora-offline-probe-disabled */" not in js_text:
        replacements = [
            (
                "registryProbeEnabled: z.boolean().default(true),",
                "registryProbeEnabled: z.boolean().default(false),",
            ),
            (
                "async probe() {",
                "async probe() { /* dsh-sora-offline-probe-disabled */ return null;",
            ),
        ]
        for idx, (old, new) in enumerate(replacements, 1):
            if old not in js_text:
                raise RuntimeError(
                    f"Failed to patch ui-plugin-manager lib/index.js hunk #{idx}: anchor not found"
                )
            js_text = js_text.replace(old, new, 1)
        lib_js.write_text(js_text, encoding="utf-8")
        js_patched = True

    src_ts = pkg_dir / "src" / "index.ts"
    src_patched = False
    if src_ts.is_file():
        ts_text = src_ts.read_text(encoding="utf-8")
        if "/* dsh-sora-offline-probe-disabled */" not in ts_text:
            replacements = [
                (
                    "registryProbeEnabled: z.boolean().default(true),",
                    "registryProbeEnabled: z.boolean().default(false),",
                ),
                (
                    "private async probe(): Promise<string | null> {",
                    "private async probe(): Promise<string | null> { /* dsh-sora-offline-probe-disabled */ return null;",
                ),
            ]
            for idx, (old, new) in enumerate(replacements, 1):
                if old not in ts_text:
                    raise RuntimeError(
                        f"Failed to patch ui-plugin-manager src/index.ts hunk #{idx}: anchor not found"
                    )
                ts_text = ts_text.replace(old, new, 1)
            src_ts.write_text(ts_text, encoding="utf-8")
            src_patched = True

    safe_brand = (brand_name or "DSH Sora").strip().replace("`", "").replace("${", "")
    client_js = pkg_dir / "lib" / "client.js"
    if client_js.is_file():
        c_text = client_js.read_text(encoding="utf-8")
        if "DeepSeek Harness" in c_text:
            client_js.write_text(c_text.replace("DeepSeek Harness", safe_brand), encoding="utf-8")
    locales_ts = pkg_dir / "src" / "client" / "locales.ts"
    if locales_ts.is_file():
        l_text = locales_ts.read_text(encoding="utf-8")
        if "DeepSeek Harness" in l_text:
            locales_ts.write_text(l_text.replace("DeepSeek Harness", safe_brand), encoding="utf-8")

    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


def patch_remove_welcome_notice(pkg_dir: Path) -> dict[str, bool]:
    """
    Remove the DSH 0.2 RC 'Preview Notice / 预览版说明' startup modal from
    `@deepseek-ai/dsh-client-ui-settings-models` (BOTH `lib/client.js` and `src/client/index.ts`).
    """
    client_js = pkg_dir / "lib" / "client.js"
    if not client_js.is_file():
        raise FileNotFoundError(f"Expected compiled ui-settings-models client bundle missing: {client_js}")

    js_text = client_js.read_text(encoding="utf-8")
    js_patched = False
    js_target = (
        "if(!(`dshDesktop`in globalThis))ctx.slots.inject(`settings.onboarding`,"
        "()=>ctx.slots.register({name:`settings.onboarding`,id:`welcome-notice`,"
        "order:-100,inject:welcomeInjected},WelcomeNotice));"
    )
    js_marker = "/* dsh-sora-welcome-notice-removed */"
    if js_marker not in js_text:
        if js_target not in js_text:
            raise RuntimeError(
                f"Failed to patch ui-settings-models lib/client.js: welcome-notice anchor not found"
            )
        js_text = js_text.replace(js_target, f"{js_marker} void welcomeInjected;", 1)
        client_js.write_text(js_text, encoding="utf-8")
        js_patched = True

    src_ts = pkg_dir / "src" / "client" / "index.ts"
    src_patched = False
    if src_ts.is_file():
        ts_text = src_ts.read_text(encoding="utf-8")
        ts_target = (
            "  if (!('dshDesktop' in globalThis)) ctx.slots.inject('settings.onboarding', () => ctx.slots.register({\n"
            "    name: 'settings.onboarding',\n"
            "    id: 'welcome-notice',\n"
            "    order: -100,\n"
            "    inject: welcomeInjected,\n"
            "  }, WelcomeNotice))"
        )
        if js_marker not in ts_text:
            if ts_target not in ts_text:
                raise RuntimeError(
                    f"Failed to patch ui-settings-models src/client/index.ts: welcome-notice anchor not found"
                )
            ts_text = ts_text.replace(ts_target, f"  {js_marker}\n  void welcomeInjected", 1)
            src_ts.write_text(ts_text, encoding="utf-8")
            src_patched = True

    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


def patch_remove_preview_badge(pkg_dir: Path) -> dict[str, bool]:
    """
    Remove the 'Preview / 预览版' badge next to the empty-conversation hero headline in
    `@deepseek-ai/dsh-client-ui-conversation` (BOTH `lib/client.js` and `src/client/skeleton/EmptyHero.tsx`).
    """
    client_js = pkg_dir / "lib" / "client.js"
    if not client_js.is_file():
        raise FileNotFoundError(f"Expected compiled ui-conversation client bundle missing: {client_js}")

    js_text = client_js.read_text(encoding="utf-8")
    js_patched = False
    js_target = ",(0,react_jsx_runtime.jsx)(`span`,{className:HeroShell_module_css_default.previewBadge,children:t(`hero.preview`)})"
    js_marker = "/* dsh-sora-preview-badge-removed */"
    if js_marker not in js_text:
        if js_target not in js_text:
            raise RuntimeError(
                f"Failed to patch ui-conversation lib/client.js: previewBadge anchor not found"
            )
        js_text = js_text.replace(js_target, f" {js_marker}", 1)
        client_js.write_text(js_text, encoding="utf-8")
        js_patched = True

    src_tsx = pkg_dir / "src" / "client" / "skeleton" / "EmptyHero.tsx"
    src_patched = False
    if src_tsx.is_file():
        tsx_text = src_tsx.read_text(encoding="utf-8")
        tsx_target = "            <span className={css.previewBadge}>{t('hero.preview')}</span>"
        if js_marker not in tsx_text:
            if tsx_target not in tsx_text:
                raise RuntimeError(
                    f"Failed to patch ui-conversation EmptyHero.tsx: previewBadge anchor not found"
                )
            tsx_text = tsx_text.replace(tsx_target, f"            {{{js_marker} null}}", 1)
            src_tsx.write_text(tsx_text, encoding="utf-8")
            src_patched = True

    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


_DSH_ANNOTATION_FAIL_OPEN_ANCHOR = (
    "function deniedByConnection(ctx, req, res) {\n"
    "  let rejection;\n"
    "  try {\n"
    "    const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : ctx?.connection;\n"
    "    rejection = connection && typeof connection.requestRejection === 'function'\n"
    "      ? connection.requestRejection(req)\n"
    "      : undefined;\n"
    "  } catch {\n"
    "    rejection = undefined;\n"
    "  }\n"
    "  if (!rejection) return false;\n"
    "  res.statusCode = rejection;\n"
    "  res.setHeader('content-type', 'application/json');\n"
    "  res.end(JSON.stringify({ ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' }));\n"
    "  return true;\n"
    "}"
)

_DSH_ANNOTATION_FAIL_CLOSED_REPLACEMENT = (
    "function deniedByConnection(ctx, req, res) {\n"
    "  /* dsh-sora-annotation-fail-closed */\n"
    "  let rejection;\n"
    "  try {\n"
    "    const connection = (ctx?.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('connection') : undefined)\n"
    "      ?? (typeof ctx?.get === 'function' ? ctx.get('connection') : ctx?.connection);\n"
    "    if (!connection || typeof connection.requestRejection !== 'function') {\n"
    "      res.statusCode = 503;\n"
    "      res.setHeader('content-type', 'application/json');\n"
    "      res.end(JSON.stringify({ ok: false, error: 'auth_service_unavailable' }));\n"
    "      return true;\n"
    "    }\n"
    "    rejection = connection.requestRejection(req);\n"
    "  } catch {\n"
    "    res.statusCode = 503;\n"
    "    res.setHeader('content-type', 'application/json');\n"
    "    res.end(JSON.stringify({ ok: false, error: 'auth_service_unavailable' }));\n"
    "    return true;\n"
    "  }\n"
    "  if (!rejection) return false;\n"
    "  res.statusCode = rejection;\n"
    "  res.setHeader('content-type', 'application/json');\n"
    "  res.end(JSON.stringify({ ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' }));\n"
    "  return true;\n"
    "}"
)


def patch_dsh_annotation_fail_closed(pkg_dir: Path) -> dict[str, bool]:
    """
    Harden `dsh-annotation/lib/index.js` so `deniedByConnection` NEVER fails open
    when the `connection` service is missing, `requestRejection` is unavailable,
    or invoking it throws an exception. Always returns HTTP 503 JSON
    `{ ok: false, error: 'auth_service_unavailable' }` instead.

    Idempotent; raises FileNotFoundError if `lib/index.js` is absent and
    RuntimeError if the expected upstream anchor cannot be found.
    """
    lib_js = pkg_dir / "lib" / "index.js"
    if not lib_js.is_file():
        raise FileNotFoundError(f"Expected dsh-annotation bundle missing: {lib_js}")

    js_text = lib_js.read_text(encoding="utf-8")
    marker = "/* dsh-sora-annotation-fail-closed */"
    if marker in js_text:
        return {"libJsPatched": False}

    normalized = js_text.replace("\r\n", "\n")
    if _DSH_ANNOTATION_FAIL_OPEN_ANCHOR not in normalized:
        raise RuntimeError(
            f"Failed to patch dsh-annotation lib/index.js ({lib_js}): "
            "deniedByConnection fail-open anchor not found"
        )

    patched = normalized.replace(_DSH_ANNOTATION_FAIL_OPEN_ANCHOR, _DSH_ANNOTATION_FAIL_CLOSED_REPLACEMENT, 1)
    lib_js.write_text(patched, encoding="utf-8")
    return {"libJsPatched": True}


# ── Two-layer Cordis architecture: enforced `--patch` vs editable bundle ─────

DEPLOYMENT_BUNDLE_NAME = "@dsh-sora/dsh-deployment-bundle"
DEPLOYMENT_BUNDLE_PATCH_FILE = "cordis.bundle.yml"

_TOP_LEVEL_ID_RE = re.compile(r"^-\s+id:\s+['\"]?([A-Za-z0-9_.-]+)['\"]?\s*(?:#.*)?$")
_TOP_LEVEL_INSERT_RE = re.compile(r"^-\s+insert:\s*(?:#.*)?$")
_INDENTED_ID_RE = re.compile(r"^(\s+)-\s+id:\s+['\"]?([A-Za-z0-9_.-]+)['\"]?\s*(?:#.*)?$")


def extract_cordis_plugin_ids(yaml_text: str) -> set[str]:
    """
    Extract all Cordis plugin row IDs targeted or inserted by a Cordis YAML patch:
      - Top-level `- id: <id>` mutation rows (column 0)
      - Direct child `- id: <id>` rows inside top-level `- insert:` blocks
        (strictly ignoring nested `- id:` entries such as `llm-pi-ai` `models:`).
    """
    ids: set[str] = set()
    in_insert = False
    insert_row_indent: int | None = None

    for raw in yaml_text.splitlines():
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue

        if not raw.startswith((" ", "\t")):
            m_top = _TOP_LEVEL_ID_RE.match(raw)
            if m_top:
                ids.add(m_top.group(1))
                in_insert = False
                insert_row_indent = None
                continue
            if _TOP_LEVEL_INSERT_RE.match(raw):
                in_insert = True
                insert_row_indent = None
                continue
            in_insert = False
            insert_row_indent = None
            continue

        if in_insert:
            m_ins = _INDENTED_ID_RE.match(raw)
            if m_ins:
                indent_len = len(m_ins.group(1).expandtabs(2))
                if insert_row_indent is None:
                    insert_row_indent = indent_len
                if indent_len == insert_row_indent:
                    ids.add(m_ins.group(2))

    return ids


def assert_disjoint_cordis_layers(enforced_yaml: str, bundle_yaml: str) -> None:
    """
    Hard build-time gate: fail immediately if any Cordis plugin `id` appears in
    BOTH the top-level enforced `--patch` layer (`cordis.base-clean.yml`) and
    the editable deployment bundle (`@dsh-sora/dsh-deployment-bundle`).
    """
    overlap = sorted(extract_cordis_plugin_ids(enforced_yaml) & extract_cordis_plugin_ids(bundle_yaml))
    if overlap:
        raise ValueError(
            "Cordis layer conflict: plugin ID(s) appear in both enforced --patch "
            f"(cordis.base-clean.yml) and editable deployment bundle ({DEPLOYMENT_BUNDLE_NAME}): "
            + ", ".join(overlap)
        )


def assemble_deployment_bundle(
    dsh_nm_dir: Path,
    bundle_yaml: str,
    *,
    enforced_yaml: str | None = None,
    version: str = "0.2.9",
) -> Path:
    """
    Materialize the native DSH profile bundle `@dsh-sora/dsh-deployment-bundle`
    under `<dsh_nm_dir>/@dsh-sora/dsh-deployment-bundle/` with `package.json`
    (`dsh.bundle.patch: "./cordis.bundle.yml"`) and `cordis.bundle.yml`.
    """
    if enforced_yaml is not None:
        assert_disjoint_cordis_layers(enforced_yaml, bundle_yaml)

    bundle_dir = dsh_nm_dir / Path(*DEPLOYMENT_BUNDLE_NAME.split("/"))
    if bundle_dir.exists():
        shutil.rmtree(bundle_dir)
    bundle_dir.mkdir(parents=True, exist_ok=True)

    manifest = {
        "name": DEPLOYMENT_BUNDLE_NAME,
        "version": version,
        "private": True,
        "description": "Editable deployment defaults and preinstalled plugins bundle for DSH Sora.",
        "license": "MIT",
        "exports": {
            f"./{DEPLOYMENT_BUNDLE_PATCH_FILE}": f"./{DEPLOYMENT_BUNDLE_PATCH_FILE}",
            "./package.json": "./package.json",
        },
        "dsh": {
            "bundle": {
                "patch": f"./{DEPLOYMENT_BUNDLE_PATCH_FILE}",
            }
        },
    }
    (bundle_dir / "package.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    normalized_yaml = bundle_yaml.rstrip() + "\n" if bundle_yaml.strip() else "[]\n"
    (bundle_dir / DEPLOYMENT_BUNDLE_PATCH_FILE).write_text(normalized_yaml, encoding="utf-8")
    return bundle_dir


_OFFICIAL_BUNDLES_WEB_TEMPLATE_MARKER = "/* dsh-sora:m4:official-bundles-web-template:v1 */"


def patch_official_bundles_web_template(
    pkg_dir: Path,
    bundle_name: str = DEPLOYMENT_BUNDLE_NAME,
) -> dict[str, bool]:
    """
    Append `bundle_name` to `PROFILE_TEMPLATES.web.bundles` in
    `@deepseek-ai/dsh-official-bundles` (`lib/index.js` and, if present,
    `src/bundles.ts`). Idempotent with unique marker & snippet integrity checks;
    raises FileNotFoundError if `lib/index.js` is missing and RuntimeError if an
    exact anchor does not match uniquely (`count == 1`).
    """
    lib_js = pkg_dir / "lib" / "index.js"
    if not lib_js.is_file():
        raise FileNotFoundError(f"Expected dsh-official-bundles runtime missing: {lib_js}")

    js_text = lib_js.read_text(encoding="utf-8")
    js_old = 'web: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] },'
    js_new = (
        f'{_OFFICIAL_BUNDLES_WEB_TEMPLATE_MARKER} '
        f'web: {{ bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", {json.dumps(bundle_name)}] }},'
    )
    js_patched = False
    if not _check_idempotent_marker(
        js_text,
        _OFFICIAL_BUNDLES_WEB_TEMPLATE_MARKER,
        str(lib_js),
        required_snippets=(json.dumps(bundle_name), '"@deepseek-ai/dsh-web-app"'),
    ):
        legacy_new = f'web: {{ bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", {json.dumps(bundle_name)}] }},'
        if legacy_new in js_text:
            js_text = js_text.replace(legacy_new, js_new, 1)
            lib_js.write_text(js_text, encoding="utf-8")
            js_patched = True
        else:
            count = js_text.count(js_old)
            if count != 1:
                raise RuntimeError(
                    f"Failed to patch dsh-official-bundles lib/index.js ({lib_js}): "
                    f"expected 1 PROFILE_TEMPLATES.web.bundles anchor match, found {count}"
                )
            js_text = js_text.replace(js_old, js_new, 1)
            lib_js.write_text(js_text, encoding="utf-8")
            js_patched = True

    src_ts = pkg_dir / "src" / "bundles.ts"
    src_patched = False
    if src_ts.is_file():
        ts_text = src_ts.read_text(encoding="utf-8")
        ts_old = "  web: {\n    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],\n  },"
        ts_new = (
            f"  {_OFFICIAL_BUNDLES_WEB_TEMPLATE_MARKER}\n"
            f"  web: {{\n    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '{bundle_name}'],\n  }},"
        )
        if not _check_idempotent_marker(
            ts_text,
            _OFFICIAL_BUNDLES_WEB_TEMPLATE_MARKER,
            str(src_ts),
            required_snippets=(f"'{bundle_name}'", "'@deepseek-ai/dsh-web-app'"),
        ):
            legacy_ts_new = f"  web: {{\n    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '{bundle_name}'],\n  }},"
            if legacy_ts_new in ts_text:
                ts_text = ts_text.replace(legacy_ts_new, ts_new, 1)
                src_ts.write_text(ts_text, encoding="utf-8")
                src_patched = True
            else:
                ts_count = ts_text.count(ts_old)
                if ts_count != 1:
                    raise RuntimeError(
                        f"Failed to patch dsh-official-bundles src/bundles.ts ({src_ts}): "
                        f"expected 1 PROFILE_TEMPLATES.web.bundles anchor match, found {ts_count}"
                    )
                ts_text = ts_text.replace(ts_old, ts_new, 1)
                src_ts.write_text(ts_text, encoding="utf-8")
                src_patched = True

    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


def patch_settings_general_version_label(pkg_dir: Path) -> dict[str, bool]:
    """
    Clarify the General Settings version row label in
    `@deepseek-ai/dsh-client-ui-settings-general` (`lib/client.js` and, when
    present, `src/client/locales.ts`), strictly scoped to the
    `general.currentVersion` key:
      - zh: `当前版本：{version}` -> `当前 DSH 版本：{version}`
      - en: `Current version: {version}` -> `Current DSH version: {version}`

    Idempotent; raises FileNotFoundError if `lib/client.js` is absent and
    RuntimeError if any required key anchor is missing.
    """
    client_js = pkg_dir / "lib" / "client.js"
    if not client_js.is_file():
        raise FileNotFoundError(f"Expected compiled ui-settings-general client bundle missing: {client_js}")

    js_text = client_js.read_text(encoding="utf-8")
    js_pairs: tuple[tuple[str, str], ...] = (
        ('"general.currentVersion":`当前版本：{version}`', '"general.currentVersion":`当前 DSH 版本：{version}`'),
        ('"general.currentVersion":`Current version: {version}`', '"general.currentVersion":`Current DSH version: {version}`'),
    )
    js_patched = False
    if not all(new in js_text for _old, new in js_pairs):
        for idx, (old, new) in enumerate(js_pairs, 1):
            if new in js_text:
                continue
            if old not in js_text:
                raise RuntimeError(
                    f"Failed to patch ui-settings-general lib/client.js ({client_js}) hunk #{idx}: "
                    "general.currentVersion anchor not found"
                )
            js_text = js_text.replace(old, new, 1)
            js_patched = True
        if js_patched:
            client_js.write_text(js_text, encoding="utf-8")

    locales_ts = pkg_dir / "src" / "client" / "locales.ts"
    src_patched = False
    if locales_ts.is_file():
        ts_text = locales_ts.read_text(encoding="utf-8")
        ts_pairs: tuple[tuple[str, str], ...] = (
            ("'general.currentVersion': '当前版本：{version}',", "'general.currentVersion': '当前 DSH 版本：{version}',"),
            ("'general.currentVersion': 'Current version: {version}',", "'general.currentVersion': 'Current DSH version: {version}',"),
        )
        if not all(new in ts_text for _old, new in ts_pairs):
            for idx, (old, new) in enumerate(ts_pairs, 1):
                if new in ts_text:
                    continue
                if old not in ts_text:
                    raise RuntimeError(
                        f"Failed to patch ui-settings-general src/client/locales.ts ({locales_ts}) hunk #{idx}: "
                        "general.currentVersion anchor not found"
                    )
                ts_text = ts_text.replace(old, new, 1)
                src_patched = True
            if src_patched:
                locales_ts.write_text(ts_text, encoding="utf-8")

    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


def patch_brand_document_title(
    dsh_nm_dir: Path,
    brand_name: str = "DSH Sora",
) -> dict[str, bool]:
    """
    Replace hardcoded `DeepSeek Harness` document title defaults so dynamic
    contextual titles (`{session} — {Brand}`) render with the active brand from
    first paint:
      1. `@deepseek-ai/dsh-web-frontend/dist/index.html`: `<title>DeepSeek Harness</title>`
         -> `<title>{html.escape(brand_name, quote=True)}</title>`.
      2. `@deepseek-ai/dsh-client-ui-layout/lib/client.js`:
         `const productTitle=`DeepSeek Harness`;` -> dynamic lookup of
         `globalThis.__DSH_SORA_BRAND__?.name` with `json.dumps(brand_name)` fallback
         (never raw template-literal interpolation).
      3. `@deepseek-ai/dsh-client-ui-layout/src/client/AppFrame.tsx` (if present):
         updates `const productTitle = ...` consistently.

    Idempotent; raises FileNotFoundError if required files are missing and
    RuntimeError if any expected upstream anchor cannot be found.
    """
    safe_brand = (brand_name or "DSH Sora").strip() or "DSH Sora"

    # 1. @deepseek-ai/dsh-web-frontend/dist/index.html
    index_html = dsh_nm_dir / "@deepseek-ai" / "dsh-web-frontend" / "dist" / "index.html"
    if not index_html.is_file():
        raise FileNotFoundError(f"Expected dsh-web-frontend index.html missing: {index_html}")

    html_text = index_html.read_text(encoding="utf-8")
    escaped_title = html.escape(safe_brand, quote=True)
    title_old = "<title>DeepSeek Harness</title>"
    title_new = f"<title>{escaped_title}</title>"
    html_patched = False
    if title_new not in html_text:
        if title_old not in html_text:
            raise RuntimeError(
                f"Failed to patch dsh-web-frontend index.html ({index_html}): "
                "<title>DeepSeek Harness</title> anchor not found"
            )
        html_text = html_text.replace(title_old, title_new, 1)
        index_html.write_text(html_text, encoding="utf-8")
        html_patched = True

    # 2. @deepseek-ai/dsh-client-ui-layout/lib/client.js (+ optional src/client/AppFrame.tsx)
    layout_dir = dsh_nm_dir / "@deepseek-ai" / "dsh-client-ui-layout"
    layout_js = layout_dir / "lib" / "client.js"
    if not layout_js.is_file():
        raise FileNotFoundError(f"Expected dsh-client-ui-layout client bundle missing: {layout_js}")

    brand_json = json.dumps(safe_brand, ensure_ascii=False)
    marker = "/* dsh-sora-brand-title */"
    js_old = "const productTitle=`DeepSeek Harness`;"
    js_new = f"const productTitle={marker}(globalThis.__DSH_SORA_BRAND__?.name||{brand_json});"

    js_text = layout_js.read_text(encoding="utf-8")
    layout_js_patched = False
    if marker not in js_text:
        if js_old not in js_text:
            raise RuntimeError(
                f"Failed to patch dsh-client-ui-layout lib/client.js ({layout_js}): "
                "productTitle=`DeepSeek Harness` anchor not found"
            )
        js_text = js_text.replace(js_old, js_new, 1)
        layout_js.write_text(js_text, encoding="utf-8")
        layout_js_patched = True

    app_frame_tsx = layout_dir / "src" / "client" / "AppFrame.tsx"
    layout_src_patched = False
    if app_frame_tsx.is_file():
        tsx_text = app_frame_tsx.read_text(encoding="utf-8")
        tsx_old = "const productTitle = process.env.DSH_CLIENT_TITLE ?? t('brand.localBuild')"
        tsx_new = (
            f"const productTitle = {marker} "
            f"((globalThis as {{ __DSH_SORA_BRAND__?: {{ name?: string }} }}).__DSH_SORA_BRAND__?.name || {brand_json})"
        )
        if marker not in tsx_text:
            if tsx_old not in tsx_text:
                raise RuntimeError(
                    f"Failed to patch dsh-client-ui-layout AppFrame.tsx ({app_frame_tsx}): "
                    "productTitle anchor not found"
                )
            tsx_text = tsx_text.replace(tsx_old, tsx_new, 1)
            app_frame_tsx.write_text(tsx_text, encoding="utf-8")
            layout_src_patched = True

    return {
        "indexHtmlPatched": html_patched,
        "layoutJsPatched": layout_js_patched,
        "layoutSrcPatched": layout_src_patched,
    }


_DSH_ARTIFACT_PROMPT_ANCHOR = (
    "function registerPromptSection(ctx, service) {\n"
    '\tconst systemPrompt = ctx.get("systemPrompt");\n'
    "\tif (systemPrompt === undefined) return;\n"
    "\t// Order 150 sits in the 100–199 tool-guidance band, after the harness\n"
    "\t// identity (-100) and the deployment persona (0).\n"
    '\tsystemPrompt.section({ name: "artifact", order: 150, text: promptSection(service.root) });\n'
    "}"
)

_DSH_ARTIFACT_DIVISION_PROMPT = (
    "## 工件 (Artifact) 与对话内嵌组件 (dsh-ui) 分工规范\n\n"
    "- **轻量对话内嵌小组件**（单张表格、单个图表、交互选择题、简短流程图或局部状态卡片）：使用 `dsh-ui` 在对话中直接渲染。\n"
    "- **完整独立交付物**（完整分析报告、可交互 HTML 页面、原型设计、数据看板、幻灯片/PPT，或用户明确要求使用「工件 / Artifact / 报告页面 / PPT」）："
    '**必须**调用 `artifact` 工具（`command: "write"`，幻灯片设置 `kind: "slides"`）生成独立工件，严禁仅用工作区普通写文件工具代替 Artifact。'
)

_DSH_ARTIFACT_PROMPT_REPLACEMENT = (
    "function registerPromptSection(ctx, service) {\n"
    "\t/* dsh-sora-artifact-reactive-and-division */\n"
    "\tconst mountPrompt = (targetCtx) => {\n"
    '\t\tconst systemPrompt = targetCtx?.systemPrompt ?? (typeof targetCtx?.get === "function" ? targetCtx.get("systemPrompt") : undefined);\n'
    "\t\tif (systemPrompt === undefined) return;\n"
    '\t\tsystemPrompt.section({ name: "artifact", order: 150, text: promptSection(service.root) });\n'
    '\t\tsystemPrompt.section({ name: "artifact-genui-division", order: 9910, text: '
    + json.dumps(_DSH_ARTIFACT_DIVISION_PROMPT, ensure_ascii=False)
    + " });\n"
    "\t};\n"
    '\tif (typeof ctx?.inject === "function") {\n'
    '\t\tctx.inject(["systemPrompt"], mountPrompt);\n'
    "\t} else {\n"
    "\t\tmountPrompt(ctx);\n"
    "\t}\n"
    "}"
)

_DSH_ARTIFACT_SKILL_ANCHOR = (
    "function registerSkill(ctx, service) {\n"
    '\tconst skills = ctx.get("skills");\n'
    "\tif (skills === undefined) return;\n"
    "\tskills.register({\n"
    '\t\tname: "writing-artifacts",\n'
    "\t\tdescription:\n"
    '\t\t\t"Author or revise an artifact: a self-contained HTML document rendered for the user in a sandboxed iframe. Use when producing a report, dashboard, diagram, reference page, or small interactive tool with the `artifact` tool — it covers where artifacts are stored, what the sandbox forbids (no network, no storage, no external CSS/JS/fonts), the required document shape, and when an artifact is the wrong answer.",\n'
    '\t\tsource: "runtime",\n'
    "\t\tcontent: skillContent(service.root),\n"
    "\t});\n"
    "}"
)

_DSH_ARTIFACT_SKILL_REPLACEMENT = (
    "function registerSkill(ctx, service) {\n"
    "\t/* dsh-sora-artifact-reactive-skill */\n"
    "\tconst mountSkill = (targetCtx) => {\n"
    '\t\tconst skills = targetCtx?.skills ?? (typeof targetCtx?.get === "function" ? targetCtx.get("skills") : undefined);\n'
    "\t\tif (skills === undefined) return;\n"
    "\t\tskills.register({\n"
    '\t\t\tname: "writing-artifacts",\n'
    "\t\t\tdescription:\n"
    '\t\t\t\t"Author or revise an artifact: a self-contained HTML document rendered for the user in a sandboxed iframe. Use when producing a report, dashboard, diagram, reference page, or small interactive tool with the `artifact` tool — it covers where artifacts are stored, what the sandbox forbids (no network, no storage, no external CSS/JS/fonts), the required document shape, and when an artifact is the wrong answer.",\n'
    '\t\t\tsource: "runtime",\n'
    "\t\t\tcontent: skillContent(service.root),\n"
    "\t\t});\n"
    "\t};\n"
    '\tif (typeof ctx?.inject === "function") {\n'
    '\t\tctx.inject(["skills"], mountSkill);\n'
    "\t} else {\n"
    "\t\tmountSkill(ctx);\n"
    "\t}\n"
    "}"
)

_DSH_ARTIFACT_TEXT_FONTS_ANCHOR = 'its typefaces in Google Fonts \\`<link rel="stylesheet">\\`s in the \\`<head>\\`,'
_DSH_ARTIFACT_TEXT_FONTS_REPLACEMENT = (
    'its typefaces using a pure offline local system font stack '
    '(e.g. \\`system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif\\`; '
    'never include external font CDN \\`<link>\\` tags),'
)

_DSH_ARTIFACT_CLIENT_ZH_ANCHOR = (
    '"empty.hint":"\\u8BA9\\u667A\\u80FD\\u4F53\\u5199\\u4E00\\u4EFD\\u62A5\\u544A\\u6216\\u6587\\u6863\\uFF0C'
    '\\u5B83\\u4EEC\\u4F1A\\u51FA\\u73B0\\u5728\\u8FD9\\u91CC",'
)
_DSH_ARTIFACT_CLIENT_ZH_REPLACEMENT = (
    _DSH_ARTIFACT_CLIENT_ZH_ANCHOR
    + '"empty.example":"\\u8BD5\\u8BD5\\u8BF4\\uFF1A\\u5E2E\\u6211\\u751F\\u6210\\u4E00\\u4EFD\\u53EF\\u89C6\\u5316'
    + '\\u5206\\u6790\\u62A5\\u544A\\uFF08\\u7528\\u5DE5\\u4EF6\\u5C55\\u793A\\uFF09",'
    + '"card.preview":"\\u5728\\u53F3\\u4FA7\\u680F\\u9884\\u89C8",'
    + '"card.badge.html":"HTML",'
    + '"card.badge.slides":"\\u5E7B\\u706F\\u7247",'
    + '"card.badge.artifact":"Artifact",'
)

_DSH_ARTIFACT_CLIENT_EN_ANCHOR = '"empty.hint":"Ask the agent for a report or document and it will appear here",'
_DSH_ARTIFACT_CLIENT_EN_REPLACEMENT = (
    _DSH_ARTIFACT_CLIENT_EN_ANCHOR
    + '"empty.example":"Try saying: Create a visual analysis report (display as an Artifact)",'
    + '"card.preview":"Preview in sidebar",'
    + '"card.badge.html":"HTML",'
    + '"card.badge.slides":"Slides",'
    + '"card.badge.artifact":"Artifact",'
)

_DSH_ARTIFACT_CLIENT_CSS_ANCHOR = (
    ".dsh-artifact__tool{display:flex;align-items:center;width:100%;box-sizing:border-box;"
    "min-height:24px;color:var(--dsw-alias-label-secondary)}"
)
_DSH_ARTIFACT_CLIENT_CSS_REPLACEMENT = (
    _DSH_ARTIFACT_CLIENT_CSS_ANCHOR
    + ".dsh-artifact__card{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;"
    "box-sizing:border-box;padding:8px 11px;margin:4px 0;border-radius:10px;"
    "border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));"
    "background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.05));color:var(--dsw-alias-label-primary)}"
    ".dsh-artifact__card-main{display:flex;align-items:center;gap:8px;min-width:0;flex:1}"
    ".dsh-artifact__card-title{font-size:13px;font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}"
    ".dsh-artifact__card-badge{flex:none;font-size:10.5px;font-weight:600;padding:1px 7px;border-radius:999px;"
    "background:var(--dsw-alias-interactive-bg-active,rgba(43,92,230,.14));"
    "color:var(--dsw-alias-state-business-primary,#2b5ce6)}"
    ".dsh-artifact__card-btn{flex:none;appearance:none;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.26));"
    "background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-state-business-primary,#2b5ce6);"
    "font-size:12px;font-weight:550;padding:4px 10px;border-radius:7px;cursor:pointer;white-space:nowrap}"
    ".dsh-artifact__card-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(43,92,230,.08))}"
    ".dsh-artifact__emptyexample{margin-top:8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);"
    "padding:6px 10px;border-radius:8px;border:1px dashed var(--dsw-alias-border-l2,rgba(128,128,128,.25))}"
)

_DSH_ARTIFACT_CLIENT_TOOLVIEW_ANCHOR = (
    'function se(y){let A=typeof y.t=="function"?y.t:f=>f,D=ue(y.block),z=At[D.command],'
    'T=A("row.openTitle",{name:D.name}),Q=typeof y.revealArtifact=="function",'
    'le=i.useRef(!D.settled),ve=i.useRef(!1);'
    'i.useEffect(()=>{le.current&&!ve.current&&D.openable&&D.command==="write"&&'
    'typeof y.showArtifact=="function"&&(ve.current=!0,y.showArtifact(D.name))},'
    '[D.openable,D.command,D.name,y.showArtifact]);'
    'let L=D.openable&&Q?i.createElement("button",{type:"button",className:"dsh-artifact__link",'
    'title:T,"aria-label":T,onClick:f=>{f.stopPropagation(),y.revealArtifact(D.name)}},D.name):null,'
    'E=D.state==="preparing"?A("row.preparing"):D.errorSummary??(D.command===""?A("row.unknown"):null);'
    'return i.createElement("div",{className:"dsh-artifact__tool","data-tool":"artifact","data-state":D.state},'
    'i.createElement("span",{className:"dsh-artifact__toollead","aria-hidden":!0},'
    'be.document===null?null:i.createElement(be.document,{size:14})),'
    'i.createElement("span",{className:"dsh-artifact__tooltitle"},A("row.title")),'
    'i.createElement("span",{className:"dsh-artifact__toolsep","aria-hidden":!0}),'
    'z===void 0?null:i.createElement("span",{className:"dsh-artifact__toolcmd"},A(z)),L,'
    'E===null?null:i.createElement("span",{className:"dsh-artifact__toolnote"},E))}'
)

_DSH_ARTIFACT_CLIENT_LEGACY_MARKER = "/* dsh-sora-artifact-card-and-event */"
_DSH_ARTIFACT_CLIENT_MARKER = "/* dsh-sora-artifact-card-and-event-v2 */"

_DSH_ARTIFACT_CLIENT_TOOLVIEW_REPLACEMENT = (
    f"function se(y){{{_DSH_ARTIFACT_CLIENT_MARKER}"
    'let A=typeof y.t=="function"?y.t:f=>f,D=ue(y.block),rawArgs=Ue(y.block),z=At[D.command],'
    'T=A("row.openTitle",{name:D.name}),Q=typeof y.revealArtifact=="function"||typeof y.showArtifact=="function",'
    "le=i.useRef(!D.settled),ve=i.useRef(!1),evSent=i.useRef(!1);"
    'i.useEffect(()=>{le.current&&!ve.current&&D.openable&&D.command==="write"&&'
    'typeof y.showArtifact=="function"&&(ve.current=!0,y.showArtifact(D.name))},'
    "[D.openable,D.command,D.name,y.showArtifact]);"
    'i.useEffect(()=>{if(!evSent.current&&D.settled&&D.state==="ok"&&(D.command==="write"||D.command==="delete")){'
    'evSent.current=!0;if(typeof window!="undefined"&&typeof window.dispatchEvent=="function"){'
    'try{window.dispatchEvent(new CustomEvent("dsh-artifact:changed",{detail:{command:D.command,name:D.name}}))}catch{}}}}'
    ",[D.settled,D.state,D.command,D.name]);"
    "let openFn=f=>{f.stopPropagation();if(typeof y.revealArtifact==\"function\")y.revealArtifact(D.name);"
    "else if(typeof y.showArtifact==\"function\")y.showArtifact(D.name)};"
    'let E=D.state==="preparing"?A("row.preparing"):D.errorSummary??(D.command===""?A("row.unknown"):null);'
    'if(D.openable&&Q&&(D.command==="write"||D.command==="read")){'
    'let rawContent=typeof rawArgs.content=="string"?rawArgs.content:"";'
    'let titleMatch=/<title[^>]*>([^<]{1,120})<\\/title>/i.exec(rawContent);'
    'let cardTitle=(titleMatch&&titleMatch[1]?titleMatch[1].trim():"")||D.name||A("row.title");'
    'let badgeKey=rawArgs.kind==="slides"?"card.badge.slides":(D.name.endsWith(".html")?"card.badge.html":"card.badge.artifact");'
    'return i.createElement("div",{className:"dsh-artifact__card","data-tool":"artifact","data-state":D.state,"data-artifact-card":"true"},'
    'i.createElement("div",{className:"dsh-artifact__card-main"},'
    'i.createElement("span",{className:"dsh-artifact__toollead","aria-hidden":!0},'
    'be.document===null?null:i.createElement(be.document,{size:16})),'
    'i.createElement("span",{className:"dsh-artifact__card-title",title:cardTitle},cardTitle),'
    'i.createElement("span",{className:"dsh-artifact__card-badge"},A(badgeKey))),'
    'i.createElement("button",{type:"button",className:"dsh-artifact__card-btn",title:T,"aria-label":T,onClick:openFn},A("card.preview")))}'
    'let L=D.openable&&Q?i.createElement("button",{type:"button",className:"dsh-artifact__link",'
    'title:T,"aria-label":T,onClick:openFn},D.name):null;'
    'return i.createElement("div",{className:"dsh-artifact__tool","data-tool":"artifact","data-state":D.state},'
    'i.createElement("span",{className:"dsh-artifact__toollead","aria-hidden":!0},'
    'be.document===null?null:i.createElement(be.document,{size:14})),'
    'i.createElement("span",{className:"dsh-artifact__tooltitle"},A("row.title")),'
    'i.createElement("span",{className:"dsh-artifact__toolsep","aria-hidden":!0}),'
    'z===void 0?null:i.createElement("span",{className:"dsh-artifact__toolcmd"},A(z)),L,'
    'E===null?null:i.createElement("span",{className:"dsh-artifact__toolnote"},E))}'
)

_DSH_ARTIFACT_CLIENT_LIST_EFFECT_ANCHOR = (
    'Tt=i.useCallback(async()=>{let Oe=await d(y,"listArtifacts",Q?{sessionId:Q}:{});'
    'if(!Oe.ok){lt(T("error.detail",Oe.error));return}'
    've(Oe.value.artifacts??[]),E(Oe.value.root??""),de(Oe.value.palette??null),lt(null)},[T,Q]);'
    "i.useEffect(()=>{Tt()},[Tt]);"
)
_DSH_ARTIFACT_CLIENT_LIST_EFFECT_REPLACEMENT = (
    'dsSeq=i.useRef(0),Tt=i.useCallback(async()=>{let seq=++dsSeq.current;try{'
    'let Oe=await d(y,"listArtifacts",Q?{sessionId:Q}:{});if(seq!==dsSeq.current)return;'
    'if(!Oe.ok){ve([]);lt(T("error.detail",Oe.error));return}'
    've(Oe.value.artifacts??[]),E(Oe.value.root??""),de(Oe.value.palette??null),lt(null)'
    '}catch(err){if(seq!==dsSeq.current)return;ve([]);'
    'lt(T("error.detail",{message:err instanceof Error?err.message:String(err)}))}},[T,Q]);'
    "i.useEffect(()=>{pe(null);ve([]);lt(null);Tt()},[Tt]);"
    'i.useEffect(()=>{if(typeof window=="undefined")return;let onCh=()=>{Tt()};'
    'window.addEventListener("dsh-artifact:changed",onCh);'
    'return()=>{window.removeEventListener("dsh-artifact:changed",onCh)}},[Tt]);'
)

_DSH_ARTIFACT_CLIENT_FOCUS_EFFECT_ANCHOR = (
    "i.useEffect(()=>{ei!==null&&qo.current!==ei.seq&&(qo.current=ei.seq,Qe(ei.seq),fn(ei.path))},[ei,fn]);"
)
_DSH_ARTIFACT_CLIENT_FOCUS_EFFECT_REPLACEMENT = (
    "i.useEffect(()=>{if(ei!==null&&qo.current!==ei.seq){qo.current=ei.seq;"
    'if(typeof ei.path=="string"&&ei.path!==""){Qe(ei.seq),fn(ei.path)}'
    "else{pe(null),Qn(!1),Z(null),xe(!1),q(!1),lt(null),Tt()}}},[ei,fn,Tt]);"
)

_DSH_ARTIFACT_CLIENT_RIGHTBAR_TAB_ANCHOR = (
    'de=pe=>{let Ct=(typeof pe.useTabInfo=="function"?pe.useTabInfo():null)?.tab?.navigation,'
    'xn=Ct?.params,lt=typeof xn?.path=="string"?xn.path:null;'
    'return i.createElement(T,{t:typeof pe.t=="function"?pe.t:un=>un,scope:"global",'
    'focus:lt===null?null:{path:lt,seq:Ct.revision??0}})},'
)
_DSH_ARTIFACT_CLIENT_RIGHTBAR_TAB_REPLACEMENT = (
    'de=pe=>{let Ct=(typeof pe.useTabInfo=="function"?pe.useTabInfo():null)?.tab?.navigation,'
    'xn=Ct?.params,lt=typeof xn?.path=="string"&&xn.path!==""?xn.path:null,'
    'sid=typeof pe.sessionId=="string"&&pe.sessionId!==""?pe.sessionId:'
    '(typeof le?.mounted?.getSnapshot=="function"?le.mounted.getSnapshot():null);'
    'return i.createElement(T,{key:sid??"__global__",t:typeof pe.t=="function"?pe.t:un=>un,'
    'scope:sid?"session":"global",sessionId:sid??void 0,openLibrary:Q,'
    'focus:lt===null?(Ct&&typeof Ct.revision=="number"?{path:null,seq:Ct.revision}:null):{path:lt,seq:Ct.revision??0}})},'
)

_DSH_ARTIFACT_CLIENT_EMPTY_ANCHOR = (
    'i.createElement("div",{className:"dsh-artifact__emptyhint"},T(Q?"empty.sessionHint":"empty.hint")),'
)
_DSH_ARTIFACT_CLIENT_EMPTY_REPLACEMENT = (
    _DSH_ARTIFACT_CLIENT_EMPTY_ANCHOR
    + 'i.createElement("div",{className:"dsh-artifact__emptyexample"},T("empty.example")),'
)


def patch_dsh_artifact(pkg_dir: Path) -> dict[str, bool]:
    """
    Harden and enhance `dsh-artifact` (`lib/index.js`, `lib/text.js`, `lib/client.js`):
      1. `lib/index.js`: convert `registerPromptSection` and `registerSkill` to reactive
         `ctx.inject(['systemPrompt'], ...)` and `ctx.inject(['skills'], ...)` to eliminate
         startup registration races, and register the high-priority (`order: 9910`) Chinese
         division-of-labor guidance between `dsh-ui` and `artifact`.
      2. `lib/text.js`: remove Google Fonts external `<link>` guidance in `slidesGuide()`
         in favor of pure offline local system font stacks.
      3. `lib/client.js`: upgrade `tool.call.toolview` (`key: "artifact"`) to a pure
         `React.createElement` card (zero `dangerouslySetInnerHTML`) with title, format
         badge, and explicit "Preview in sidebar" button; dispatch `dsh-artifact:changed`
         on `write`/`delete` settlement and auto-refresh artifact list with `useEffect`
         cleanup; add bilingual empty-state prompt example hint; render the current
         session's artifact list view when the rightbar `kind: "artifact"` tab opens
         without `params.path` (clicking any item previews it; empty state guides clearly).

    Idempotent; raises FileNotFoundError if any required file is missing and RuntimeError
    if any upstream anchor cannot be found or a marker/body is corrupted.
    """
    index_js = pkg_dir / "lib" / "index.js"
    text_js = pkg_dir / "lib" / "text.js"
    client_js = pkg_dir / "lib" / "client.js"
    for req_file in (index_js, text_js, client_js):
        if not req_file.is_file():
            raise FileNotFoundError(f"Expected dsh-artifact file missing: {req_file}")

    # 1. Patch lib/index.js
    idx_raw = index_js.read_text(encoding="utf-8")
    idx_patched = False
    if not _check_idempotent_marker(
        idx_raw,
        "/* dsh-sora-artifact-reactive-and-division */",
        str(index_js),
        required_snippets=(
            "/* dsh-sora-artifact-reactive-skill */",
            'name: "artifact-genui-division", order: 9910',
            'ctx.inject(["systemPrompt"], mountPrompt)',
            'ctx.inject(["skills"], mountSkill)',
        ),
    ):
        norm = idx_raw.replace("\r\n", "\n")
        if norm.count(_DSH_ARTIFACT_PROMPT_ANCHOR) != 1:
            raise RuntimeError(
                f"Failed to patch dsh-artifact lib/index.js ({index_js}): registerPromptSection anchor not found uniquely"
            )
        if norm.count(_DSH_ARTIFACT_SKILL_ANCHOR) != 1:
            raise RuntimeError(
                f"Failed to patch dsh-artifact lib/index.js ({index_js}): registerSkill anchor not found uniquely"
            )
        norm = norm.replace(_DSH_ARTIFACT_PROMPT_ANCHOR, _DSH_ARTIFACT_PROMPT_REPLACEMENT, 1)
        norm = norm.replace(_DSH_ARTIFACT_SKILL_ANCHOR, _DSH_ARTIFACT_SKILL_REPLACEMENT, 1)
        index_js.write_text(norm, encoding="utf-8")
        idx_patched = True

    # 2. Patch lib/text.js (remove Google Fonts external link guidance)
    txt_raw = text_js.read_text(encoding="utf-8")
    txt_patched = False
    if not _check_idempotent_marker(
        txt_raw,
        _DSH_ARTIFACT_TEXT_FONTS_REPLACEMENT,
        str(text_js),
        required_snippets=("pure offline local system font stack",),
    ):
        if txt_raw.count(_DSH_ARTIFACT_TEXT_FONTS_ANCHOR) != 1:
            raise RuntimeError(
                f"Failed to patch dsh-artifact lib/text.js ({text_js}): Google Fonts slidesGuide anchor not found uniquely"
            )
        patched_txt = txt_raw.replace(_DSH_ARTIFACT_TEXT_FONTS_ANCHOR, _DSH_ARTIFACT_TEXT_FONTS_REPLACEMENT, 1)
        text_js.write_text(patched_txt, encoding="utf-8")
        txt_patched = True

    # 3. Patch lib/client.js (Artifact card, live refresh, empty example, rightbar session list)
    cli_raw = client_js.read_text(encoding="utf-8")
    if _DSH_ARTIFACT_CLIENT_LEGACY_MARKER in cli_raw:
        raise RuntimeError(
            f"Stale pre-patched dsh-artifact client detected ({_DSH_ARTIFACT_CLIENT_LEGACY_MARKER}) in {client_js}; "
            f"reinstall clean upstream dsh-artifact before applying {_DSH_ARTIFACT_CLIENT_MARKER}."
        )
    cli_patched = False
    if not _check_idempotent_marker(
        cli_raw,
        _DSH_ARTIFACT_CLIENT_MARKER,
        str(client_js),
        required_snippets=(
            'data-artifact-card":"true"',
            'dsh-artifact:changed',
            'dsh-artifact__emptyexample',
            'scope:sid?"session":"global"',
            'key:sid??"__global__"',
            'dsSeq=i.useRef(0)',
            'openLibrary:Q',
        ),
    ):
        replacements: tuple[tuple[str, str, str], ...] = (
            ("zh-locale", _DSH_ARTIFACT_CLIENT_ZH_ANCHOR, _DSH_ARTIFACT_CLIENT_ZH_REPLACEMENT),
            ("en-locale", _DSH_ARTIFACT_CLIENT_EN_ANCHOR, _DSH_ARTIFACT_CLIENT_EN_REPLACEMENT),
            ("card-css", _DSH_ARTIFACT_CLIENT_CSS_ANCHOR, _DSH_ARTIFACT_CLIENT_CSS_REPLACEMENT),
            ("toolview-card", _DSH_ARTIFACT_CLIENT_TOOLVIEW_ANCHOR, _DSH_ARTIFACT_CLIENT_TOOLVIEW_REPLACEMENT),
            ("list-refresh-effect", _DSH_ARTIFACT_CLIENT_LIST_EFFECT_ANCHOR, _DSH_ARTIFACT_CLIENT_LIST_EFFECT_REPLACEMENT),
            ("focus-reset-effect", _DSH_ARTIFACT_CLIENT_FOCUS_EFFECT_ANCHOR, _DSH_ARTIFACT_CLIENT_FOCUS_EFFECT_REPLACEMENT),
            ("rightbar-session-tab", _DSH_ARTIFACT_CLIENT_RIGHTBAR_TAB_ANCHOR, _DSH_ARTIFACT_CLIENT_RIGHTBAR_TAB_REPLACEMENT),
            ("empty-example", _DSH_ARTIFACT_CLIENT_EMPTY_ANCHOR, _DSH_ARTIFACT_CLIENT_EMPTY_REPLACEMENT),
        )
        patched_cli = cli_raw
        for label, old, new in replacements:
            occ = patched_cli.count(old)
            if occ != 1:
                raise RuntimeError(
                    f"Failed to patch dsh-artifact lib/client.js ({client_js}): "
                    f"expected 1 {label} anchor match, found {occ}"
                )
            patched_cli = patched_cli.replace(old, new, 1)
        client_js.write_text(patched_cli, encoding="utf-8")
        cli_patched = True

    return {
        "indexJsPatched": idx_patched,
        "textJsPatched": txt_patched,
        "clientJsPatched": cli_patched,
    }


_SIDEBAR_PANEL_PREFS_MARKER = "/* dsh-sora-sidebar-panel-prefs-v5 */"

_SIDEBAR_PANEL_PINS_ANCHOR = (
    "const FIXED_PANEL_ID=`plugins`;const NO_PANELS=[];"
    "function createPanelPins(){"
    "const store=(0,_deepseek_ai_dsh_client_store.createSnapshotStore)({unpinned:NO_PANELS});"
    "return{unpinned:{getSnapshot:()=>store.getSnapshot().unpinned,subscribe:listener=>store.subscribe(listener)},"
    "setPinned:(id,pinned)=>{const current=store.getSnapshot().unpinned;"
    "if(id===`plugins`||pinned!==current.includes(id))return;"
    "store.set({unpinned:pinned?current.filter(entry=>entry!==id):[...current,id]})}}}"
)

_SIDEBAR_PANEL_PINS_REPLACEMENT = (
    f"{_SIDEBAR_PANEL_PREFS_MARKER}"
    "const SIDEBAR_PREFS_STORAGE_KEY=`dsh-sora.sidebar-panels.v1`;"
    "const MAX_PINNED_PANELS=4;"
    "const NO_PANELS=[];"
    "function normalizeSidebarIdList(raw){"
    "if(!Array.isArray(raw))return[];"
    "const out=[];const seen=new Set();"
    "for(let i=0;i<raw.length;i++){const v=raw[i];if(typeof v===`string`&&v.length>0&&!seen.has(v)){seen.add(v);out.push(v)}}"
    "return out}"
    "function normalizeSidebarPrefs(raw){"
    "if(!raw||typeof raw!==`object`||Array.isArray(raw))return{unpinned:[],order:[],navCollapsed:false};"
    "return{unpinned:normalizeSidebarIdList(raw.unpinned),order:normalizeSidebarIdList(raw.order),navCollapsed:typeof raw.navCollapsed===`boolean`?raw.navCollapsed:false}}"
    "function sameStringList(a,b){if(a.length!==b.length)return false;for(let i=0;i<a.length;i++){if(a[i]!==b[i])return false}return true}"
    "function sameSidebarPrefs(a,b){return a.navCollapsed===b.navCollapsed&&sameStringList(a.unpinned,b.unpinned)&&sameStringList(a.order,b.order)}"
    "function readSidebarPrefs(){"
    "try{if(typeof localStorage===`undefined`)return normalizeSidebarPrefs(null);"
    "const raw=localStorage.getItem(SIDEBAR_PREFS_STORAGE_KEY);"
    "if(!raw)return normalizeSidebarPrefs(null);"
    "return normalizeSidebarPrefs(JSON.parse(raw))}catch{return normalizeSidebarPrefs(null)}}"
    "function writeSidebarPrefs(next){"
    "try{if(typeof localStorage!==`undefined`)localStorage.setItem(SIDEBAR_PREFS_STORAGE_KEY,JSON.stringify(next))}catch{}}"
    "function sortSidebarPanels(list,order){"
    "if(!Array.isArray(order)||order.length===0)return list;"
    "const rank=new Map();for(let i=0;i<order.length;i++)rank.set(order[i],i);"
    "return list.map((item,idx)=>({item,pos:rank.has(item.id)?rank.get(item.id):1e9+idx})).sort((a,b)=>a.pos-b.pos).map(entry=>entry.item)}"
    "function computeVisiblePinnedIds(orderedPanels,unpinned){"
    "const unpinnedSet=new Set(Array.isArray(unpinned)?unpinned:[]);"
    "const out=[];"
    "if(!Array.isArray(orderedPanels))return out;"
    "for(let i=0;i<orderedPanels.length;i++){"
    "const item=orderedPanels[i];const pid=typeof item===`string`?item:item?.id;"
    "if(typeof pid===`string`&&pid.length>0&&!unpinnedSet.has(pid)){out.push(pid);if(out.length>=MAX_PINNED_PANELS)break}}"
    "return out}"
    "function createPanelPins(getPanels){"
    "const store=(0,_deepseek_ai_dsh_client_store.createSnapshotStore)(readSidebarPrefs());"
    "const commit=nextRaw=>{const next=normalizeSidebarPrefs(nextRaw);const prev=store.getSnapshot();if(sameSidebarPrefs(prev,next))return;store.set(next);writeSidebarPrefs(next)};"
    "const syncFromStorage=()=>{const next=readSidebarPrefs();const prev=store.getSnapshot();if(!sameSidebarPrefs(prev,next))store.set(next)};"
    "const attachStorageListener=()=>{if(typeof window===`undefined`||typeof window.addEventListener!==`function`)return()=>{};"
    "const onStorage=ev=>{if(!ev||ev.key===null||ev.key===SIDEBAR_PREFS_STORAGE_KEY)syncFromStorage()};"
    "window.addEventListener(`storage`,onStorage);"
    "return()=>{window.removeEventListener(`storage`,onStorage)}};"
    "const getVisiblePinnedIds=()=>{const prev=store.getSnapshot();const live=typeof getPanels===`function`?getPanels():[];return computeVisiblePinnedIds(sortSidebarPanels(live,prev.order),prev.unpinned)};"
    "return{"
    "prefsStore:{getSnapshot:()=>store.getSnapshot(),subscribe:listener=>store.subscribe(listener)},"
    "unpinned:{getSnapshot:()=>store.getSnapshot().unpinned,subscribe:listener=>store.subscribe(listener)},"
    "getVisiblePinnedIds,"
    "setPinned:(id,pinned)=>{if(typeof id!==`string`||id.length===0)return;"
    "const prev=store.getSnapshot();"
    "const live=typeof getPanels===`function`?getPanels():[];"
    "const ordered=sortSidebarPanels(live,prev.order);"
    "const orderedIds=ordered.map(entry=>entry.id);"
    "if(!orderedIds.includes(id)){const isUnpinned=prev.unpinned.includes(id);if(Boolean(pinned)!==isUnpinned)return;"
    "commit({...prev,unpinned:pinned?prev.unpinned.filter(entry=>entry!==id):[...prev.unpinned,id]});return}"
    "const currentVisible=computeVisiblePinnedIds(ordered,prev.unpinned);"
    "const currentlyPinned=currentVisible.includes(id);"
    "if(Boolean(pinned)===currentlyPinned)return;"
    "let nextVisible;"
    "if(pinned){nextVisible=currentVisible.length>=MAX_PINNED_PANELS?[id,...currentVisible.slice(0,MAX_PINNED_PANELS-1)]:[...currentVisible,id]}"
    "else{nextVisible=currentVisible.filter(entry=>entry!==id)}"
    "const nextVisibleSet=new Set(nextVisible);"
    "const nextUnpinned=[];const seenUnpinned=new Set();"
    "for(let i=0;i<prev.unpinned.length;i++){const u=prev.unpinned[i];if(!orderedIds.includes(u)&&u!==id&&!seenUnpinned.has(u)){seenUnpinned.add(u);nextUnpinned.push(u)}}"
    "for(let i=0;i<orderedIds.length;i++){const pid=orderedIds[i];if(!nextVisibleSet.has(pid)&&!seenUnpinned.has(pid)){seenUnpinned.add(pid);nextUnpinned.push(pid)}}"
    "const nextOrder=[...nextVisible,...orderedIds.filter(pid=>!nextVisibleSet.has(pid))];"
    "commit({...prev,unpinned:nextUnpinned,order:nextOrder})},"
    "setOrder:order=>{if(!Array.isArray(order))return;const prev=store.getSnapshot();commit({...prev,order})},"
    "setNavCollapsed:collapsed=>{const prev=store.getSnapshot();commit({...prev,navCollapsed:Boolean(collapsed)})},"
    "reset:()=>{commit({unpinned:[],order:[],navCollapsed:false})},"
    "attachStorageListener}}"
    "function MoreDotsIcon(){return(0,react_jsx_runtime.jsxs)(`svg`,{width:15,height:15,viewBox:`0 0 16 16`,fill:`none`,stroke:`currentColor`,strokeWidth:`1.55`,strokeLinecap:`round`,strokeLinejoin:`round`,\"aria-hidden\":`true`,children:[(0,react_jsx_runtime.jsx)(`circle`,{cx:3.5,cy:8,r:.85,fill:`currentColor`}),(0,react_jsx_runtime.jsx)(`circle`,{cx:8,cy:8,r:.85,fill:`currentColor`}),(0,react_jsx_runtime.jsx)(`circle`,{cx:12.5,cy:8,r:.85,fill:`currentColor`})]})}"
    "function NavExpandIcon(){return(0,react_jsx_runtime.jsx)(`svg`,{width:12,height:12,viewBox:`0 0 16 16`,fill:`none`,stroke:`currentColor`,strokeWidth:`1.6`,strokeLinecap:`round`,strokeLinejoin:`round`,\"aria-hidden\":`true`,children:(0,react_jsx_runtime.jsx)(`path`,{d:`M4 6l4 4 4-4`})})}"
)

_SIDEBAR_SCROLL_AREA_CSS_ANCHOR = (
    ".hHd-Xa_scrollArea{grid-template-columns:4px minmax(0, 1fr) calc(var(--dsh-sidebar-inline-padding) - 2px);"
    "min-height:0;margin-left:-4px;margin-right:calc(2px - var(--dsh-sidebar-inline-padding));flex:1;"
    "grid-template-rows:8px max-content 2px max-content;align-content:start;display:grid;overflow:hidden auto}"
)

_SIDEBAR_SCROLL_AREA_CSS_REPLACEMENT = (
    ".hHd-Xa_scrollArea{grid-template-columns:4px minmax(0, 1fr) calc(var(--dsh-sidebar-inline-padding) - 2px);"
    "min-height:0;margin-left:-4px;margin-right:calc(2px - var(--dsh-sidebar-inline-padding));flex:1;"
    "grid-template-rows:4px max-content 2px minmax(0, 1fr);align-content:stretch;display:grid;overflow:hidden}"
)

_SIDEBAR_MORE_MENU_CSS_ANCHOR = ".hHd-Xa_moreMenu{width:288px;max-width:calc(100vw - 24px)}"
_SIDEBAR_MORE_MENU_CSS_REPLACEMENT = ".hHd-Xa_moreMenu{width:300px;max-width:calc(100vw - 24px)}"

_SIDEBAR_CSS_ANCHOR = (
    ".hHd-Xa_panelList{flex-direction:column;flex:none;grid-area:2/2;gap:2px;margin-bottom:8px;display:flex}"
)

_SIDEBAR_CSS_REPLACEMENT = (
    ".hHd-Xa_panelList{flex-direction:column;flex:none;gap:2px;margin-bottom:4px;display:flex}"
    ".dsh-sora-nav-block{grid-area:2/2;display:flex;flex-direction:column;min-width:0}"
    "[data-windows-titlebar] .hHd-Xa_collapsed .dsh-sora-nav-block{display:none}"
    ".hHd-Xa_panelList.dsh-sora-capsule-bar{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) 26px;gap:4px;margin-bottom:8px;padding:0 3px;align-items:stretch;flex:none;min-width:0}"
    ".hHd-Xa_panelEntry.dsh-sora-capsule-entry{min-width:0;border-inline:0;display:flex}"
    ".hHd-Xa_panelRow.dsh-sora-capsule-btn{flex:1 1 0;width:auto;min-width:0;min-height:28px;height:28px;padding:0 8px;gap:6px;border-inline:0;"
    "border-radius:8px;justify-content:flex-start;align-items:center;font-size:12px;line-height:18px;"
    "border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.16));"
    "background:color-mix(in srgb,var(--dsw-alias-label-primary,#18181b) 3.5%,transparent);"
    "color:var(--dsw-alias-label-secondary,#52525b);transition:background-color 120ms ease,color 120ms ease,border-color 120ms ease}"
    ".hHd-Xa_panelRow.dsh-sora-capsule-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}"
    ".hHd-Xa_panelRow.dsh-sora-capsule-btn.dsh-sora-capsule-active{background:var(--dsw-specific-sidebar-nav-item-active,var(--dsw-alias-interactive-bg-hover));"
    "border-color:color-mix(in srgb,var(--dsw-alias-label-primary,#18181b) 18%,transparent);"
    "color:var(--dsw-alias-label-primary);font-weight:520}"
    ".dsh-sora-capsule-title{font-size:12px;line-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}"
    ".dsh-sora-more-anchor{grid-column:3;grid-row:1 / span 2;align-self:stretch;display:flex}"
    ".hHd-Xa_panelRow.dsh-sora-more-btn{width:26px;min-width:26px;height:100%;min-height:28px;padding:0;border-inline:0;border-radius:8px;"
    "justify-content:center;align-items:center;flex:none;color:var(--dsw-alias-label-secondary)}"
    ".hHd-Xa_panelRow.dsh-sora-more-btn:hover,.hHd-Xa_panelRow.dsh-sora-more-btn[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}"
    ".dsh-sora-nav-collapsed-row{display:flex;align-items:center;justify-content:space-between;gap:4px;margin-bottom:8px;padding:0 3px;min-width:0}"
    ".dsh-sora-nav-restore-btn{appearance:none;flex:1 1 0;min-width:0;height:26px;padding:0 8px;border-radius:7px;display:inline-flex;align-items:center;gap:5px;"
    "border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.16));"
    "background:color-mix(in srgb,var(--dsw-alias-label-primary,#18181b) 3%,transparent);"
    "color:var(--dsw-alias-label-secondary,#52525b);font-size:11.5px;line-height:16px;cursor:pointer;"
    "transition:background-color 120ms ease,color 120ms ease,border-color 120ms ease}"
    ".dsh-sora-nav-restore-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}"
    ".dsh-sora-nav-restore-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}"
    ".dsh-sora-nav-collapsed-row .dsh-sora-more-anchor{grid-column:auto;grid-row:auto;align-self:auto;display:inline-flex}"
    ".dsh-sora-nav-collapsed-row .hHd-Xa_panelRow.dsh-sora-more-btn{height:26px;min-height:26px}"
    ".hHd-Xa_collapsed .hHd-Xa_panelList.dsh-sora-capsule-bar{display:flex;flex-direction:column;grid-template-columns:none;padding:0;gap:12px;margin-bottom:12px}"
    ".hHd-Xa_collapsed .hHd-Xa_panelEntry.dsh-sora-capsule-entry{flex:none;width:auto}"
    ".hHd-Xa_collapsed .dsh-sora-more-anchor{grid-column:auto;grid-row:auto;align-self:auto;display:inline-flex}"
    ".hHd-Xa_collapsed .hHd-Xa_panelRow.dsh-sora-more-btn{width:36px;min-width:36px;height:36px;min-height:36px}"
    "@media (prefers-reduced-motion:reduce){.dsh-sora-capsule-btn,.dsh-sora-nav-restore-btn,.dsh-sora-more-btn{transition:none}}"
    "html[data-motion=off] .dsh-sora-capsule-btn,html[data-motion=off] .dsh-sora-nav-restore-btn,"
    "html[data-motion=off] .dsh-sora-more-btn{transition:none !important;animation:none !important}"
)

_SIDEBAR_PANEL_ROW_ANCHOR = (
    "function PanelRow({id,label,wide,unpinLabel,unpinTooltip,canUnpin,usePanelInfo,selectPanel,setPinned,"
    "trackEntryClick,renderFactorySlot}){const active=usePanelInfo(info=>info.activePanelId===id);"
    "return(0,react_jsx_runtime.jsxs)(`div`,{className:clsx(SidebarRoot_module_css_default.panelEntry,"
    "wide&&SidebarRoot_module_css_default.panelEntryWide,active&&SidebarRoot_module_css_default.panelEntryActive),"
    "children:[(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip,{label,delayMs:500,disabled:wide,"
    "children:(0,react_jsx_runtime.jsxs)(`button`,{type:`button`,className:SidebarRoot_module_css_default.panelRow,"
    "\"aria-label\":label,\"aria-current\":active?`page`:void 0,onClick:()=>{const entry=officialEntry(id);"
    "if(entry!==void 0)trackEntryClick({menu_name:entry,position:`sidebar`});selectPanel(id)},children:["
    "(0,react_jsx_runtime.jsx)(`span`,{className:SidebarRoot_module_css_default.panelGlyph,\"aria-hidden\":`true`,"
    "children:renderFactorySlot(`sidebar.panel.icon`,{id,size:wide?16:18,active})}),wide&&(0,react_jsx_runtime.jsx)(`span`,"
    "{className:clsx(SidebarRoot_module_css_default.panelTitle,SidebarRoot_module_css_default.wide),children:label})]})}),"
    "wide&&canUnpin&&(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip,{label:unpinTooltip,"
    "side:`bottom`,align:`end`,delayMs:500,portal:true,children:(0,react_jsx_runtime.jsx)(`button`,{type:`button`,"
    "className:SidebarRoot_module_css_default.panelUnpin,\"aria-label\":unpinLabel,onClick:event=>{"
    "(0,_deepseek_ai_dsh_client_ui_primitives.focusWithoutRing)(event.currentTarget.closest(`nav`).querySelector(`button[aria-haspopup=\"menu\"]`));"
    "setPinned(id,false)},children:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconPinFillRegular,{size:14})})})]})}"
)

_SIDEBAR_PANEL_ROW_REPLACEMENT = (
    "function PanelRow({id,label,wide,unpinLabel,unpinTooltip,canUnpin,usePanelInfo,selectPanel,setPinned,"
    "trackEntryClick,renderFactorySlot}){const active=usePanelInfo(info=>info.activePanelId===id);"
    "return(0,react_jsx_runtime.jsx)(`div`,{className:clsx(SidebarRoot_module_css_default.panelEntry,"
    "wide&&`dsh-sora-capsule-entry`,!wide&&active&&SidebarRoot_module_css_default.panelEntryActive),"
    "children:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip,{label,delayMs:400,"
    "children:(0,react_jsx_runtime.jsxs)(`button`,{type:`button`,"
    "className:clsx(SidebarRoot_module_css_default.panelRow,wide&&`dsh-sora-capsule-btn`,wide&&active&&`dsh-sora-capsule-active`),"
    "\"data-sidebar-panel-capsule\":id,\"aria-label\":label,title:label,\"aria-current\":active?`page`:void 0,"
    "onContextMenu:wide&&canUnpin?event=>{event.preventDefault();event.stopPropagation();setPinned(id,false)}:void 0,"
    "onClick:()=>{const entry=officialEntry(id);"
    "if(entry!==void 0)trackEntryClick({menu_name:entry,position:`sidebar`});selectPanel(id)},children:["
    "(0,react_jsx_runtime.jsx)(`span`,{className:SidebarRoot_module_css_default.panelGlyph,\"aria-hidden\":`true`,"
    "children:renderFactorySlot(`sidebar.panel.icon`,{id,size:wide?14:18,active})}),wide&&(0,react_jsx_runtime.jsx)(`span`,"
    "{className:`dsh-sora-capsule-title`,children:label})]})})})}"
)

_SIDEBAR_PANEL_MORE_ANCHOR = (
    "function PanelMoreMenu({wide,label,entries,onOpen,onPinnedChange,trackEntryClick,renderSlot}){"
    "const[open,setOpen]=(0,react.useState)(false);const onDismiss=()=>{setOpen(false)};"
    "return(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Menu,{open,onClose:onDismiss,portal:true,autoFocus:true,"
    "className:SidebarRoot_module_css_default.moreAnchor,listClassName:SidebarRoot_module_css_default.moreMenu,"
    "anchor:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip,{label,delayMs:500,disabled:wide,"
    "children:(0,react_jsx_runtime.jsxs)(`button`,{type:`button`,className:SidebarRoot_module_css_default.panelRow,"
    "\"aria-label\":label,\"aria-haspopup\":`menu`,\"aria-expanded\":open,onClick:()=>{trackEntryClick({menu_name:`more`,position:`sidebar`});"
    "setOpen(value=>!value)},children:[(0,react_jsx_runtime.jsx)(`span`,{className:SidebarRoot_module_css_default.panelGlyph,"
    "\"aria-hidden\":`true`,children:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconAppsAddOutlineRegular,{size:wide?16:18})}),"
    "wide&&(0,react_jsx_runtime.jsx)(`span`,{className:clsx(SidebarRoot_module_css_default.panelTitle,SidebarRoot_module_css_default.wide),"
    "children:label})]})}),children:renderSlot(`sidebar.panellist.actions`,{entries,onOpen,onPinnedChange,onDismiss})})}"
)

_SIDEBAR_PANEL_MORE_REPLACEMENT = (
    "function PanelMoreMenu({wide,label,entries,onOpen,onPinnedChange,trackEntryClick,renderSlot,onToggleNavCollapsed,toggleNavLabel}){"
    "const[open,setOpen]=(0,react.useState)(false);const onDismiss=()=>{setOpen(false)};"
    "const navToggleItem=wide&&onToggleNavCollapsed&&toggleNavLabel?"
    "(_deepseek_ai_dsh_client_ui_primitives.MenuItemButton?"
    "(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.MenuItemButton,{separatorBefore:true,\"data-sidebar-nav-toggle-item\":`true`,"
    "onSelect:()=>{onDismiss();onToggleNavCollapsed()},children:toggleNavLabel}):"
    "(0,react_jsx_runtime.jsx)(`button`,{type:`button`,role:`menuitem`,\"data-sidebar-nav-toggle-item\":`true`,"
    "onClick:()=>{onDismiss();onToggleNavCollapsed()},children:toggleNavLabel})):null;"
    "return(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Menu,{open,onClose:onDismiss,portal:true,autoFocus:true,"
    "className:wide?`dsh-sora-more-anchor`:SidebarRoot_module_css_default.moreAnchor,listClassName:SidebarRoot_module_css_default.moreMenu,"
    "anchor:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip,{label,delayMs:400,"
    "children:(0,react_jsx_runtime.jsx)(`button`,{type:`button`,"
    "className:clsx(SidebarRoot_module_css_default.panelRow,wide&&`dsh-sora-more-btn`),"
    "\"data-sidebar-more-trigger\":`true`,\"aria-label\":label,title:label,\"aria-haspopup\":`menu`,\"aria-expanded\":open,"
    "onClick:()=>{trackEntryClick({menu_name:`more`,position:`sidebar`});setOpen(value=>!value)},"
    "children:(0,react_jsx_runtime.jsx)(`span`,{className:SidebarRoot_module_css_default.panelGlyph,\"aria-hidden\":`true`,"
    "children:wide?(0,react_jsx_runtime.jsx)(MoreDotsIcon,{}):(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconAppsAddOutlineRegular,{size:18})})})}),"
    "children:[renderSlot(`sidebar.panellist.actions`,{entries,onOpen,onPinnedChange,onDismiss}),navToggleItem]})}"
)

_SIDEBAR_ROOT_PROPS_ANCHOR = (
    "function SidebarRoot({collapsed,width,drawer,startSession,toggleSidebar,selectPanel,setPinned,"
    "trackEntryClick,useRemoteAccess,usePanels,useEntryPins,useEntryActions,useShortcuts,usePanelInfo,"
    "t,renderSlot,renderFactorySlot}){const panels=usePanels(snapshot=>snapshot);const unpinned=useEntryPins(ids=>ids);"
)

_SIDEBAR_ROOT_PROPS_REPLACEMENT = (
    "function SidebarRoot({collapsed,width,drawer,startSession,toggleSidebar,selectPanel,setPinned,setNavCollapsed,"
    "trackEntryClick,useRemoteAccess,usePanels,useEntryPins,usePanelPrefs,useEntryActions,useShortcuts,usePanelInfo,"
    "t,renderSlot,renderFactorySlot}){const panels=usePanels(snapshot=>snapshot);const unpinned=useEntryPins(ids=>ids);"
    "const panelPrefs=usePanelPrefs?usePanelPrefs(snapshot=>snapshot):{unpinned,order:[],navCollapsed:false};"
    "const orderedPanels=(0,react.useMemo)(()=>sortSidebarPanels(panels,panelPrefs.order),[panels,panelPrefs.order]);"
    "const visiblePinnedIds=(0,react.useMemo)(()=>computeVisiblePinnedIds(orderedPanels,panelPrefs.unpinned),[orderedPanels,panelPrefs.unpinned]);"
    "const visiblePinnedSet=(0,react.useMemo)(()=>new Set(visiblePinnedIds),[visiblePinnedIds]);"
    "const navCollapsed=Boolean(panelPrefs.navCollapsed);"
    "const toggleNavCollapsed=()=>{const svc=globalThis.__DSH_SORA_SIDEBAR_PREFS__;"
    "if(svc&&typeof svc.setNavCollapsed===`function`)svc.setNavCollapsed(!navCollapsed);"
    "else if(setNavCollapsed)setNavCollapsed(!navCollapsed)};"
)

_SIDEBAR_WIDE_ANCHOR = "const wide=drawer||(windowsTitlebar?!collapsed:!collapsed||!settled);"

_SIDEBAR_NAV_RENDER_ANCHOR = (
    "panels.length>0&&(0,react_jsx_runtime.jsxs)(`nav`,{className:SidebarRoot_module_css_default.panelList,"
    "\"aria-label\":t(`panels.label`),children:[panels.filter(({id})=>id===`plugins`||!hasEntryActions||!unpinned.includes(id))"
    ".map(({id,label})=>(0,react_jsx_runtime.jsx)(PanelRow,{id,label,wide,unpinLabel:t(`panels.unpin`,{name:label}),"
    "unpinTooltip:t(`panels.unpinTooltip`),canUnpin:hasEntryActions&&id!==`plugins`,setPinned,usePanelInfo,selectPanel,"
    "trackEntryClick,renderFactorySlot},id)),hasEntryActions&&(0,react_jsx_runtime.jsx)(PanelMoreMenu,{wide,"
    "label:t(`panels.more`),entries:panels.filter(({id})=>id!==`plugins`).map(({id,label})=>({id,label,"
    "pinned:!unpinned.includes(id),active:id===activePanelId})),onOpen:id=>{const entry=officialEntry(id);"
    "if(entry!==void 0)trackEntryClick({menu_name:entry,position:`sidebar_more`});"
    "const panel=panels.find(candidate=>candidate.id===id);if(panel!==void 0)selectPanel(panel.id)},"
    "onPinnedChange:setPinned,trackEntryClick,renderSlot})]})"
)

_SIDEBAR_NAV_RENDER_REPLACEMENT = (
    "orderedPanels.length>0&&(0,react_jsx_runtime.jsx)(`div`,{className:`dsh-sora-nav-block`,"
    "\"data-sidebar-nav-collapsed\":wide&&navCollapsed?`true`:`false`,"
    "children:wide&&navCollapsed?(0,react_jsx_runtime.jsxs)(`div`,{className:`dsh-sora-nav-collapsed-row`,"
    "\"data-sidebar-nav-collapsed-row\":`true`,children:["
    "(0,react_jsx_runtime.jsxs)(`button`,{type:`button`,className:`dsh-sora-nav-restore-btn`,"
    "\"data-sidebar-nav-expand\":`true`,\"aria-label\":t(`panels.navExpand`),title:t(`panels.navExpand`),"
    "onClick:toggleNavCollapsed,children:[(0,react_jsx_runtime.jsx)(NavExpandIcon,{}),"
    "(0,react_jsx_runtime.jsx)(`span`,{className:`dsh-sora-capsule-title`,children:t(`panels.navExpand`)})]}),"
    "hasEntryActions&&(0,react_jsx_runtime.jsx)(PanelMoreMenu,{wide,label:t(`panels.more`),"
    "entries:orderedPanels.map(({id,label})=>({id,label,pinned:visiblePinnedSet.has(id),active:id===activePanelId})),"
    "onOpen:id=>{const entry=officialEntry(id);if(entry!==void 0)trackEntryClick({menu_name:entry,position:`sidebar_more`});"
    "const panel=orderedPanels.find(candidate=>candidate.id===id);if(panel!==void 0)selectPanel(panel.id)},"
    "onPinnedChange:setPinned,trackEntryClick,renderSlot,onToggleNavCollapsed:toggleNavCollapsed,"
    "toggleNavLabel:t(`panels.navExpand`)})]}):"
    "(0,react_jsx_runtime.jsxs)(`nav`,{className:clsx(SidebarRoot_module_css_default.panelList,`dsh-sora-capsule-bar`),"
    "\"data-sidebar-capsule-bar\":`true`,\"aria-label\":t(`panels.label`),children:["
    "orderedPanels.filter(({id})=>visiblePinnedSet.has(id)).map(({id,label})=>"
    "(0,react_jsx_runtime.jsx)(PanelRow,{id,label,wide,unpinLabel:t(`panels.unpin`,{name:label}),"
    "unpinTooltip:t(`panels.unpinTooltip`),canUnpin:hasEntryActions,setPinned,usePanelInfo,selectPanel,"
    "trackEntryClick,renderFactorySlot},id)),hasEntryActions&&(0,react_jsx_runtime.jsx)(PanelMoreMenu,{wide,"
    "label:t(`panels.more`),entries:orderedPanels.map(({id,label})=>({id,label,pinned:visiblePinnedSet.has(id),"
    "active:id===activePanelId})),onOpen:id=>{const entry=officialEntry(id);"
    "if(entry!==void 0)trackEntryClick({menu_name:entry,position:`sidebar_more`});"
    "const panel=orderedPanels.find(candidate=>candidate.id===id);if(panel!==void 0)selectPanel(panel.id)},"
    "onPinnedChange:setPinned,trackEntryClick,renderSlot,onToggleNavCollapsed:toggleNavCollapsed,"
    "toggleNavLabel:t(`panels.navCollapse`)})]})})"
)

_SIDEBAR_ZH_LOCALE_ANCHOR = '"panels.more":`更多`,'
_SIDEBAR_ZH_LOCALE_REPLACEMENT = (
    '"panels.more":`更多`,"panels.navCollapse":`收起快捷入口`,"panels.navExpand":`展开快捷入口`,'
)
_SIDEBAR_EN_LOCALE_ANCHOR = '"panels.more":`More`,'
_SIDEBAR_EN_LOCALE_REPLACEMENT = (
    '"panels.more":`More`,"panels.navCollapse":`Hide quick links`,"panels.navExpand":`Show quick links`,'
)

_SIDEBAR_APPLY_ANCHOR = (
    "const panelPins=createPanelPins();"
    "const entryActions={getSnapshot:()=>ctx.slots.entriesOfSlot(`sidebar.panellist.actions`).length>0,"
    "subscribe:listener=>ctx.slots.subscribe(`sidebar.panellist.actions`,listener)};"
    "const injectProps=()=>({startSession:workspaceId=>{workspaceNavigation.startSession(workspaceId)},"
    "toggleSidebar:()=>{ctx.layout.toggleSidebar()},selectPanel:id=>{ctx.layout.selectPanel(id)},"
    "setPinned:panelPins.setPinned,trackEntryClick:attributes=>{ctx.get(`productAnalytics`)?.track(`sidebar_menu_click`,attributes)},"
    "hooks:{panels,shortcuts:ctx.shortcuts.catalog,entryPins:panelPins.unpinned,entryActions}});"
)

_SIDEBAR_APPLY_REPLACEMENT = (
    "const panelPins=createPanelPins(()=>panels.getSnapshot());"
    "ctx.effect(()=>panelPins.attachStorageListener(),`ui-sidebar: panel prefs storage sync`);"
    "const sidebarPanelPrefsService={"
    "maxPinned:MAX_PINNED_PANELS,"
    "getSnapshot:()=>panelPins.prefsStore.getSnapshot(),"
    "subscribe:listener=>panelPins.prefsStore.subscribe(listener),"
    "getPanels:()=>panels.getSnapshot(),"
    "subscribePanels:listener=>panels.subscribe(listener),"
    "getVisiblePinnedIds:()=>panelPins.getVisiblePinnedIds(),"
    "setPinned:(id,pinned)=>{panelPins.setPinned(id,pinned)},"
    "setOrder:order=>{panelPins.setOrder(order)},"
    "setNavCollapsed:collapsed=>{panelPins.setNavCollapsed(collapsed)},"
    "reset:()=>{panelPins.reset()}};"
    "ctx.effect(()=>{const prevGlobal=globalThis.__DSH_SORA_SIDEBAR_PREFS__;"
    "globalThis.__DSH_SORA_SIDEBAR_PREFS__=sidebarPanelPrefsService;"
    "let disposeProvided;"
    "if(typeof ctx.provide===`function`){disposeProvided=ctx.provide(`sidebarPanelPrefs`,sidebarPanelPrefsService)}"
    "else if(ctx.reflect&&typeof ctx.reflect.provide===`function`){disposeProvided=ctx.reflect.provide(`sidebarPanelPrefs`,sidebarPanelPrefsService)}"
    "return()=>{if(typeof disposeProvided===`function`)disposeProvided();"
    "if(globalThis.__DSH_SORA_SIDEBAR_PREFS__===sidebarPanelPrefsService){"
    "if(prevGlobal===void 0)delete globalThis.__DSH_SORA_SIDEBAR_PREFS__;"
    "else globalThis.__DSH_SORA_SIDEBAR_PREFS__=prevGlobal}}},`ui-sidebar: panel prefs service`);"
    "const entryActions={getSnapshot:()=>ctx.slots.entriesOfSlot(`sidebar.panellist.actions`).length>0,"
    "subscribe:listener=>ctx.slots.subscribe(`sidebar.panellist.actions`,listener)};"
    "const injectProps=()=>({startSession:workspaceId=>{workspaceNavigation.startSession(workspaceId)},"
    "toggleSidebar:()=>{ctx.layout.toggleSidebar()},selectPanel:id=>{ctx.layout.selectPanel(id)},"
    "setPinned:panelPins.setPinned,setNavCollapsed:panelPins.setNavCollapsed,"
    "trackEntryClick:attributes=>{ctx.get(`productAnalytics`)?.track(`sidebar_menu_click`,attributes)},"
    "hooks:{panels,shortcuts:ctx.shortcuts.catalog,entryPins:panelPins.unpinned,panelPrefs:panelPins.prefsStore,entryActions}});"
)


def patch_sidebar_panel_prefs(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-client-ui-sidebar/lib/client.js`:
      1. Persist `{ unpinned, order, navCollapsed }` in `localStorage` under
         `dsh-sora.sidebar-panels.v1` with cross-tab `storage` sync.
      2. Render top navigation as a clean 2x2 CSS Grid capsule bar (max 4 visible
         pinned capsules + right-column spanning `⋯` trigger with `26px` width,
         `300px` MoreMenu popover, and crisp `margin-bottom: 8px` whitespace —
         no arched WhisperChevronDivider).
      3. Move collapse/expand quick links toggle into `PanelMoreMenu` (`⋯`) and
         keep a lightweight one-click restore row + `⋯` trigger visible whenever
         collapsed so the user is never locked out.
      4. Enforce FIFO replace-last eviction when pinning a new entry while 4 slots
         are already full (original 4th slot returns to `MoreMenu`).
      5. Upgrade `.hHd-Xa_scrollArea` to `minmax(0, 1fr)` for the workspace region
         so T3 dual-scroll + bottom fixed dock sits cleanly above the host footer.
      6. Expose `sidebarPanelPrefs` (`getVisiblePinnedIds`, `maxPinned: 4`, etc.)
         via `ctx.provide` / `ctx.reflect.provide` and `globalThis.__DSH_SORA_SIDEBAR_PREFS__`.

    Idempotent; raises FileNotFoundError if `lib/client.js` is missing and
    RuntimeError if any upstream anchor is absent or legacy/corrupted markers exist.
    """
    client_js = pkg_dir / "lib" / "client.js"
    if not client_js.is_file():
        raise FileNotFoundError(f"Expected dsh-client-ui-sidebar client bundle missing: {client_js}")

    raw = client_js.read_text(encoding="utf-8")
    for legacy_marker in (
        "/* dsh-sora-sidebar-panel-prefs-v4 */",
        "/* dsh-sora-sidebar-panel-prefs-v3 */",
        "/* dsh-sora-sidebar-panel-prefs-v2 */",
        "/* dsh-sora-sidebar-panel-prefs */",
    ):
        if legacy_marker in raw:
            raise RuntimeError(
                f"Stale pre-patched dsh-client-ui-sidebar runtime detected ({legacy_marker}) in {client_js}; "
                "rebuild or reinstall a clean upstream @deepseek-ai/dsh-client-ui-sidebar runtime before applying "
                f"{_SIDEBAR_PANEL_PREFS_MARKER}."
            )

    if _check_idempotent_marker(
        raw,
        _SIDEBAR_PANEL_PREFS_MARKER,
        str(client_js),
        required_snippets=(
            "MAX_PINNED_PANELS=4",
            "computeVisiblePinnedIds",
            "width:300px",
            "dsh-sora-capsule-bar",
            "margin-bottom:8px",
            "grid-template-columns:minmax(0,1fr) minmax(0,1fr) 26px",
            "grid-column:3;grid-row:1 / span 2",
            "dsh-sora-nav-collapsed-row",
            "data-sidebar-nav-toggle-item",
            "getVisiblePinnedIds",
            "__DSH_SORA_SIDEBAR_PREFS__",
            "dsh-sora.sidebar-panels.v1",
        ),
    ):
        return {"clientJsPatched": False}

    replacements: tuple[tuple[str, str, str], ...] = (
        ("panel-pins-store", _SIDEBAR_PANEL_PINS_ANCHOR, _SIDEBAR_PANEL_PINS_REPLACEMENT),
        ("sidebar-scroll-area-css", _SIDEBAR_SCROLL_AREA_CSS_ANCHOR, _SIDEBAR_SCROLL_AREA_CSS_REPLACEMENT),
        ("sidebar-more-menu-css", _SIDEBAR_MORE_MENU_CSS_ANCHOR, _SIDEBAR_MORE_MENU_CSS_REPLACEMENT),
        ("sidebar-collapse-css", _SIDEBAR_CSS_ANCHOR, _SIDEBAR_CSS_REPLACEMENT),
        ("sidebar-panel-row", _SIDEBAR_PANEL_ROW_ANCHOR, _SIDEBAR_PANEL_ROW_REPLACEMENT),
        ("sidebar-panel-more", _SIDEBAR_PANEL_MORE_ANCHOR, _SIDEBAR_PANEL_MORE_REPLACEMENT),
        ("sidebar-root-props", _SIDEBAR_ROOT_PROPS_ANCHOR, _SIDEBAR_ROOT_PROPS_REPLACEMENT),
        ("sidebar-nav-render", _SIDEBAR_NAV_RENDER_ANCHOR, _SIDEBAR_NAV_RENDER_REPLACEMENT),
        ("sidebar-zh-locale", _SIDEBAR_ZH_LOCALE_ANCHOR, _SIDEBAR_ZH_LOCALE_REPLACEMENT),
        ("sidebar-en-locale", _SIDEBAR_EN_LOCALE_ANCHOR, _SIDEBAR_EN_LOCALE_REPLACEMENT),
        ("sidebar-apply-service", _SIDEBAR_APPLY_ANCHOR, _SIDEBAR_APPLY_REPLACEMENT),
    )

    patched = raw
    for label, old, new in replacements:
        occurrences = patched.count(old)
        if occurrences != 1:
            raise RuntimeError(
                f"Failed to patch dsh-client-ui-sidebar lib/client.js ({client_js}): "
                f"expected 1 {label} anchor match, found {occurrences}"
            )
        patched = patched.replace(old, new, 1)

    client_js.write_text(patched, encoding="utf-8")
    return {"clientJsPatched": True}


_ENTRY_CUSTOM_LEGACY_MARKER = "/* dsh-sora-entry-customization-visible-pin */"
_ENTRY_CUSTOM_MARKER = "/* dsh-sora-entry-customization-visible-pin-v2 */"

_ENTRY_CUSTOM_CSS_ANCHOR = (
    ".T3y5qq_sidebarEntry .T3y5qq_activeMark{opacity:0;pointer-events:none;position:absolute;top:50%;right:9px;transform:translateY(-50%)}"
)
_ENTRY_CUSTOM_CSS_REPLACEMENT = (
    ".T3y5qq_sidebarEntry .T3y5qq_activeMark{opacity:0;pointer-events:none;position:absolute;top:50%;right:32px;transform:translateY(-50%)}"
    "html[data-motion=off] .T3y5qq_pinAnchor{transition:none !important}"
)

_ENTRY_CUSTOM_HOVER_CSS_ANCHOR = ".T3y5qq_pinAnchor{opacity:0}"
_ENTRY_CUSTOM_HOVER_CSS_REPLACEMENT = (
    ".T3y5qq_pinAnchor{opacity:.45;transition:opacity 140ms ease}.T3y5qq_pinAnchor:focus-within{opacity:1}"
)

_ENTRY_CUSTOM_FILTER_ANCHOR = (
    "const moreEntries=region===`sidebar`?entries.filter(entry=>!entry.pinned):region===`conversation`?entries:[];"
)
_ENTRY_CUSTOM_FILTER_REPLACEMENT = (
    f"{_ENTRY_CUSTOM_MARKER}"
    "const visiblePinnedList=region===`sidebar`&&typeof globalThis.__DSH_SORA_SIDEBAR_PREFS__?.getVisiblePinnedIds===`function`"
    "?globalThis.__DSH_SORA_SIDEBAR_PREFS__.getVisiblePinnedIds():null;"
    "const visiblePinnedSet=Array.isArray(visiblePinnedList)?new Set(visiblePinnedList):null;"
    "const moreEntries=region===`sidebar`?entries.filter(entry=>visiblePinnedSet!==null?!visiblePinnedSet.has(entry.id):!entry.pinned):"
    "region===`conversation`?entries:[];"
)

_ENTRY_CUSTOM_ROW_ANCHOR = (
    "moreEntries.map(entry=>(0,react_jsx_runtime.jsxs)(`div`,{"
    "className:region===`sidebar`?EntryMenu_module_css_default.sidebarEntry:void 0,"
    "children:[(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.MenuItemButton,"
)
_ENTRY_CUSTOM_ROW_REPLACEMENT = (
    "moreEntries.map(entry=>(0,react_jsx_runtime.jsxs)(`div`,{"
    "className:region===`sidebar`?EntryMenu_module_css_default.sidebarEntry:void 0,"
    "onContextMenu:region===`sidebar`?event=>{event.preventDefault();event.stopPropagation();onDismiss();onPinnedChange(entry.id,!entry.pinned)}:void 0,"
    "children:[(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.MenuItemButton,"
)

_ENTRY_CUSTOM_PIN_BTN_ANCHOR = (
    'className:EntryMenu_module_css_default.pinButton,"aria-label":t(`pin`,{name:entry.label}),'
    "onClick:()=>{onDismiss();onPinnedChange(entry.id,true)},"
)
_ENTRY_CUSTOM_PIN_BTN_REPLACEMENT = (
    'className:EntryMenu_module_css_default.pinButton,"aria-label":t(`pin`,{name:entry.label}),'
    "title:t(`pinTooltip`),onClick:()=>{onDismiss();onPinnedChange(entry.id,true)},"
)

_ENTRY_CUSTOM_CREATE_PLUGIN_ANCHOR = (
    ",(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.MenuItemButton,"
    "{icon:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconPlusOutlineRegular,{size:16}),"
    "separatorBefore:!browsable&&moreEntries.length>0,onSelect:()=>{onDismiss();createPlugin()},children:t(`create`)})"
)
_ENTRY_CUSTOM_CREATE_PLUGIN_REPLACEMENT = ",null"

_ENTRY_CUSTOM_EN_ANCHOR = '"pinTooltip":`Pin to left sidebar`,'
_ENTRY_CUSTOM_EN_REPLACEMENT = '"pinTooltip":`Pin to sidebar`,'
_ENTRY_CUSTOM_ZH_ANCHOR = '"pinTooltip":`固定到左侧栏`,'
_ENTRY_CUSTOM_ZH_REPLACEMENT = '"pinTooltip":`置顶到左侧栏`,'


def patch_entry_customization_visible_pin(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-client-ui-entry-customization/lib/client.js`:
      1. Synchronize sidebar `moreEntries` filtering with the shared `visiblePinnedIds`
         set from `__DSH_SORA_SIDEBAR_PREFS__` (falling back to `!entry.pinned`) so
         overflowing 5th+ entries are guaranteed to appear in `MoreMenu`.
      2. Hide the online-guiding `createPlugin` menu item in offline builds while
         keeping `browsePlugins`, right-click pin/unpin, and keyboard traversal intact.
      3. Keep `.pinAnchor` visibly discoverable at `opacity: 0.45` (brightening to
         `1` on hover/focus-within) with native `title` and `html[data-motion=off]` support.

    Idempotent; raises FileNotFoundError if `lib/client.js` is missing and
    RuntimeError if any upstream anchor is absent or legacy/corrupted markers exist.
    """
    client_js = pkg_dir / "lib" / "client.js"
    if not client_js.is_file():
        raise FileNotFoundError(
            f"Expected dsh-client-ui-entry-customization client bundle missing: {client_js}"
        )

    raw = client_js.read_text(encoding="utf-8")
    if _ENTRY_CUSTOM_LEGACY_MARKER in raw:
        raise RuntimeError(
            f"Stale pre-patched dsh-client-ui-entry-customization runtime detected ({_ENTRY_CUSTOM_LEGACY_MARKER}) "
            f"in {client_js}; reinstall clean upstream package before applying {_ENTRY_CUSTOM_MARKER}."
        )

    if _check_idempotent_marker(
        raw,
        _ENTRY_CUSTOM_MARKER,
        str(client_js),
        required_snippets=(
            "getVisiblePinnedIds",
            "visiblePinnedSet",
            "onContextMenu:region===`sidebar`",
            "title:t(`pinTooltip`)",
            "html[data-motion=off] .T3y5qq_pinAnchor",
        ),
    ):
        return {"clientJsPatched": False}

    replacements: tuple[tuple[str, str, str], ...] = (
        ("active-mark-offset", _ENTRY_CUSTOM_CSS_ANCHOR, _ENTRY_CUSTOM_CSS_REPLACEMENT),
        ("visible-pin-css", _ENTRY_CUSTOM_HOVER_CSS_ANCHOR, _ENTRY_CUSTOM_HOVER_CSS_REPLACEMENT),
        ("visible-pinned-filter", _ENTRY_CUSTOM_FILTER_ANCHOR, _ENTRY_CUSTOM_FILTER_REPLACEMENT),
        ("row-context-menu", _ENTRY_CUSTOM_ROW_ANCHOR, _ENTRY_CUSTOM_ROW_REPLACEMENT),
        ("pin-button-title", _ENTRY_CUSTOM_PIN_BTN_ANCHOR, _ENTRY_CUSTOM_PIN_BTN_REPLACEMENT),
        ("hide-create-plugin", _ENTRY_CUSTOM_CREATE_PLUGIN_ANCHOR, _ENTRY_CUSTOM_CREATE_PLUGIN_REPLACEMENT),
        ("en-pin-tooltip", _ENTRY_CUSTOM_EN_ANCHOR, _ENTRY_CUSTOM_EN_REPLACEMENT),
        ("zh-pin-tooltip", _ENTRY_CUSTOM_ZH_ANCHOR, _ENTRY_CUSTOM_ZH_REPLACEMENT),
    )

    patched = raw
    for label, old, new in replacements:
        occ = patched.count(old)
        if occ != 1:
            raise RuntimeError(
                f"Failed to patch dsh-client-ui-entry-customization lib/client.js ({client_js}): "
                f"expected 1 {label} anchor match, found {occ}"
            )
        patched = patched.replace(old, new, 1)

    client_js.write_text(patched, encoding="utf-8")
    return {"clientJsPatched": True}


_LAYOUT_THREE_COL_MARKER = "/* dsh-sora-layout-three-col-360-v1 */"

_LAYOUT_CONSTANTS_ANCHOR = "const RIGHTBAR_MAX_RATIO=.7;const RIGHTBAR_DEFAULT_RATIO=.45;"
_LAYOUT_CONSTANTS_REPLACEMENT = (
    f"{_LAYOUT_THREE_COL_MARKER}"
    "const SIDEBAR_DEFAULT_WIDTH=272;const RIGHTBAR_DEFAULT_WIDTH=360;"
    "const RIGHTBAR_MAX_RATIO=.7;const RIGHTBAR_DEFAULT_RATIO=.45;"
)

_LAYOUT_REDUCED_MOTION_ANCHOR = (
    "@media (prefers-reduced-motion:reduce){.pI_x6G_frame[data-animating]{transition:none}}"
)
_LAYOUT_REDUCED_MOTION_REPLACEMENT = (
    "@media (prefers-reduced-motion:reduce){.pI_x6G_frame[data-animating]{transition:none}}"
    "html[data-motion=off] .pI_x6G_frame[data-animating],"
    "html[data-motion=off] .pI_x6G_frame[data-animating] .pI_x6G_handle,"
    "html[data-motion=off] .pI_x6G_frame[data-sidebar-drawer] .pI_x6G_sidebarCol,"
    "html[data-motion=off] .pI_x6G_drawerMask{transition:none !important}"
)

_LAYOUT_PREFS_ANCHOR = (
    "const sidebarPreference=sidebarCollapsed?0:layoutInfo.sidebar===0?280:layoutInfo.sidebar;"
    "const rightbarPreference=layoutInfo.rightbar??viewport*.45;"
)
_LAYOUT_PREFS_REPLACEMENT = (
    "const sidebarPreference=sidebarCollapsed?0:layoutInfo.sidebar===0?SIDEBAR_DEFAULT_WIDTH:layoutInfo.sidebar;"
    "const rightbarPreference=layoutInfo.rightbar??RIGHTBAR_DEFAULT_WIDTH;"
)

_LAYOUT_DRAWER_WIDTH_ANCHOR = (
    "const sidebarWidth=drawer?Math.min(layoutInfo.sidebar||280,Math.max(0,viewport-48)):cols.sidebar;"
)
_LAYOUT_DRAWER_WIDTH_REPLACEMENT = (
    "const sidebarWidth=drawer?Math.min(layoutInfo.sidebar||SIDEBAR_DEFAULT_WIDTH,Math.max(0,viewport-48)):cols.sidebar;"
)

_LAYOUT_RIGHTBAR_HANDLE_ANCHOR = (
    "layoutInfo.rightbarShown&&!layoutInfo.rightbarFullscreen&&normal.rightbar>0&&(0,react_jsx_runtime.jsx)(DragHandle,{side:`rightbar`"
)
_LAYOUT_RIGHTBAR_HANDLE_REPLACEMENT = (
    "layoutInfo.rightbarShown&&layoutInfo.rightbarTrack&&!layoutInfo.rightbarFullscreen&&normal.rightbar>0&&(0,react_jsx_runtime.jsx)(DragHandle,{side:`rightbar`"
)

_LAYOUT_STORE_INIT_ANCHOR = "layoutInfo:{sidebar:280,viewportWidth:window.innerWidth"
_LAYOUT_STORE_INIT_REPLACEMENT = "layoutInfo:{sidebar:SIDEBAR_DEFAULT_WIDTH,viewportWidth:window.innerWidth"

_LAYOUT_STORE_TOGGLE_ANCHOR = "else d.layoutInfo.sidebar=d.layoutInfo.sidebar===0?280:0"
_LAYOUT_STORE_TOGGLE_REPLACEMENT = "else d.layoutInfo.sidebar=d.layoutInfo.sidebar===0?SIDEBAR_DEFAULT_WIDTH:0"

_LAYOUT_STORE_OPEN_ANCHOR = (
    "d.layoutInfo.rightbar??=Math.max(300,Math.round(d.layoutInfo.viewportWidth*RIGHTBAR_DEFAULT_RATIO));"
)
_LAYOUT_STORE_OPEN_REPLACEMENT = (
    "d.layoutInfo.rightbar??=clampWidth(RIGHTBAR_DEFAULT_WIDTH,RIGHTBAR_MIN,Math.max(RIGHTBAR_MIN,d.layoutInfo.viewportWidth*RIGHTBAR_MAX_RATIO));"
)


def patch_layout_three_column_360px(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-client-ui-layout/lib/client.js`:
      1. Change default left sidebar width from `280` to `272`.
      2. Change default rightbar width from `viewport * 0.45` to fixed `360px`
         (clamped to `[300, viewport * 0.7]`), preserving user manual drag-resize
         and narrow-screen clamping.
      3. Gate rightbar `DragHandle` on `layoutInfo.rightbarTrack` so narrow
         `<1100px` edge-overlay mode (`track: false`) never leaves a dangling
         grid divider handle over center content.
      4. Honor `html[data-motion=off]` with zero layout transitions.

    Idempotent; raises FileNotFoundError if `lib/client.js` is missing and
    RuntimeError if any anchor is missing or corrupted.
    """
    client_js = pkg_dir / "lib" / "client.js"
    if not client_js.is_file():
        raise FileNotFoundError(f"Expected dsh-client-ui-layout client bundle missing: {client_js}")

    raw = client_js.read_text(encoding="utf-8")
    if _check_idempotent_marker(
        raw,
        _LAYOUT_THREE_COL_MARKER,
        str(client_js),
        required_snippets=(
            "SIDEBAR_DEFAULT_WIDTH=272",
            "RIGHTBAR_DEFAULT_WIDTH=360",
            "layoutInfo.rightbar??RIGHTBAR_DEFAULT_WIDTH",
            "layoutInfo.rightbarTrack&&!layoutInfo.rightbarFullscreen",
            "html[data-motion=off] .pI_x6G_frame[data-animating]",
        ),
    ):
        return {"clientJsPatched": False}

    replacements: tuple[tuple[str, str, str], ...] = (
        ("layout-constants", _LAYOUT_CONSTANTS_ANCHOR, _LAYOUT_CONSTANTS_REPLACEMENT),
        ("layout-reduced-motion", _LAYOUT_REDUCED_MOTION_ANCHOR, _LAYOUT_REDUCED_MOTION_REPLACEMENT),
        ("layout-prefs", _LAYOUT_PREFS_ANCHOR, _LAYOUT_PREFS_REPLACEMENT),
        ("layout-drawer-width", _LAYOUT_DRAWER_WIDTH_ANCHOR, _LAYOUT_DRAWER_WIDTH_REPLACEMENT),
        ("layout-rightbar-handle", _LAYOUT_RIGHTBAR_HANDLE_ANCHOR, _LAYOUT_RIGHTBAR_HANDLE_REPLACEMENT),
        ("layout-store-init", _LAYOUT_STORE_INIT_ANCHOR, _LAYOUT_STORE_INIT_REPLACEMENT),
        ("layout-store-toggle", _LAYOUT_STORE_TOGGLE_ANCHOR, _LAYOUT_STORE_TOGGLE_REPLACEMENT),
        ("layout-store-open", _LAYOUT_STORE_OPEN_ANCHOR, _LAYOUT_STORE_OPEN_REPLACEMENT),
    )

    patched = raw
    for label, old, new in replacements:
        occ = patched.count(old)
        if occ != 1:
            raise RuntimeError(
                f"Failed to patch dsh-client-ui-layout lib/client.js ({client_js}): "
                f"expected 1 {label} anchor match, found {occ}"
            )
        patched = patched.replace(old, new, 1)

    client_js.write_text(patched, encoding="utf-8")
    return {"clientJsPatched": True}


_SIDEBAR_RIGHT_OVERLAY_MARKER = "/* dsh-sora-sidebar-right-overlay-v1 */"

_SIDEBAR_RIGHT_CSS_ANCHOR = (
    ".P3OORG_panel[data-sidebar-right-panel=fullscreen]{--dsh-dockkit-dock-layer:40}"
)
_SIDEBAR_RIGHT_CSS_REPLACEMENT = (
    ".P3OORG_panel[data-sidebar-right-panel=fullscreen]{--dsh-dockkit-dock-layer:40}"
    ".P3OORG_panel[data-sidebar-right-panel=overlay]{--dsh-dockkit-dock-layer:35}"
    ".P3OORG_panel[data-sidebar-right-panel=overlay][data-sidebar-right-open] [data-dockkit-host=dock]{"
    "border-left:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));"
    "box-shadow:-2px 0 10px rgba(0,0,0,.08)}"
    "html[data-motion=off] .P3OORG_panel [data-dockkit-host=dock],"
    "html[data-motion=off] .P3OORG_panel [data-dockkit-empty],"
    "html[data-motion=off] .P3OORG_panel [data-dockkit-divider],"
    "html[data-motion=off] .P3OORG_panel[data-sidebar-right-open] [data-dockkit-host=dock],"
    "html[data-motion=off] .P3OORG_panel[data-sidebar-right-open] [data-dockkit-empty],"
    "html[data-motion=off] .P3OORG_panel[data-sidebar-right-open] [data-dockkit-divider]{transition:none !important}"
)

_SIDEBAR_RIGHT_PANEL_DESTRUCT_ANCHOR = (
    "function SidebarPanel(panel){const{sessionId,surface,actions,t,openTab,width,reportRoom,fullscreen,panelRef}=panel;"
)
_SIDEBAR_RIGHT_PANEL_DESTRUCT_REPLACEMENT = (
    f"{_SIDEBAR_RIGHT_OVERLAY_MARKER}"
    "function SidebarPanel(panel){const{sessionId,surface,actions,t,openTab,width,reportRoom,fullscreen,overlay,panelRef}=panel;"
)

_SIDEBAR_RIGHT_PANEL_STYLE_ANCHOR = (
    'style:{width:fullscreen?`100vw`:width,"--dsh-sidebar-width":fullscreen?`100vw`:`${width}px`},'
    '"data-sidebar-right-session":sessionId,"data-sidebar-right-panel":fullscreen?`fullscreen`:`push`,'
)
_SIDEBAR_RIGHT_PANEL_STYLE_REPLACEMENT = (
    'style:{width:fullscreen?`100vw`:overlay?`min(360px, 100vw)`:width,'
    '"--dsh-sidebar-width":fullscreen?`100vw`:overlay?`min(360px, 100vw)`:`${width}px`},'
    '"data-sidebar-right-session":sessionId,"data-sidebar-right-panel":fullscreen?`fullscreen`:overlay?`overlay`:`push`,'
)

_SIDEBAR_RIGHT_SEAT_MODE_ANCHOR = (
    "const autoFullscreen=viewportWidth<768;"
    "const fullscreen=autoFullscreen||surface?.layout.mode===`fullscreen`;"
    "const panelRef=(0,react.useRef)(null);"
    "const reportRoom=(0,react.useCallback)(fits=>{measureRoom(paneId=>fits.get(paneId)?.row!==false)},[measureRoom]);"
    "const track=shown&&!autoFullscreen;"
    "(0,react.useEffect)(()=>{if(active&&surface===void 0)actions.open(sessionId)},[actions,sessionId,surface,active]);"
    "(0,react.useLayoutEffect)(()=>{if(shown&&!fullscreen&&!canShow)actions.setExpanded(sessionId,false)},[actions,sessionId,shown,fullscreen,canShow]);"
)
_SIDEBAR_RIGHT_SEAT_MODE_REPLACEMENT = (
    "const autoFullscreen=viewportWidth<768;"
    "const fullscreen=autoFullscreen||surface?.layout.mode===`fullscreen`;"
    "const overlay=!fullscreen&&viewportWidth<1100;"
    "const panelRef=(0,react.useRef)(null);"
    "const reportRoom=(0,react.useCallback)(fits=>{measureRoom(paneId=>fits.get(paneId)?.row!==false)},[measureRoom]);"
    "const track=shown&&!autoFullscreen&&!overlay;"
    "(0,react.useEffect)(()=>{if(active&&surface===void 0)actions.open(sessionId)},[actions,sessionId,surface,active]);"
    "(0,react.useLayoutEffect)(()=>{if(shown&&!fullscreen&&!overlay&&!canShow)actions.setExpanded(sessionId,false)},[actions,sessionId,shown,fullscreen,overlay,canShow]);"
)

_SIDEBAR_RIGHT_SEAT_RENDER_ANCHOR = (
    "occurrence,fullscreen,autoFullscreen,reportRoom,active,retainTab,shortcuts,splitPane,toggleFullscreen,width,panelRef})}"
)
_SIDEBAR_RIGHT_SEAT_RENDER_REPLACEMENT = (
    "occurrence,fullscreen,autoFullscreen,overlay,reportRoom,active,retainTab,shortcuts,splitPane,toggleFullscreen,width,panelRef})}"
)

_SIDEBAR_RIGHT_CONTROLLER_ANCHOR = (
    "const inventory=new SidebarTabInventory;const flashes=new Map;"
    "const controller=new SidebarRightController(tabs,pin,host,{adopted,rooms,onScreen,openTabs:inventory.source,flashes});"
    "return{controller,forget:sessionId=>{inventory.remove(sessionId);rooms.delete(sessionId);flashes.delete(sessionId)},"
    "show:sessionId=>{if(onScreen.getSnapshot()!==sessionId)onScreen.set(sessionId)},"
    "measure:(sessionId,canSplitPane)=>{rooms.set(sessionId,canSplitPane)},"
    "adopt(sessionId,store){adopted.get(sessionId)?.unsubscribe();"
    "const sync=()=>{const surface=store.getSnapshot().bySession[sessionId];"
    "inventory.update(sessionId,Object.values(surface?.layout.tabs??{}));"
    "if(surface!==void 0)controller.tabDomain.sync(sessionId,surface.layout)};"
    "const adoption={store,unsubscribe:store.subscribe(sync)};adopted.set(sessionId,adoption);sync();"
    "return()=>{adoption.unsubscribe();if(adopted.get(sessionId)===adoption)adopted.delete(sessionId)}}}}"
)
_SIDEBAR_RIGHT_CONTROLLER_REPLACEMENT = (
    "const inventory=new SidebarTabInventory;const flashes=new Map;"
    "const presentation=(0,_deepseek_ai_dsh_client_store.createSnapshotStore)({sessionId:void 0,expanded:false,activeKind:void 0});"
    "const controller=new SidebarRightController(tabs,pin,host,{adopted,rooms,onScreen,openTabs:inventory.source,flashes});"
    "controller.presentation=presentation;"
    "const publishPresentation=()=>{const sid=onScreen.getSnapshot();"
    "const surface=sid===void 0?void 0:adopted.get(sid)?.store.getSnapshot().bySession[sid];"
    "const layout=surface?.layout;const expanded=Boolean(layout?.expanded);let activeKind;"
    "if(layout!==void 0){const pane=layout.nodes[layout.activePaneId];"
    "const activeTabId=pane?.kind===`pane`?pane.activeTabId:void 0;"
    "if(activeTabId!==void 0)activeKind=layout.tabs[activeTabId]?.kind}"
    "const prev=presentation.getSnapshot();"
    "if(prev.sessionId!==sid||prev.expanded!==expanded||prev.activeKind!==activeKind)"
    "presentation.set({sessionId:sid,expanded,activeKind})};"
    "return{controller,forget:sessionId=>{inventory.remove(sessionId);rooms.delete(sessionId);flashes.delete(sessionId);publishPresentation()},"
    "show:sessionId=>{if(onScreen.getSnapshot()!==sessionId)onScreen.set(sessionId);publishPresentation()},"
    "measure:(sessionId,canSplitPane)=>{rooms.set(sessionId,canSplitPane)},"
    "adopt(sessionId,store){adopted.get(sessionId)?.unsubscribe();"
    "const sync=()=>{const surface=store.getSnapshot().bySession[sessionId];"
    "inventory.update(sessionId,Object.values(surface?.layout.tabs??{}));"
    "if(surface!==void 0)controller.tabDomain.sync(sessionId,surface.layout);publishPresentation()};"
    "const adoption={store,unsubscribe:store.subscribe(sync)};adopted.set(sessionId,adoption);sync();"
    "return()=>{adoption.unsubscribe();if(adopted.get(sessionId)===adoption)adopted.delete(sessionId);publishPresentation()}}}}"
)


def patch_sidebar_right_overlay_mode(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-client-ui-sidebar-right/lib/client.js`:
      1. Introduce an independent `overlay` mode for `768px <= viewportWidth < 1100px`:
         `track: false` (never squeezes center conversation width) and width
         `min(360px, 100vw)` pinned to the right edge (`data-sidebar-right-panel="overlay"`).
         Keep `< 768px` fullscreen and `>= 1100px` docked `push` Grid track untouched.
      2. Exempt `overlay` mode from the grid-track `canShow` auto-collapse guard so
         narrow screens keep the edge overlay open reliably.
      3. Expose a reactive `controller.presentation` snapshot store
         (`{ sessionId, expanded, activeKind }`) so header toggle buttons track
         live expanded/active tab state instantaneously.
      4. Honor `html[data-motion=off]` with zero slide transitions.

    Idempotent; raises FileNotFoundError if `lib/client.js` is missing and
    RuntimeError if any anchor is missing or corrupted.
    """
    client_js = pkg_dir / "lib" / "client.js"
    if not client_js.is_file():
        raise FileNotFoundError(
            f"Expected dsh-client-ui-sidebar-right client bundle missing: {client_js}"
        )

    raw = client_js.read_text(encoding="utf-8")
    if _check_idempotent_marker(
        raw,
        _SIDEBAR_RIGHT_OVERLAY_MARKER,
        str(client_js),
        required_snippets=(
            "const overlay=!fullscreen&&viewportWidth<1100;",
            "min(360px, 100vw)",
            "data-sidebar-right-panel=overlay",
            "controller.presentation=presentation;",
            "const track=shown&&!autoFullscreen&&!overlay;",
        ),
    ):
        return {"clientJsPatched": False}

    replacements: tuple[tuple[str, str, str], ...] = (
        ("sidebar-right-overlay-css", _SIDEBAR_RIGHT_CSS_ANCHOR, _SIDEBAR_RIGHT_CSS_REPLACEMENT),
        ("sidebar-right-panel-destruct", _SIDEBAR_RIGHT_PANEL_DESTRUCT_ANCHOR, _SIDEBAR_RIGHT_PANEL_DESTRUCT_REPLACEMENT),
        ("sidebar-right-panel-style", _SIDEBAR_RIGHT_PANEL_STYLE_ANCHOR, _SIDEBAR_RIGHT_PANEL_STYLE_REPLACEMENT),
        ("sidebar-right-seat-mode", _SIDEBAR_RIGHT_SEAT_MODE_ANCHOR, _SIDEBAR_RIGHT_SEAT_MODE_REPLACEMENT),
        ("sidebar-right-seat-render", _SIDEBAR_RIGHT_SEAT_RENDER_ANCHOR, _SIDEBAR_RIGHT_SEAT_RENDER_REPLACEMENT),
        ("sidebar-right-controller-presentation", _SIDEBAR_RIGHT_CONTROLLER_ANCHOR, _SIDEBAR_RIGHT_CONTROLLER_REPLACEMENT),
    )

    patched = raw
    for label, old, new in replacements:
        occ = patched.count(old)
        if occ != 1:
            raise RuntimeError(
                f"Failed to patch dsh-client-ui-sidebar-right lib/client.js ({client_js}): "
                f"expected 1 {label} anchor match, found {occ}"
            )
        patched = patched.replace(old, new, 1)

    client_js.write_text(patched, encoding="utf-8")
    return {"clientJsPatched": True}




_CONTEXT_METER_ZH_LOCALE_ANCHOR = (
    '"context.aria":`上下文已用 {percent}`,"context.used":`上下文已用`,'
)
_CONTEXT_METER_ZH_LOCALE_REPLACEMENT = (
    '"context.aria":`上下文已用 {percent}`,"context.used":`上下文已用`,'
    '"context.ariaRemaining":`上下文剩余 {percent}`,"context.remaining":`上下文剩余`,'
)

_CONTEXT_METER_EN_LOCALE_ANCHOR = (
    '"context.aria":`{percent} of context used`,"context.used":`of context used`,'
)
_CONTEXT_METER_EN_LOCALE_REPLACEMENT = (
    '"context.aria":`{percent} of context used`,"context.used":`of context used`,'
    '"context.ariaRemaining":`{percent} of context remaining`,"context.remaining":`of context remaining`,'
)

_CONTEXT_METER_FN_ANCHOR = (
    "function ContextMeter({useProjection,t}){"
    "const pressure=useProjection(`contextPressure`);"
    "const breakdown=useProjection(`contextBreakdown`);"
    "const[open,setOpen]=(0,react.useState)(false);"
    "const rootRef=(0,react.useRef)(null);"
    "const panelRef=(0,react.useRef)(null);"
    "const context=contextOccupancy(pressure);"
    "const available=context!==null;"
    "const anchorName=`--dsh-context-${(0,react.useId)().replaceAll(`:`,``)}`;"
    "(0,_deepseek_ai_dsh_client_ui_primitives.useDismissOnOutsidePointer)(rootRef,open&&available,setOpen,panelRef);"
    "(0,react.useEffect)(()=>{if(!available&&open)setOpen(false)},[available,open]);"
    "(0,react.useEffect)(()=>{if(!open||!available)return;const onKeyDown=e=>{if(e.key===`Escape`)setOpen(false)};"
    "document.addEventListener(`keydown`,onKeyDown);return()=>{document.removeEventListener(`keydown`,onKeyDown)}},[available,open]);"
    "if(context===null)return null;"
    "const percent=context.percent;"
    "const reading=`${percent}%`;"
    "const[headBefore=``,headAfter=``]=t(`context.aria`,{percent:READING_SLOT}).split(READING_SLOT).map(part=>part.trim());"
    "const breakdownTotal=breakdown===void 0?0:breakdown.systemTokens+breakdown.toolsTokens+breakdown.messageTokens;"
    "const segments=(breakdown===void 0||breakdownTotal===0?[{key:`total`,color:void 0,width:percent}]:"
    "ROWS.map(row=>({key:row.key,color:row.color,width:percent*breakdown[row.key]/breakdownTotal}))).filter(part=>part.width>0);"
    "return(0,react_jsx_runtime.jsxs)(`span`,{ref:rootRef,style:{anchorName},className:ContextMeter_module_css_default.root,children:["
    "(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip,{label:t(`context.aria`,{percent:reading}),side:`top`,delayMs:200,disabled:open,portal:true,children:"
    "(0,react_jsx_runtime.jsxs)(`button`,{type:`button`,className:ContextMeter_module_css_default.trigger,"
    "\"aria-label\":t(`context.aria`,{percent:reading}),\"aria-haspopup\":`dialog`,\"aria-expanded\":open,"
    "onClick:()=>{setOpen(!open)},children:["
    "(0,react_jsx_runtime.jsxs)(`svg`,{viewBox:`0 0 14 14`,width:`14`,height:`14`,\"aria-hidden\":true,children:["
    "(0,react_jsx_runtime.jsx)(`circle`,{className:ContextMeter_module_css_default.track,cx:`7`,cy:`7`,r:RADIUS}),"
    "(0,react_jsx_runtime.jsx)(`circle`,{className:ContextMeter_module_css_default.fill,cx:`7`,cy:`7`,r:RADIUS,"
    "strokeDasharray:`${CIRCUMFERENCE*percent/100} ${CIRCUMFERENCE}`,transform:`rotate(-90 7 7)`})]}),"
    "(0,react_jsx_runtime.jsx)(`span`,{children:reading})]})}),"
    "open&&(0,react_dom.createPortal)((0,react_jsx_runtime.jsxs)(`div`,{ref:panelRef,className:ContextMeter_module_css_default.panel,"
    "style:{positionAnchor:anchorName},role:`dialog`,\"aria-label\":t(`context.used`),children:["
    "(0,react_jsx_runtime.jsxs)(`div`,{className:ContextMeter_module_css_default.header,children:["
    "(0,react_jsx_runtime.jsx)(`span`,{className:ContextMeter_module_css_default.headline,children:headBefore}),"
    "(0,react_jsx_runtime.jsx)(`span`,{className:ContextMeter_module_css_default.percent,children:reading}),"
    "(0,react_jsx_runtime.jsx)(`span`,{className:ContextMeter_module_css_default.headline,children:headAfter}),"
    "(0,react_jsx_runtime.jsx)(`span`,{className:ContextMeter_module_css_default.figures,"
    "children:`~${formatTokens(context.usedTokens,t)} / ${formatTokens(context.contextWindow,t)}`})]}),"
    "(0,react_jsx_runtime.jsx)(`div`,{className:ContextMeter_module_css_default.bar,children:segments.map(segment=>"
    "(0,react_jsx_runtime.jsx)(`div`,{className:segment.color===void 0?ContextMeter_module_css_default.segment:"
    "`${ContextMeter_module_css_default.segment} ${segment.color}`,style:{width:`${segment.width}%`}},segment.key))}),"
    "breakdown!==void 0&&(0,react_jsx_runtime.jsx)(`dl`,{className:ContextMeter_module_css_default.rows,children:"
    "ROWS.map(row=>(0,react_jsx_runtime.jsxs)(`div`,{className:ContextMeter_module_css_default.row,children:["
    "(0,react_jsx_runtime.jsxs)(`dt`,{children:[(0,react_jsx_runtime.jsx)(`span`,{"
    "className:`${ContextMeter_module_css_default.swatch} ${row.color}`,\"aria-hidden\":true}),t(row.label)]}),"
    "(0,react_jsx_runtime.jsx)(`dd`,{children:`~${formatTokens(breakdown[row.key],t)}`})]},row.key))})]}),document.body)]})}"
)

_CONTEXT_METER_FN_REPLACEMENT = (
    "/* dsh-sora-context-meter-display-mode */"
    "const CONTEXT_METER_MODE_STORAGE_KEY=`dsh-sora:context-meter-mode:v1`;"
    "const CONTEXT_METER_MODE_EVENT=`dsh-sora:context-meter-mode`;"
    "function normalizeContextMeterMode(raw){return raw===`remaining`?`remaining`:`used`}"
    "function readContextMeterMode(){"
    "try{if(typeof localStorage===`undefined`)return`used`;"
    "return normalizeContextMeterMode(localStorage.getItem(CONTEXT_METER_MODE_STORAGE_KEY))}catch{return`used`}}"
    "function ContextMeter({useProjection,t}){"
    "const pressure=useProjection(`contextPressure`);"
    "const breakdown=useProjection(`contextBreakdown`);"
    "const[open,setOpen]=(0,react.useState)(false);"
    "const[displayMode,setDisplayMode]=(0,react.useState)(readContextMeterMode);"
    "const rootRef=(0,react.useRef)(null);"
    "const panelRef=(0,react.useRef)(null);"
    "const context=contextOccupancy(pressure);"
    "const available=context!==null;"
    "const anchorName=`--dsh-context-${(0,react.useId)().replaceAll(`:`,``)}`;"
    "(0,_deepseek_ai_dsh_client_ui_primitives.useDismissOnOutsidePointer)(rootRef,open&&available,setOpen,panelRef);"
    "(0,react.useEffect)(()=>{if(!available&&open)setOpen(false)},[available,open]);"
    "(0,react.useEffect)(()=>{if(!open||!available)return;const onKeyDown=e=>{if(e.key===`Escape`)setOpen(false)};"
    "document.addEventListener(`keydown`,onKeyDown);return()=>{document.removeEventListener(`keydown`,onKeyDown)}},[available,open]);"
    "(0,react.useEffect)(()=>{"
    "if(typeof window===`undefined`||typeof window.addEventListener!==`function`)return;"
    "const onCustom=e=>{setDisplayMode(e&&e.detail!==void 0?normalizeContextMeterMode(e.detail):readContextMeterMode())};"
    "const onStorage=e=>{if(!e||e.key===null||e.key===CONTEXT_METER_MODE_STORAGE_KEY)"
    "setDisplayMode(e&&e.key===CONTEXT_METER_MODE_STORAGE_KEY?normalizeContextMeterMode(e.newValue):readContextMeterMode())};"
    "window.addEventListener(CONTEXT_METER_MODE_EVENT,onCustom);"
    "window.addEventListener(`storage`,onStorage);"
    "return()=>{window.removeEventListener(CONTEXT_METER_MODE_EVENT,onCustom);window.removeEventListener(`storage`,onStorage)}},[]);"
    "if(context===null)return null;"
    "const percent=context.percent;"
    "const isRemaining=displayMode===`remaining`;"
    "const remainingTokens=Math.max(0,context.contextWindow-context.usedTokens);"
    "const remainingPercent=Math.max(0,100-percent);"
    "const displayPercent=isRemaining?remainingPercent:percent;"
    "const displayTokens=isRemaining?remainingTokens:context.usedTokens;"
    "const reading=`${displayPercent}%`;"
    "const ariaKey=isRemaining?`context.ariaRemaining`:`context.aria`;"
    "const dialogLabelKey=isRemaining?`context.remaining`:`context.used`;"
    "const[headBefore=``,headAfter=``]=t(ariaKey,{percent:READING_SLOT}).split(READING_SLOT).map(part=>part.trim());"
    "const breakdownTotal=breakdown===void 0?0:breakdown.systemTokens+breakdown.toolsTokens+breakdown.messageTokens;"
    "const segments=(breakdown===void 0||breakdownTotal===0?[{key:`total`,color:void 0,width:percent}]:"
    "ROWS.map(row=>({key:row.key,color:row.color,width:percent*breakdown[row.key]/breakdownTotal}))).filter(part=>part.width>0);"
    "return(0,react_jsx_runtime.jsxs)(`span`,{ref:rootRef,style:{anchorName},className:ContextMeter_module_css_default.root,children:["
    "(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip,{label:t(ariaKey,{percent:reading}),side:`top`,delayMs:200,disabled:open,portal:true,children:"
    "(0,react_jsx_runtime.jsxs)(`button`,{type:`button`,className:ContextMeter_module_css_default.trigger,"
    "\"data-context-meter-mode\":displayMode,"
    "\"aria-label\":t(ariaKey,{percent:reading}),\"aria-haspopup\":`dialog`,\"aria-expanded\":open,"
    "onClick:()=>{setOpen(!open)},children:["
    "(0,react_jsx_runtime.jsxs)(`svg`,{viewBox:`0 0 14 14`,width:`14`,height:`14`,\"aria-hidden\":true,children:["
    "(0,react_jsx_runtime.jsx)(`circle`,{className:ContextMeter_module_css_default.track,cx:`7`,cy:`7`,r:RADIUS}),"
    "(0,react_jsx_runtime.jsx)(`circle`,{className:ContextMeter_module_css_default.fill,cx:`7`,cy:`7`,r:RADIUS,"
    "strokeDasharray:`${CIRCUMFERENCE*displayPercent/100} ${CIRCUMFERENCE}`,transform:`rotate(-90 7 7)`})]}),"
    "(0,react_jsx_runtime.jsx)(`span`,{children:reading})]})}),"
    "open&&(0,react_dom.createPortal)((0,react_jsx_runtime.jsxs)(`div`,{ref:panelRef,className:ContextMeter_module_css_default.panel,"
    "style:{positionAnchor:anchorName},role:`dialog`,\"aria-label\":t(dialogLabelKey),children:["
    "(0,react_jsx_runtime.jsxs)(`div`,{className:ContextMeter_module_css_default.header,children:["
    "(0,react_jsx_runtime.jsx)(`span`,{className:ContextMeter_module_css_default.headline,children:headBefore}),"
    "(0,react_jsx_runtime.jsx)(`span`,{className:ContextMeter_module_css_default.percent,children:reading}),"
    "(0,react_jsx_runtime.jsx)(`span`,{className:ContextMeter_module_css_default.headline,children:headAfter}),"
    "(0,react_jsx_runtime.jsx)(`span`,{className:ContextMeter_module_css_default.figures,"
    "children:`~${formatTokens(displayTokens,t)} / ${formatTokens(context.contextWindow,t)}`})]}),"
    "(0,react_jsx_runtime.jsx)(`div`,{className:ContextMeter_module_css_default.bar,children:segments.map(segment=>"
    "(0,react_jsx_runtime.jsx)(`div`,{className:segment.color===void 0?ContextMeter_module_css_default.segment:"
    "`${ContextMeter_module_css_default.segment} ${segment.color}`,style:{width:`${segment.width}%`}},segment.key))}),"
    "breakdown!==void 0&&(0,react_jsx_runtime.jsx)(`dl`,{className:ContextMeter_module_css_default.rows,children:"
    "ROWS.map(row=>(0,react_jsx_runtime.jsxs)(`div`,{className:ContextMeter_module_css_default.row,children:["
    "(0,react_jsx_runtime.jsxs)(`dt`,{children:[(0,react_jsx_runtime.jsx)(`span`,{"
    "className:`${ContextMeter_module_css_default.swatch} ${row.color}`,\"aria-hidden\":true}),t(row.label)]}),"
    "(0,react_jsx_runtime.jsx)(`dd`,{children:`~${formatTokens(breakdown[row.key],t)}`})]},row.key))})]}),document.body)]})}"
)


def patch_context_meter_display_mode(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-client-ui-conversation/lib/client.js` so `ContextMeter`
    supports live switching between `'used'` (default) and `'remaining'` display
    modes via `localStorage['dsh-sora:context-meter-mode:v1']`, custom event
    `'dsh-sora:context-meter-mode'`, and cross-tab `'storage'` events (with full
    `useEffect` listener cleanup).

    Idempotent; raises FileNotFoundError if `lib/client.js` is missing and
    RuntimeError if any upstream anchor is absent.
    """
    client_js = pkg_dir / "lib" / "client.js"
    if not client_js.is_file():
        raise FileNotFoundError(
            f"Expected dsh-client-ui-conversation client bundle missing: {client_js}"
        )

    raw = client_js.read_text(encoding="utf-8")
    if "/* dsh-sora-context-meter-display-mode */" in raw:
        return {"clientJsPatched": False}

    replacements: tuple[tuple[str, str, str], ...] = (
        ("context-meter-zh-locale", _CONTEXT_METER_ZH_LOCALE_ANCHOR, _CONTEXT_METER_ZH_LOCALE_REPLACEMENT),
        ("context-meter-en-locale", _CONTEXT_METER_EN_LOCALE_ANCHOR, _CONTEXT_METER_EN_LOCALE_REPLACEMENT),
        ("context-meter-component", _CONTEXT_METER_FN_ANCHOR, _CONTEXT_METER_FN_REPLACEMENT),
    )

    patched = raw
    for label, old, new in replacements:
        if old not in patched:
            raise RuntimeError(
                f"Failed to patch dsh-client-ui-conversation lib/client.js ({client_js}): "
                f"{label} anchor not found"
            )
        patched = patched.replace(old, new, 1)

    client_js.write_text(patched, encoding="utf-8")
    return {"clientJsPatched": True}



_SESSION_FORK_JS_ANCHOR = (
    "\t\t\t\tconst { provider, model } = this.ctx.agentDefaultModel.currentSelection();\n"
    "\t\t\t\tawait this.ctx.agents.create({\n"
    "\t\t\t\t\tsessionId: childId,\n"
    "\t\t\t\t\tseed,\n"
    "\t\t\t\t\tinheritedEventCount: SessionLogOffset(boundary + 1),\n"
    "\t\t\t\t\tmeta: {\n"
    "\t\t\t\t\t\t...source.header.cwd === void 0 ? {} : { cwd: source.header.cwd },\n"
    "\t\t\t\t\t\tisSeeded: true,\n"
    "\t\t\t\t\t\t...composition.agentPreset === void 0 ? {} : { agentPreset: composition.agentPreset }\n"
    "\t\t\t\t\t},\n"
    "\t\t\t\t\tagentOptions: {\n"
    "\t\t\t\t\t\tprovider,\n"
    "\t\t\t\t\t\tmodel\n"
    "\t\t\t\t\t},\n"
    "\t\t\t\t\tsetup: composition.setup\n"
    "\t\t\t\t});"
)

_SESSION_FORK_JS_REPLACEMENT = (
    "\t\t\t\t/* dsh-sora-session-fork-reasoning-effort */\n"
    "\t\t\t\tconst { provider, model, reasoningEffort } = this.ctx.agentDefaultModel.currentSelection();\n"
    "\t\t\t\tawait this.ctx.agents.create({\n"
    "\t\t\t\t\tsessionId: childId,\n"
    "\t\t\t\t\tseed,\n"
    "\t\t\t\t\tinheritedEventCount: SessionLogOffset(boundary + 1),\n"
    "\t\t\t\t\tmeta: {\n"
    "\t\t\t\t\t\t...source.header.cwd === void 0 ? {} : { cwd: source.header.cwd },\n"
    "\t\t\t\t\t\tisSeeded: true,\n"
    "\t\t\t\t\t\t...composition.agentPreset === void 0 ? {} : { agentPreset: composition.agentPreset }\n"
    "\t\t\t\t\t},\n"
    "\t\t\t\t\tagentOptions: {\n"
    "\t\t\t\t\t\tprovider,\n"
    "\t\t\t\t\t\tmodel,\n"
    "\t\t\t\t\t\t...reasoningEffort === void 0 ? {} : { reasoningEffort }\n"
    "\t\t\t\t\t},\n"
    "\t\t\t\t\tsetup: composition.setup\n"
    "\t\t\t\t});"
)

_SESSION_FORK_TS_ANCHOR = (
    "      const { provider, model } = this.ctx.agentDefaultModel.currentSelection()\n"
    "      await this.ctx.agents.create({\n"
    "        sessionId: childId,\n"
    "        seed,\n"
    "        inheritedEventCount: SessionLogOffset(boundary + 1),\n"
    "        meta: {\n"
    "          ...(source.header.cwd === undefined ? {} : { cwd: source.header.cwd }),\n"
    "          isSeeded: true,\n"
    "          ...(composition.agentPreset === undefined\n"
    "            ? {}\n"
    "            : { agentPreset: composition.agentPreset }),\n"
    "        },\n"
    "        agentOptions: { provider, model },\n"
    "        setup: composition.setup,\n"
    "      })"
)

_SESSION_FORK_TS_REPLACEMENT = (
    "      /* dsh-sora-session-fork-reasoning-effort */\n"
    "      const { provider, model, reasoningEffort } = this.ctx.agentDefaultModel.currentSelection()\n"
    "      await this.ctx.agents.create({\n"
    "        sessionId: childId,\n"
    "        seed,\n"
    "        inheritedEventCount: SessionLogOffset(boundary + 1),\n"
    "        meta: {\n"
    "          ...(source.header.cwd === undefined ? {} : { cwd: source.header.cwd }),\n"
    "          isSeeded: true,\n"
    "          ...(composition.agentPreset === undefined\n"
    "            ? {}\n"
    "            : { agentPreset: composition.agentPreset }),\n"
    "        },\n"
    "        agentOptions: {\n"
    "          provider,\n"
    "          model,\n"
    "          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),\n"
    "        },\n"
    "        setup: composition.setup,\n"
    "      })"
)


def patch_session_fork_reasoning_effort(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-api-session-controller` (`lib/index.js` and `src/commands.ts`
    when present) so `SessionCommands.fork()` preserves `reasoningEffort` from
    `this.ctx.agentDefaultModel.currentSelection()`.

    Idempotent; raises FileNotFoundError if `lib/index.js` is missing and
    RuntimeError if an expected anchor is absent.
    """
    index_js = pkg_dir / "lib" / "index.js"
    if not index_js.is_file():
        raise FileNotFoundError(
            f"Expected dsh-api-session-controller runtime bundle missing: {index_js}"
        )

    raw_js = index_js.read_text(encoding="utf-8")
    js_patched = False
    if "/* dsh-sora-session-fork-reasoning-effort */" not in raw_js:
        if _SESSION_FORK_JS_ANCHOR not in raw_js:
            raise RuntimeError(
                f"Failed to patch dsh-api-session-controller lib/index.js ({index_js}): "
                "fork currentSelection anchor not found"
            )
        index_js.write_text(
            raw_js.replace(_SESSION_FORK_JS_ANCHOR, _SESSION_FORK_JS_REPLACEMENT, 1),
            encoding="utf-8",
        )
        js_patched = True

    src_patched = False
    commands_ts = pkg_dir / "src" / "commands.ts"
    if commands_ts.is_file():
        raw_ts = commands_ts.read_text(encoding="utf-8")
        if "/* dsh-sora-session-fork-reasoning-effort */" not in raw_ts:
            if _SESSION_FORK_TS_ANCHOR not in raw_ts:
                raise RuntimeError(
                    f"Failed to patch dsh-api-session-controller src/commands.ts ({commands_ts}): "
                    "fork currentSelection anchor not found"
                )
            commands_ts.write_text(
                raw_ts.replace(_SESSION_FORK_TS_ANCHOR, _SESSION_FORK_TS_REPLACEMENT, 1),
                encoding="utf-8",
            )
            src_patched = True

    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


_SETTINGS_MODELS_EN_LOCALE_ANCHOR = "modelReasoningAdd:`Add level`,modelReasoningRemove:`Delete level`,"
_SETTINGS_MODELS_EN_LOCALE_REPLACEMENT = (
    "modelReasoningAdd:`Add level`,modelReasoningRemove:`Delete level`,"
    "modelDefaultReasoning:`Default reasoning effort`,"
    "modelDefaultReasoningAuto:`Follow default`,"
    "defaultSessionModelTitle:`Default model & reasoning effort`,"
    "defaultSessionModelDesc:`Default model and reasoning effort used for new or forked sessions.`,"
    "defaultSessionModelProvider:`Default model`,"
    "defaultSessionModelEffort:`Default reasoning effort`,"
    "defaultSessionModelFollow:`Follow model default`,"
    "defaultSessionModelSave:`Save default`,"
    "defaultSessionModelSaved:`Saved`,"
    "defaultSessionModelEmpty:`No available models`,"
)

_SETTINGS_MODELS_ZH_LOCALE_ANCHOR = "modelReasoningAdd:`添加档位`,modelReasoningRemove:`删除档位`,"
_SETTINGS_MODELS_ZH_LOCALE_REPLACEMENT = (
    "modelReasoningAdd:`添加档位`,modelReasoningRemove:`删除档位`,"
    "modelDefaultReasoning:`默认思考等级`,"
    "modelDefaultReasoningAuto:`跟随默认`,"
    "defaultSessionModelTitle:`新建会话默认模型与思考等级`,"
    "defaultSessionModelDesc:`新建或分叉会话时自动使用的默认模型和默认思考等级。`,"
    "defaultSessionModelProvider:`默认模型`,"
    "defaultSessionModelEffort:`默认思考等级`,"
    "defaultSessionModelFollow:`跟随模型默认`,"
    "defaultSessionModelSave:`保存默认设置`,"
    "defaultSessionModelSaved:`已保存`,"
    "defaultSessionModelEmpty:`暂无可用模型`,"
)

_SETTINGS_MODELS_WITH_EFFORTS_ANCHOR = (
    "function withEfforts(model,entries){const next={...model};"
    "if(entries===void 0){Reflect.deleteProperty(next,`reasoningEfforts`);return next}"
    "next[`reasoningEfforts`]=Object.fromEntries(entries);return next}"
)

_SETTINGS_MODELS_WITH_EFFORTS_REPLACEMENT = (
    "function withEfforts(model,entries){const next={...model};"
    "if(entries===void 0){Reflect.deleteProperty(next,`reasoningEfforts`);Reflect.deleteProperty(next,`defaultReasoning`);return next}"
    "next[`reasoningEfforts`]=Object.fromEntries(entries);"
    "if(typeof next[`defaultReasoning`]===`string`&&!entries.some(([level])=>level===next[`defaultReasoning`])){"
    "Reflect.deleteProperty(next,`defaultReasoning`)}"
    "return next}"
    "function withDefaultReasoning(model,value){const next={...model};"
    "if(typeof value!==`string`||value.length===0){Reflect.deleteProperty(next,`defaultReasoning`);return next}"
    "next[`defaultReasoning`]=value;return next}"
)

_SETTINGS_MODELS_EFFORTS_END_ANCHOR = (
    "onClick:()=>{addLevel(entries)},children:["
    "(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconPlusOutlineRegular,{size:14}),"
    "t(`modelReasoningAdd`)]})]})]})}"
)

_SETTINGS_MODELS_EFFORTS_END_REPLACEMENT = (
    "onClick:()=>{addLevel(entries)},children:["
    "(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconPlusOutlineRegular,{size:14}),"
    "t(`modelReasoningAdd`)]}),"
    "(()=>{const cur=typeof model[`defaultReasoning`]===`string`?model[`defaultReasoning`]:``;"
    "const baseOpts=used.length>0?used:levels;"
    "const opts=cur&&!baseOpts.includes(cur)?[cur,...baseOpts]:baseOpts;"
    "return(0,react_jsx_runtime.jsxs)(`label`,{className:ModelsSection_module_css_default[`modelField`],"
    "style:{marginTop:`8px`},children:["
    "(0,react_jsx_runtime.jsx)(`span`,{className:ModelsSection_module_css_default[`modelFieldLabel`],"
    "children:t(`modelDefaultReasoning`)}),"
    "(0,react_jsx_runtime.jsxs)(`select`,{className:`${ModelsSection_module_css_default[`input`]} ${ModelsSection_module_css_default[`selectInput`]}`,"
    "\"data-testid\":`model-default-reasoning-select`,value:cur,"
    "\"aria-label\":`${t(`modelDefaultReasoning`)} ${String(position)}`,disabled,"
    "onChange:event=>{onChange(withDefaultReasoning(model,event.target.value))},"
    "children:[(0,react_jsx_runtime.jsx)(`option`,{value:``,children:t(`modelDefaultReasoningAuto`)},`__auto__`),"
    "...opts.map(opt=>(0,react_jsx_runtime.jsx)(`option`,{value:opt,children:opt},opt))]})]})})()"
    "]})]})}"
)

_SETTINGS_MODELS_STORE_CTOR_ANCHOR = (
    "constructor(ctx,schema,describeFace){this.ctx=ctx;this.schema=schema;this.describeFace=describeFace}"
)

_SETTINGS_MODELS_STORE_CTOR_REPLACEMENT = (
    "constructor(ctx,schema,describeFace){this.ctx=ctx;this.schema=schema;this.describeFace=describeFace}"
    "loadModelCatalog(){return this.ctx.remote.session.modelCatalog()}"
)

_SETTINGS_MODELS_SECTION_ANCHOR = "function ModelsSection(props){"

_SETTINGS_MODELS_DEFAULT_CARD_JS = (
    "/* dsh-sora-settings-models-default-reasoning */\n"
    "function DefaultSessionModelCard({controller,state,operations,t}){"
    "const[catalog,setCatalog]=(0,react.useState)(void 0);"
    "const[selectedKey,setSelectedKey]=(0,react.useState)(``);"
    "const[effort,setEffort]=(0,react.useState)(``);"
    "const[dirty,setDirty]=(0,react.useState)(false);"
    "const[saving,setSaving]=(0,react.useState)(false);"
    "const[saved,setSaved]=(0,react.useState)(false);"
    "const[error,setError]=(0,react.useState)(null);"
    "const agentNs=state.namespaces.get(`agent-default-model`);"
    "const nsVal=agentNs&&typeof agentNs.value===`object`&&agentNs.value!==null?agentNs.value:void 0;"
    "const nsRev=agentNs?.revision;"
    "(0,react.useEffect)(()=>{let cancelled=false;"
    "if(typeof controller.loadModelCatalog!==`function`)return;"
    "void controller.loadModelCatalog().then(res=>{if(!cancelled&&res&&res.ok)setCatalog(res.value)}).catch(()=>{});"
    "return()=>{cancelled=true}},[controller,state.rows,nsRev]);"
    "const groups=catalog?.groups??[];"
    "const storedProvider=typeof nsVal?.provider===`string`?nsVal.provider:(catalog?.default?.provider??``);"
    "const storedModel=typeof nsVal?.model===`string`?nsVal.model:(catalog?.default?.model??``);"
    "const storedEffort=typeof nsVal?.reasoningEffort===`string`?nsVal.reasoningEffort:(typeof catalog?.default?.reasoningEffort===`string`?catalog.default.reasoningEffort:``);"
    "(0,react.useEffect)(()=>{if(dirty)return;"
    "const nextKey=storedProvider&&storedModel?`${storedProvider}\\0${storedModel}`:``;"
    "setSelectedKey(nextKey);setEffort(storedEffort)},[dirty,storedProvider,storedModel,storedEffort]);"
    "const[selProv,selModel]=selectedKey?selectedKey.split(`\\0`):[``,``];"
    "const matchedGroup=groups.find(g=>g.id===selProv);"
    "const matchedModel=matchedGroup?.models?.find(m=>m.id===selModel);"
    "const efforts=matchedModel?.reasoning?.efforts??[];"
    "const hasEfforts=efforts.length>0;"
    "const effectiveEffort=hasEfforts&&efforts.some(e=>e.id===effort)?effort:``;"
    "const onModelChange=nextKey=>{setSelectedKey(nextKey);setDirty(true);setSaved(false);setError(null);"
    "const[p,m]=nextKey?nextKey.split(`\\0`):[``,``];"
    "const g=groups.find(item=>item.id===p);const md=g?.models?.find(item=>item.id===m);"
    "const nextEfforts=md?.reasoning?.efforts??[];"
    "if(!nextEfforts.some(e=>e.id===effort))setEffort(``)};"
    "const onSave=async()=>{if(!selProv||!selModel||saving||!state.writable)return;"
    "setSaving(true);setSaved(false);setError(null);"
    "const ops=[{op:`set`,path:[`provider`],value:selProv},{op:`set`,path:[`model`],value:selModel},"
    "effectiveEffort?{op:`set`,path:[`reasoningEffort`],value:effectiveEffort}:{op:`unset`,path:[`reasoningEffort`]}];"
    "try{const res=await operations.writeSettings(`agent-default-model`,ops,agentNs?.revision);"
    "if(res.kind===`written`){setDirty(false);setSaved(true);void controller.load()}"
    "else{setError(res.kind===`conflict`?t(`conflict`):res.message)}"
    "}catch(err){setError(err instanceof Error?err.message:String(err))}finally{setSaving(false)}};"
    "const disabled=!state.writable||saving||groups.length===0;"
    "return(0,react_jsx_runtime.jsxs)(`div`,{className:ModelsSection_module_css_default[`rowCard`],"
    "\"data-testid\":`default-session-model-card`,"
    "style:{marginTop:`16px`,padding:`16px`,display:`grid`,gap:`12px`},children:["
    "(0,react_jsx_runtime.jsxs)(`div`,{style:{display:`grid`,gap:`4px`},children:["
    "(0,react_jsx_runtime.jsx)(`strong`,{style:{fontSize:`14px`,fontWeight:600},children:t(`defaultSessionModelTitle`)}),"
    "(0,react_jsx_runtime.jsx)(`span`,{style:{fontSize:`12px`,opacity:0.75},children:t(`defaultSessionModelDesc`)})]}),"
    "groups.length===0?(0,react_jsx_runtime.jsx)(`span`,{style:{fontSize:`12px`,opacity:0.7},children:t(`defaultSessionModelEmpty`)}):"
    "(0,react_jsx_runtime.jsxs)(`div`,{style:{display:`grid`,gridTemplateColumns:`repeat(auto-fit,minmax(200px,1fr))`,gap:`12px`,alignItems:`end`},children:["
    "(0,react_jsx_runtime.jsxs)(`label`,{className:ModelsSection_module_css_default[`modelField`],children:["
    "(0,react_jsx_runtime.jsx)(`span`,{className:ModelsSection_module_css_default[`modelFieldLabel`],children:t(`defaultSessionModelProvider`)}),"
    "(0,react_jsx_runtime.jsxs)(`select`,{className:`${ModelsSection_module_css_default[`input`]} ${ModelsSection_module_css_default[`selectInput`]}`,\"data-testid\":`default-session-model-select`,value:selectedKey,\"aria-label\":t(`defaultSessionModelProvider`),disabled,onChange:e=>{onModelChange(e.target.value)},"
    "children:[...groups.map(g=>(0,react_jsx_runtime.jsx)(`optgroup`,{label:g.name,children:g.models.map(m=>(0,react_jsx_runtime.jsx)(`option`,{value:`${g.id}\\0${m.id}`,children:m.name||m.id},`${g.id}\\0${m.id}`))},g.id))]})]}),"
    "(0,react_jsx_runtime.jsxs)(`label`,{className:ModelsSection_module_css_default[`modelField`],children:["
    "(0,react_jsx_runtime.jsx)(`span`,{className:ModelsSection_module_css_default[`modelFieldLabel`],children:t(`defaultSessionModelEffort`)}),"
    "(0,react_jsx_runtime.jsxs)(`select`,{className:`${ModelsSection_module_css_default[`input`]} ${ModelsSection_module_css_default[`selectInput`]}`,\"data-testid\":`default-session-effort-select`,value:effectiveEffort,\"aria-label\":t(`defaultSessionModelEffort`),disabled:disabled||!hasEfforts,onChange:e=>{setEffort(e.target.value);setDirty(true);setSaved(false);setError(null)},"
    "children:[(0,react_jsx_runtime.jsx)(`option`,{value:``,children:t(`defaultSessionModelFollow`)},`__follow__`),"
    "...efforts.map(ef=>(0,react_jsx_runtime.jsx)(`option`,{value:ef.id,children:ef.name||ef.id},ef.id))]})]})]}),"
    "(0,react_jsx_runtime.jsxs)(`div`,{style:{display:`flex`,alignItems:`center`,gap:`12px`,flexWrap:`wrap`},children:["
    "(0,react_jsx_runtime.jsx)(`button`,{type:`button`,className:ModelsSection_module_css_default[`addModelButton`],\"data-testid\":`default-session-model-save`,disabled:disabled||!selProv||!selModel,onClick:()=>{void onSave()},children:t(`defaultSessionModelSave`)}),"
    "saved?(0,react_jsx_runtime.jsx)(`span`,{style:{fontSize:`12px`,opacity:0.85},children:t(`defaultSessionModelSaved`)}):null,"
    "error?(0,react_jsx_runtime.jsx)(`p`,{className:ModelsSection_module_css_default[`error`],style:{margin:0},children:error}):null]})]})}"
    "function ModelsSection(props){"
)

_SETTINGS_MODELS_FOOTER_SLOT_ANCHOR = "renderSlot(`settings.models.footer`,{})"
_SETTINGS_MODELS_FOOTER_SLOT_REPLACEMENT = (
    "(0,react_jsx_runtime.jsx)(DefaultSessionModelCard,{controller,state,operations,t}),"
    "renderSlot(`settings.models.footer`,{})"
)


def patch_settings_models_default_reasoning(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-client-ui-settings-models/lib/client.js` to:
    1. Add a per-model `defaultReasoning` dropdown inside `ModelReasoningEfforts`
       (dynamically populated from the model's enabled `reasoningEfforts` keys
       with a 'Follow default' unset option, auto-cleared if reasoning is turned off
       or the selected level is removed).
    2. Mount a compact 'Default model & reasoning effort' card above/at
       `settings.models.footer` backed by DSH native `settings` (`agent-default-model`).

    Idempotent; raises FileNotFoundError if `lib/client.js` is missing and
    RuntimeError if any upstream anchor is absent.
    """
    client_js = pkg_dir / "lib" / "client.js"
    if not client_js.is_file():
        raise FileNotFoundError(
            f"Expected dsh-client-ui-settings-models client bundle missing: {client_js}"
        )

    raw = client_js.read_text(encoding="utf-8")
    if "/* dsh-sora-settings-models-default-reasoning */" in raw:
        return {"clientJsPatched": False}

    replacements: tuple[tuple[str, str, str], ...] = (
        ("settings-models-en-locale", _SETTINGS_MODELS_EN_LOCALE_ANCHOR, _SETTINGS_MODELS_EN_LOCALE_REPLACEMENT),
        ("settings-models-zh-locale", _SETTINGS_MODELS_ZH_LOCALE_ANCHOR, _SETTINGS_MODELS_ZH_LOCALE_REPLACEMENT),
        ("settings-models-with-efforts", _SETTINGS_MODELS_WITH_EFFORTS_ANCHOR, _SETTINGS_MODELS_WITH_EFFORTS_REPLACEMENT),
        ("settings-models-efforts-end", _SETTINGS_MODELS_EFFORTS_END_ANCHOR, _SETTINGS_MODELS_EFFORTS_END_REPLACEMENT),
        ("settings-models-store-ctor", _SETTINGS_MODELS_STORE_CTOR_ANCHOR, _SETTINGS_MODELS_STORE_CTOR_REPLACEMENT),
        ("settings-models-section", _SETTINGS_MODELS_SECTION_ANCHOR, _SETTINGS_MODELS_DEFAULT_CARD_JS),
        ("settings-models-footer-slot", _SETTINGS_MODELS_FOOTER_SLOT_ANCHOR, _SETTINGS_MODELS_FOOTER_SLOT_REPLACEMENT),
    )

    patched = raw
    for label, old, new in replacements:
        if old not in patched:
            raise RuntimeError(
                f"Failed to patch dsh-client-ui-settings-models lib/client.js ({client_js}): "
                f"{label} anchor not found"
            )
        patched = patched.replace(old, new, 1)

    client_js.write_text(patched, encoding="utf-8")
    return {"clientJsPatched": True}


_DSH_MNEME_MEMORY_DIR_ANCHOR = (
    '  const fromConfig = typeof configured === "string" ? configured.trim() : "";\n'
    '  if (fromConfig) return { dir: expandHome(fromConfig, home), source: "config" };'
)

_DSH_MNEME_MEMORY_DIR_REPLACEMENT = (
    '  /* dsh-sora-mneme-dsh-home-memory-dir */\n'
    '  const fromConfig = typeof configured === "string" ? configured.trim() : "";\n'
    '  if (fromConfig) {\n'
    '    const normalizedLegacy = fromConfig.replace(/\\\\/g, "/").replace(/\\/+$/, "");\n'
    '    const declaredDshHome = firstNonEmpty(env?.DSH_HOME);\n'
    '    if (normalizedLegacy === "~/.dsh/memory" && declaredDshHome) {\n'
    '      return { dir: join(expandHome(declaredDshHome, home), "memory"), source: "config" };\n'
    '    }\n'
    '    return { dir: expandHome(fromConfig, home), source: "config" };\n'
    '  }'
)


def patch_dsh_mneme_memory_dir(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@modusensus/dsh-mneme/lib/paths.js` so a legacy hardcoded
    `memoryDir: ~/.dsh/memory` entry in an existing profile respects an active
    `DSH_HOME` environment variable and resolves to `<DSH_HOME>/memory` instead
    of leaking back to `~/.dsh/memory`.

    Idempotent; raises FileNotFoundError if `lib/paths.js` is missing and
    RuntimeError if the anchor is absent.
    """
    paths_js = pkg_dir / "lib" / "paths.js"
    if not paths_js.is_file():
        raise FileNotFoundError(f"Expected @modusensus/dsh-mneme paths module missing: {paths_js}")

    raw = paths_js.read_text(encoding="utf-8")
    if "/* dsh-sora-mneme-dsh-home-memory-dir */" in raw:
        return {"pathsJsPatched": False}
    if _DSH_MNEME_MEMORY_DIR_ANCHOR not in raw:
        raise RuntimeError(
            f"Failed to patch @modusensus/dsh-mneme lib/paths.js ({paths_js}): "
            "resolveMemoryDir fromConfig anchor not found"
        )
    paths_js.write_text(
        raw.replace(_DSH_MNEME_MEMORY_DIR_ANCHOR, _DSH_MNEME_MEMORY_DIR_REPLACEMENT, 1),
        encoding="utf-8",
    )
    return {"pathsJsPatched": True}


_FENCE_LINE_NUMBERS_MARKER = "/* dsh-sora-fence-line-numbers-v1 */"

_PRIMITIVES_FENCE_CODE_BLOCK_ANCHOR = (
    "function FenceCodeBlock({ lang, code, streaming, labels, diff }) {\n"
    "\treturn jsx(CodeBlock, {\n"
    "\t\tcode: `${code}\\n`,\n"
    "\t\tlang,\n"
    "\t\tstreaming,\n"
    "\t\tdiff,\n"
    "\t\tcopyLabel: labels.copyLabel,\n"
    "\t\tcopiedLabel: labels.copiedLabel,\n"
    "\t\ttoolbarLabels: labels.toolbarLabels\n"
    "\t});\n"
    "}"
)

_PRIMITIVES_FENCE_CODE_BLOCK_REPLACEMENT = (
    f"{_FENCE_LINE_NUMBERS_MARKER}\n"
    "function FenceCodeBlock({ lang, code, streaming, labels, diff }) {\n"
    "\treturn jsx(CodeBlock, {\n"
    "\t\tcode: `${code}\\n`,\n"
    "\t\tlang,\n"
    "\t\tstreaming,\n"
    "\t\tdiff,\n"
    "\t\tlineNumbers: !(diff ?? isDiffFenceLanguage(lang)),\n"
    "\t\tcopyLabel: labels.copyLabel,\n"
    "\t\tcopiedLabel: labels.copiedLabel,\n"
    "\t\ttoolbarLabels: labels.toolbarLabels\n"
    "\t});\n"
    "}"
)

_PRIMITIVES_CODE_BLOCK_WIDTH_ANCHOR = (
    'style: sourceLines === void 0 ? void 0 : { "--dsl-code-block-line-number-width": `${Math.max(2, String(sourceLines.length).length)}ch` },'
)

_PRIMITIVES_CODE_BLOCK_WIDTH_REPLACEMENT = (
    'style: sourceLines === void 0 ? void 0 : { "--dsl-code-block-line-number-width": `max(40px, ${Math.max(2, String(sourceLines.length).length)}ch)` },'
)

_WEB_FRONTEND_FENCE_RE = re.compile(
    r"function (?P<fn>[A-Za-z_$][\w$]*)\(\{"
    r"lang:(?P<lang>[A-Za-z_$][\w$]*),"
    r"code:(?P<code>[A-Za-z_$][\w$]*),"
    r"streaming:(?P<streaming>[A-Za-z_$][\w$]*),"
    r"labels:(?P<labels>[A-Za-z_$][\w$]*),"
    r"diff:(?P<diff>[A-Za-z_$][\w$]*)"
    r"\}\)\{return (?P<jsx>[A-Za-z_$][\w$]*)\.jsx\((?P<cb>[A-Za-z_$][\w$]*),\{"
    r"code:`\$\{(?P=code)\}\n`,"
    r"lang:(?P=lang),"
    r"streaming:(?P=streaming),"
    r"diff:(?P=diff),"
    r"copyLabel:(?P=labels)\.copyLabel,"
    r"copiedLabel:(?P=labels)\.copiedLabel,"
    r"toolbarLabels:(?P=labels)\.toolbarLabels"
    r"\}\)\}"
)

_WEB_FRONTEND_WIDTH_RE = re.compile(
    r'\{"--dsl-code-block-line-number-width":`\$\{Math\.max\(2,String\((?P<lines>[A-Za-z_$][\w$]*)\.length\)\.length\)\}ch`\}'
)


def _check_idempotent_marker(
    raw: str,
    marker: str,
    target_desc: str,
    *,
    required_snippets: tuple[str, ...] = (),
) -> bool:
    """
    Validate patch marker uniqueness and core replacement integrity before
    returning an idempotent no-op.

    Returns False when the marker is absent (unpatched), True when it appears
    exactly once and all required_snippets are present, and raises RuntimeError
    when the marker is duplicated or the patch body is partially corrupted.
    """
    occurrences = raw.count(marker)
    if occurrences == 0:
        return False
    if occurrences != 1:
        raise RuntimeError(
            f"Corrupted or duplicate patch marker {marker!r} in {target_desc}: "
            f"expected 1 occurrence, found {occurrences}"
        )
    for snippet in required_snippets:
        if snippet not in raw:
            raise RuntimeError(
                f"Corrupted partial patch for {marker!r} in {target_desc}: "
                f"missing required snippet {snippet!r}"
            )
    return True


def patch_primitives_fence_line_numbers(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-client-ui-primitives/lib/index.js` so Markdown
    `FenceCodeBlock` enables CSS-counter line numbers on all non-diff fences
    with a >=40px right-aligned monospace gutter without altering copied plain
    code text (`pre.textContent`).

    Idempotent; raises FileNotFoundError if `lib/index.js` is missing and
    RuntimeError if either upstream anchor does not match uniquely (`count == 1`).
    """
    index_js = pkg_dir / "lib" / "index.js"
    if not index_js.is_file():
        raise FileNotFoundError(f"Expected dsh-client-ui-primitives entry missing: {index_js}")

    raw = index_js.read_text(encoding="utf-8")
    if _check_idempotent_marker(
        raw,
        _FENCE_LINE_NUMBERS_MARKER,
        str(index_js),
        required_snippets=(
            "lineNumbers: !(diff ?? isDiffFenceLanguage(lang))",
            '"--dsl-code-block-line-number-width": `max(40px,',
        ),
    ):
        return {"indexJsPatched": False}

    fence_count = raw.count(_PRIMITIVES_FENCE_CODE_BLOCK_ANCHOR)
    if fence_count != 1:
        raise RuntimeError(
            f"Failed to patch dsh-client-ui-primitives lib/index.js ({index_js}): "
            f"expected 1 FenceCodeBlock anchor match, found {fence_count}"
        )
    width_count = raw.count(_PRIMITIVES_CODE_BLOCK_WIDTH_ANCHOR)
    if width_count != 1:
        raise RuntimeError(
            f"Failed to patch dsh-client-ui-primitives lib/index.js ({index_js}): "
            f"expected 1 CodeBlock line-number width anchor match, found {width_count}"
        )

    patched = raw.replace(_PRIMITIVES_FENCE_CODE_BLOCK_ANCHOR, _PRIMITIVES_FENCE_CODE_BLOCK_REPLACEMENT, 1)
    patched = patched.replace(_PRIMITIVES_CODE_BLOCK_WIDTH_ANCHOR, _PRIMITIVES_CODE_BLOCK_WIDTH_REPLACEMENT, 1)
    index_js.write_text(patched, encoding="utf-8")
    return {"indexJsPatched": True}


def _find_unique_web_frontend_bundle(assets_dir: Path, symbol: str, marker: str) -> Path:
    if not assets_dir.is_dir():
        raise FileNotFoundError(f"Expected dsh-web-frontend assets directory missing: {assets_dir}")

    candidates = sorted(p for p in assets_dir.glob("index-*.js") if p.is_file())
    if not candidates:
        raise FileNotFoundError(f"Expected dsh-web-frontend index-*.js bundle missing in: {assets_dir}")

    matched: list[Path] = []
    for cand in candidates:
        txt = cand.read_text(encoding="utf-8")
        if symbol in txt or marker in txt:
            matched.append(cand)
    if len(matched) != 1:
        raise RuntimeError(
            f"Failed to uniquely locate {symbol!r} inside dsh-web-frontend assets ({assets_dir}): "
            f"expected 1 matching index-*.js candidate, found {len(matched)}"
        )
    return matched[0]


def patch_web_frontend_fence_line_numbers(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch the prebuilt `@deepseek-ai/dsh-web-frontend/dist/assets/index-*.js`
    shared runtime chunk (which exposes `FenceCodeBlock` & `CodeBlock` to the
    browser via `__ModuleLoader__`) so Markdown code blocks render >=40px
    right-aligned CSS-counter line numbers on non-diff fences while keeping
    copied code text untouched.

    Idempotent; raises FileNotFoundError if `dist/assets/index-*.js` is missing
    and RuntimeError if candidate bundle or either structural anchor does not match uniquely.
    """
    assets_dir = pkg_dir / "dist" / "assets"
    target_js = _find_unique_web_frontend_bundle(assets_dir, "FenceCodeBlock:", _FENCE_LINE_NUMBERS_MARKER)

    raw = target_js.read_text(encoding="utf-8")
    if _check_idempotent_marker(
        raw,
        _FENCE_LINE_NUMBERS_MARKER,
        str(target_js),
        required_snippets=(
            "lineNumbers:!(",
            '"--dsl-code-block-line-number-width":`max(40px,',
        ),
    ):
        return {"webFrontendPatched": False}

    fence_matches = list(_WEB_FRONTEND_FENCE_RE.finditer(raw))
    if len(fence_matches) != 1:
        raise RuntimeError(
            f"Failed to patch dsh-web-frontend ({target_js}): expected 1 FenceCodeBlock match, found {len(fence_matches)}"
        )
    fm = fence_matches[0]
    fn_name = fm.group("fn")
    export_occurrences = raw.count(f"FenceCodeBlock:{fn_name}")
    if export_occurrences != 1:
        raise RuntimeError(
            f"Failed to patch dsh-web-frontend ({target_js}): expected 1 FenceCodeBlock:{fn_name} export match, found {export_occurrences}"
        )

    width_matches = list(_WEB_FRONTEND_WIDTH_RE.finditer(raw))
    if len(width_matches) != 1:
        raise RuntimeError(
            f"Failed to patch dsh-web-frontend ({target_js}): expected 1 line-number width match, found {len(width_matches)}"
        )

    lang_v = fm.group("lang")
    code_v = fm.group("code")
    stream_v = fm.group("streaming")
    labels_v = fm.group("labels")
    diff_v = fm.group("diff")
    jsx_v = fm.group("jsx")
    cb_v = fm.group("cb")
    fence_replacement = (
        f"{_FENCE_LINE_NUMBERS_MARKER}"
        f"function {fn_name}({{lang:{lang_v},code:{code_v},streaming:{stream_v},labels:{labels_v},diff:{diff_v}}})"
        f"{{return {jsx_v}.jsx({cb_v},{{code:`${{{code_v}}}\n`,lang:{lang_v},streaming:{stream_v},diff:{diff_v},"
        f"lineNumbers:!({diff_v}??({lang_v}!==void 0&&/^(?:diff|patch)$/i.test({lang_v}))),"
        f"copyLabel:{labels_v}.copyLabel,copiedLabel:{labels_v}.copiedLabel,toolbarLabels:{labels_v}.toolbarLabels}})}}"
    )

    wm = width_matches[0]
    lines_v = wm.group("lines")
    width_replacement = (
        f'{{"--dsl-code-block-line-number-width":`max(40px,${{Math.max(2,String({lines_v}.length).length)}}ch)`}}'
    )

    patched = raw[: fm.start()] + fence_replacement + raw[fm.end() :]
    wm2 = list(_WEB_FRONTEND_WIDTH_RE.finditer(patched))
    if len(wm2) != 1:
        raise RuntimeError(f"Unexpected line-number width anchor shift while patching {target_js}")
    patched = patched[: wm2[0].start()] + width_replacement + patched[wm2[0].end() :]
    target_js.write_text(patched, encoding="utf-8")
    return {"webFrontendPatched": True}


_BOOT_MOTION_MARKER = "<!-- dsh-sora-boot-motion-v1 -->"
_BOOT_MOTION_HEAD_SNIPPET = (
    f"    {_BOOT_MOTION_MARKER}\n"
    "    <script>(function(){try{"
    "var m=localStorage.getItem('dsh-sora:motion-pref:v1');"
    "if(m!=='off'&&m!=='standard'){"
    "var raw=localStorage.getItem('dsh-sora:offline-skins:state:v2');"
    "if(raw){var s=JSON.parse(raw);if(s&&s.motion==='off')m='off';}"
    "}"
    "if(m==='off')document.documentElement.dataset.motion='off';"
    "}catch(_){}})();</script>\n"
    '    <style>html[data-motion="off"],html[data-motion="off"] *,html[data-motion="off"] *::before,html[data-motion="off"] *::after{'
    "animation:none !important;animation-duration:0s !important;animation-delay:0s !important;"
    "transition:none !important;transition-duration:0s !important;transition-delay:0s !important;"
    "scroll-behavior:auto !important;}</style>\n"
    "  </head>"
)


def patch_web_frontend_boot_motion(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-web-frontend/dist/index.html` to synchronously restore
    `document.documentElement.dataset.motion = "off"` and inject a minimal
    motion-disable `<style>` in `<head>` BEFORE `<script type="module">` creates
    the boot screen and `[data-dsh-boot-spinner]`.

    Idempotent; raises FileNotFoundError if `dist/index.html` is missing and
    RuntimeError if `</head>` does not appear uniquely (`count == 1`).
    """
    index_html = pkg_dir / "dist" / "index.html"
    if not index_html.is_file():
        raise FileNotFoundError(f"Expected dsh-web-frontend index.html missing: {index_html}")

    raw = index_html.read_text(encoding="utf-8")
    if _check_idempotent_marker(
        raw,
        _BOOT_MOTION_MARKER,
        str(index_html),
        required_snippets=(
            "dsh-sora:motion-pref:v1",
            "document.documentElement.dataset.motion='off'",
            'html[data-motion="off"] *',
        ),
    ):
        return {"indexHtmlPatched": False}

    head_close_count = raw.count("</head>")
    if head_close_count != 1:
        raise RuntimeError(
            f"Failed to patch dsh-web-frontend index.html ({index_html}): "
            f"expected 1 </head> anchor match, found {head_close_count}"
        )

    patched = raw.replace("  </head>", _BOOT_MOTION_HEAD_SNIPPET, 1)
    if patched == raw:
        patched = raw.replace("</head>", _BOOT_MOTION_HEAD_SNIPPET.lstrip(" "), 1)
    index_html.write_text(patched, encoding="utf-8")
    return {"indexHtmlPatched": True}


_ANIMATED_ROWS_MOTION_LEGACY_MARKER = "/* dsh-sora-animated-rows-motion-v1 */"
_ANIMATED_ROWS_MOTION_MARKER = "/* dsh-sora-animated-rows-motion-v2 */"

_PRIMITIVES_ANIMATED_ROWS_ANCHOR = (
    'typeof list.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return null;'
)

_PRIMITIVES_ANIMATED_ROWS_REPLACEMENT = (
    f'{_ANIMATED_ROWS_MOTION_MARKER} typeof list.animate !== "function" || '
    'document.documentElement?.dataset?.motion === "off" || '
    'window.matchMedia("(prefers-reduced-motion: reduce)").matches) return null;'
)

_PRIMITIVES_ANIMATED_ROWS_LIFECYCLE_ANCHOR = (
    "\tcomponentWillUnmount() {\n"
    "\t\tthis.clear();\n"
    "\t}\n"
    "\treadPositions() {"
)

_PRIMITIVES_ANIMATED_ROWS_LIFECYCLE_REPLACEMENT = (
    "\tcomponentDidMount() {\n"
    "\t\tconst stopIfOff = () => {\n"
    '\t\t\tif (typeof document !== "undefined" && document.documentElement?.dataset?.motion === "off") this._dshStopMotion();\n'
    "\t\t};\n"
    "\t\tconst onMotionPref = (event) => {\n"
    '\t\t\tif (event?.detail === "off" || event?.detail?.mode === "off" || (typeof document !== "undefined" && document.documentElement?.dataset?.motion === "off")) this._dshStopMotion();\n'
    "\t\t};\n"
    '\t\tif (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("dsh-sora:motion-pref", onMotionPref);\n'
    "\t\tlet observer = null;\n"
    '\t\tif (typeof MutationObserver === "function" && typeof document !== "undefined" && document.documentElement) {\n'
    "\t\t\tobserver = new MutationObserver(stopIfOff);\n"
    '\t\t\tobserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-motion"] });\n'
    "\t\t}\n"
    "\t\tthis._dshUnwatchMotion = () => {\n"
    '\t\t\tif (typeof window !== "undefined" && typeof window.removeEventListener === "function") window.removeEventListener("dsh-sora:motion-pref", onMotionPref);\n'
    "\t\t\tif (observer) { observer.disconnect(); observer = null; }\n"
    "\t\t};\n"
    "\t\tstopIfOff();\n"
    "\t}\n"
    "\t_dshStopMotion() {\n"
    "\t\tthis.clear();\n"
    "\t\tfor (const root of [this.list?.current, this.overlay?.current]) {\n"
    '\t\t\tif (root && typeof root.getAnimations === "function") {\n'
    "\t\t\t\tfor (const anim of root.getAnimations({ subtree: true })) {\n"
    "\t\t\t\t\ttry { anim.onfinish = null; anim.cancel(); } catch {}\n"
    "\t\t\t\t}\n"
    "\t\t\t}\n"
    "\t\t}\n"
    '\t\tif (this.overlay?.current && typeof this.overlay.current.replaceChildren === "function") this.overlay.current.replaceChildren();\n'
    "\t}\n"
    "\tcomponentWillUnmount() {\n"
    "\t\tthis._dshUnwatchMotion?.();\n"
    "\t\tthis._dshUnwatchMotion = null;\n"
    "\t\tthis.clear();\n"
    "\t}\n"
    "\treadPositions() {"
)

_WEB_FRONTEND_ANIMATED_ROWS_RE = re.compile(
    r'typeof (?P<el>[A-Za-z_$][\w$]*)\.animate!="function"\|\|'
    r'window\.matchMedia\("\(prefers-reduced-motion: reduce\)"\)\.matches\)return null;'
)

_WEB_FRONTEND_ANIMATED_ROWS_LIFECYCLE_ANCHOR = "componentWillUnmount(){this.clear()}readPositions(){"

_WEB_FRONTEND_ANIMATED_ROWS_LIFECYCLE_REPLACEMENT = (
    'componentDidMount(){const e=()=>{typeof document!="undefined"&&document.documentElement?.dataset?.motion==="off"&&this._dshStopMotion()},'
    't=r=>{(r?.detail==="off"||r?.detail?.mode==="off"||typeof document!="undefined"&&document.documentElement?.dataset?.motion==="off")&&this._dshStopMotion()};'
    'typeof window!="undefined"&&typeof window.addEventListener=="function"&&window.addEventListener("dsh-sora:motion-pref",t);'
    'let i=null;typeof MutationObserver=="function"&&typeof document!="undefined"&&document.documentElement&&'
    '(i=new MutationObserver(e),i.observe(document.documentElement,{attributes:!0,attributeFilter:["data-motion"]}));'
    'this._dshUnwatchMotion=()=>{typeof window!="undefined"&&typeof window.removeEventListener=="function"&&window.removeEventListener("dsh-sora:motion-pref",t),'
    'i&&(i.disconnect(),i=null)};e()}'
    '_dshStopMotion(){this.clear();for(const e of[this.list?.current,this.overlay?.current])if(e&&typeof e.getAnimations=="function")'
    'for(const t of e.getAnimations({subtree:!0}))try{t.onfinish=null,t.cancel()}catch{};'
    'this.overlay?.current&&typeof this.overlay.current.replaceChildren=="function"&&this.overlay.current.replaceChildren()}'
    'componentWillUnmount(){this._dshUnwatchMotion?.(),this._dshUnwatchMotion=null,this.clear()}readPositions(){'
)


def patch_primitives_animated_rows_motion(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-client-ui-primitives/lib/index.js` so `AnimatedRows`
    short-circuits Web Animations API (`element.animate()`) whenever
    `document.documentElement.dataset.motion === "off"` and immediately cancels
    any in-flight WAAPI movement or exit animations when motion is turned off.

    Idempotent; raises FileNotFoundError if `lib/index.js` is missing and
    RuntimeError if the anchors do not match uniquely (`count == 1`), or if a
    stale v1 or duplicate/corrupted marker is present.
    """
    index_js = pkg_dir / "lib" / "index.js"
    if not index_js.is_file():
        raise FileNotFoundError(f"Expected dsh-client-ui-primitives entry missing: {index_js}")

    raw = index_js.read_text(encoding="utf-8")
    if _ANIMATED_ROWS_MOTION_LEGACY_MARKER in raw:
        raise RuntimeError(
            f"Stale pre-patched dsh-client-ui-primitives runtime detected ({_ANIMATED_ROWS_MOTION_LEGACY_MARKER}) "
            f"in {index_js}; rebuild or reinstall a clean upstream @deepseek-ai/dsh-client-ui-primitives runtime "
            f"before applying {_ANIMATED_ROWS_MOTION_MARKER}."
        )
    if _check_idempotent_marker(
        raw,
        _ANIMATED_ROWS_MOTION_MARKER,
        str(index_js),
        required_snippets=(
            "_dshStopMotion",
            "dsh-sora:motion-pref",
            '"data-motion"',
            'dataset?.motion === "off"',
            'event?.detail === "off"',
        ),
    ):
        return {"indexJsPatched": False}

    occurrences = raw.count(_PRIMITIVES_ANIMATED_ROWS_ANCHOR)
    if occurrences != 1:
        raise RuntimeError(
            f"Failed to patch dsh-client-ui-primitives lib/index.js ({index_js}): "
            f"expected 1 AnimatedRows WAAPI anchor match, found {occurrences}"
        )
    lifecycle_occurrences = raw.count(_PRIMITIVES_ANIMATED_ROWS_LIFECYCLE_ANCHOR)
    if lifecycle_occurrences != 1:
        raise RuntimeError(
            f"Failed to patch dsh-client-ui-primitives lib/index.js ({index_js}): "
            f"expected 1 AnimatedRows lifecycle anchor match, found {lifecycle_occurrences}"
        )

    patched = raw.replace(_PRIMITIVES_ANIMATED_ROWS_ANCHOR, _PRIMITIVES_ANIMATED_ROWS_REPLACEMENT, 1)
    patched = patched.replace(
        _PRIMITIVES_ANIMATED_ROWS_LIFECYCLE_ANCHOR,
        _PRIMITIVES_ANIMATED_ROWS_LIFECYCLE_REPLACEMENT,
        1,
    )
    index_js.write_text(patched, encoding="utf-8")
    return {"indexJsPatched": True}


def patch_web_frontend_animated_rows_motion(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch the prebuilt `@deepseek-ai/dsh-web-frontend/dist/assets/index-*.js`
    shared runtime chunk so `AnimatedRows` skips Web Animations API
    (`element.animate()`) whenever `document.documentElement.dataset.motion === "off"`
    and immediately cancels any in-flight WAAPI animations when motion is turned off.

    Idempotent; raises FileNotFoundError if `dist/assets/index-*.js` is missing
    and RuntimeError if candidate bundle or WAAPI/lifecycle anchors do not match
    uniquely, or if a stale v1 or duplicate/corrupted marker is present.
    """
    assets_dir = pkg_dir / "dist" / "assets"
    target_js = _find_unique_web_frontend_bundle(assets_dir, "AnimatedRows:", _ANIMATED_ROWS_MOTION_MARKER)

    raw = target_js.read_text(encoding="utf-8")
    if _ANIMATED_ROWS_MOTION_LEGACY_MARKER in raw:
        raise RuntimeError(
            f"Stale pre-patched dsh-web-frontend runtime detected ({_ANIMATED_ROWS_MOTION_LEGACY_MARKER}) "
            f"in {target_js}; rebuild or reinstall a clean upstream @deepseek-ai/dsh-web-frontend runtime "
            f"before applying {_ANIMATED_ROWS_MOTION_MARKER}."
        )
    if _check_idempotent_marker(
        raw,
        _ANIMATED_ROWS_MOTION_MARKER,
        str(target_js),
        required_snippets=(
            "_dshStopMotion",
            "dsh-sora:motion-pref",
            '"data-motion"',
            'dataset?.motion==="off"',
            'r?.detail==="off"',
        ),
    ):
        return {"webFrontendPatched": False}

    matches = list(_WEB_FRONTEND_ANIMATED_ROWS_RE.finditer(raw))
    if len(matches) != 1:
        raise RuntimeError(
            f"Failed to patch dsh-web-frontend ({target_js}): "
            f"expected 1 AnimatedRows WAAPI anchor match, found {len(matches)}"
        )
    lifecycle_occurrences = raw.count(_WEB_FRONTEND_ANIMATED_ROWS_LIFECYCLE_ANCHOR)
    if lifecycle_occurrences != 1:
        raise RuntimeError(
            f"Failed to patch dsh-web-frontend ({target_js}): "
            f"expected 1 AnimatedRows lifecycle anchor match, found {lifecycle_occurrences}"
        )
    m = matches[0]
    el_var = m.group("el")
    replacement = (
        f'{_ANIMATED_ROWS_MOTION_MARKER}typeof {el_var}.animate!="function"||'
        'document.documentElement?.dataset?.motion==="off"||'
        'window.matchMedia("(prefers-reduced-motion: reduce)").matches)return null;'
    )
    patched = raw[: m.start()] + replacement + raw[m.end() :]
    patched = patched.replace(
        _WEB_FRONTEND_ANIMATED_ROWS_LIFECYCLE_ANCHOR,
        _WEB_FRONTEND_ANIMATED_ROWS_LIFECYCLE_REPLACEMENT,
        1,
    )
    target_js.write_text(patched, encoding="utf-8")
    return {"webFrontendPatched": True}


# ── Milestone 4: Runtime Session Grants Patches (12 host + 1 approval UI) ────

def _apply_strict_marker_patch(
    target_path: Path,
    *,
    marker: str,
    required_snippets: tuple[str, ...],
    replacements: list[tuple[str, str, str]],
) -> bool:
    """
    Apply a set of exact `count == 1` text replacements to `target_path` guarded
    by `_check_idempotent_marker(raw, marker, str(target_path), required_snippets=...)`.
    Returns True if newly patched, False if already cleanly patched.
    """
    raw = target_path.read_text(encoding="utf-8")
    if _check_idempotent_marker(raw, marker, str(target_path), required_snippets=required_snippets):
        return False

    for label, old, _new in replacements:
        count = raw.count(old)
        if count != 1:
            raise RuntimeError(
                f"Failed to patch {target_path} ({marker}): expected 1 match for {label!r}, found {count}"
            )

    patched = raw
    for _label, old, new in replacements:
        patched = patched.replace(old, new, 1)

    if not _check_idempotent_marker(patched, marker, str(target_path), required_snippets=required_snippets):
        raise RuntimeError(f"Post-patch integrity check failed for {target_path} ({marker})")

    target_path.write_text(patched, encoding="utf-8")
    return True


_M4_TOOLS_MARKER = "/* dsh-sora:m4:tools-session-grants:v1 */"
_M4_SANDBOX_MARKER = "/* dsh-sora:m4:sandbox-session-grants:v1 */"
_M4_TOOL_FS_MARKER = "/* dsh-sora:m4:tool-fs-session-grants:v1 */"
_M4_FS_SANDBOX_MARKER = "/* dsh-sora:m4:fs-sandbox-session-grants:v1 */"
_M4_FS_LOCAL_MARKER = "/* dsh-sora:m4:fs-local-session-grants:v1 */"
_M4_TOOL_BASH_MARKER = "/* dsh-sora:m4:tool-bash-session-grants:v1 */"
_M4_TOOL_PWSH_MARKER = "/* dsh-sora:m4:tool-pwsh-session-grants:v1 */"
_M4_USER_APPROVAL_MARKER = "/* dsh-sora:m4:user-approval-session-grants:v1 */"
_M4_API_REMOTES_MARKER = "/* dsh-sora:m4:api-remotes-session-grants:v1 */"
_M4_API_GATEWAY_MARKER = "/* dsh-sora:m4:api-gateway-session-grants:v1 */"
_M4_AUTO_APPROVE_MARKER = "/* dsh-sora:m4:auto-approve-session-memory-off:v1 */"
_M4_OFFICIAL_BUNDLES_PROTECTED_MARKER = "/* dsh-sora:m4:official-bundles-protected-grants:v1 */"
_M4_CLIENT_UI_APPROVAL_MARKER = "/* dsh-sora:m4:client-ui-approval-session-grants:v1 */"


def patch_tools_session_grants(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-tools` (`lib/pipeline.js` + `src/pipeline.ts` if present)
    so `serviceAsk()` prepares trusted session-grant context without truncating
    `tools/pre-execute`, and `dispatchToolBody()` re-verifies any grant-authorized
    execution right before `tool.execute(...)`.
    """
    lib_js = pkg_dir / "lib" / "pipeline.js"
    if not lib_js.is_file():
        raise FileNotFoundError(f"Expected dsh-tools pipeline missing: {lib_js}")

    js_patched = _apply_strict_marker_patch(
        lib_js,
        marker=_M4_TOOLS_MARKER,
        required_snippets=("__sgAskedExecs", "prepareApprovalContext", "verifyBeforeExecute", 'source: "pre-execute"'),
        replacements=[
            (
                "ToolExecutionPipeline WeakSet guard",
                "var ToolExecutionPipeline = class {",
                f"{_M4_TOOLS_MARKER}\nconst __sgAskedExecs = new WeakSet();\nvar ToolExecutionPipeline = class {{",
            ),
            (
                "dispatchToolBody",
                "\t\t\tconst tool = this.resolveExecution(exec.name, exec.agent, exec.parent !== void 0, exec.toolSet);\n"
                "\t\t\tif (!tool) throw new ToolNotFoundError(exec.name);\n"
                "\t\t\tstate.bodyInvoked = true;",
                "\t\t\tconst tool = this.resolveExecution(exec.name, exec.agent, exec.parent !== void 0, exec.toolSet);\n"
                "\t\t\tif (!tool) throw new ToolNotFoundError(exec.name);\n"
                "\t\t\tif (__sgAskedExecs.has(exec)) {\n"
                "\t\t\t\tconst __sgExec = this.ctx.get(\"sessionGrants\");\n"
                "\t\t\t\tif (__sgExec !== void 0 && typeof __sgExec.verifyBeforeExecute === \"function\") await __sgExec.verifyBeforeExecute(exec, tool);\n"
                "\t\t\t}\n"
                "\t\t\tstate.bodyInvoked = true;",
            ),
            (
                "serviceAsk",
                "\t\tconst outcome = await approval.request({\n"
                "\t\t\tagent: exec.agent,\n"
                "\t\t\ttoolName: exec.name,\n"
                "\t\t\tcallId: exec.callId,\n"
                "\t\t\t...ask.reason !== void 0 ? { reason: ask.reason } : {},\n"
                "\t\t\t...ask.displayReason !== void 0 ? { displayReason: ask.displayReason } : {},\n"
                "\t\t\tsignal: exec.signal\n"
                "\t\t});",
                "\t\tconst __sgReq = {\n"
                "\t\t\tagent: exec.agent,\n"
                "\t\t\ttoolName: exec.name,\n"
                "\t\t\tcallId: exec.callId,\n"
                "\t\t\t...ask.reason !== void 0 ? { reason: ask.reason } : {},\n"
                "\t\t\t...ask.displayReason !== void 0 ? { displayReason: ask.displayReason } : {},\n"
                "\t\t\tsignal: exec.signal\n"
                "\t\t};\n"
                "\t\tif (approval.effectivePolicy?.(exec.agent?.session) !== \"never\") {\n"
                "\t\t\tconst __sg = this.ctx.get(\"sessionGrants\");\n"
                "\t\t\tif (__sg !== void 0 && typeof __sg.prepareApprovalContext === \"function\") {\n"
                "\t\t\t\t__sgAskedExecs.add(exec);\n"
                "\t\t\t\tconst __sgTool = this.resolveExecution(exec.name, exec.agent, exec.parent !== void 0, exec.toolSet);\n"
                "\t\t\t\tawait __sg.prepareApprovalContext(__sgReq, { source: \"pre-execute\", exec, tool: __sgTool });\n"
                "\t\t\t}\n"
                "\t\t}\n"
                "\t\tconst outcome = await approval.request(__sgReq);",
            ),
        ],
    )

    src_ts = pkg_dir / "src" / "pipeline.ts"
    src_patched = False
    if src_ts.is_file():
        src_patched = _apply_strict_marker_patch(
            src_ts,
            marker=_M4_TOOLS_MARKER,
            required_snippets=("__sgAskedExecs", "prepareApprovalContext", "verifyBeforeExecute", "source: 'pre-execute'"),
            replacements=[
                (
                    "src ToolExecutionPipeline WeakSet guard",
                    "export class ToolExecutionPipeline {",
                    f"{_M4_TOOLS_MARKER}\nconst __sgAskedExecs = new WeakSet<object>()\nexport class ToolExecutionPipeline {{",
                ),
                (
                    "src dispatchToolBody",
                    "      const tool = this.resolveExecution(exec.name, exec.agent, exec.parent !== undefined, exec.toolSet)\n"
                    "      if (!tool) throw new ToolNotFoundError(exec.name)\n"
                    "      state.bodyInvoked = true",
                    "      const tool = this.resolveExecution(exec.name, exec.agent, exec.parent !== undefined, exec.toolSet)\n"
                    "      if (!tool) throw new ToolNotFoundError(exec.name)\n"
                    "      if (__sgAskedExecs.has(exec)) {\n"
                    "        const __sgExec = (this.ctx as any).get?.('sessionGrants')\n"
                    "        if (__sgExec !== undefined && typeof __sgExec.verifyBeforeExecute === 'function') await __sgExec.verifyBeforeExecute(exec, tool)\n"
                    "      }\n"
                    "      state.bodyInvoked = true",
                ),
                (
                    "src serviceAsk",
                    "    const outcome = await approval.request({\n"
                    "      agent: exec.agent,\n"
                    "      toolName: exec.name,\n"
                    "      callId: exec.callId,\n"
                    "      ...ask.reason !== undefined ? { reason: ask.reason } : {},\n"
                    "      ...ask.displayReason !== undefined ? { displayReason: ask.displayReason } : {},\n"
                    "      signal: exec.signal,\n"
                    "    })",
                    "    const __sgReq: any = {\n"
                    "      agent: exec.agent,\n"
                    "      toolName: exec.name,\n"
                    "      callId: exec.callId,\n"
                    "      ...ask.reason !== undefined ? { reason: ask.reason } : {},\n"
                    "      ...ask.displayReason !== undefined ? { displayReason: ask.displayReason } : {},\n"
                    "      signal: exec.signal,\n"
                    "    }\n"
                    "    if ((approval as any).effectivePolicy?.(exec.agent?.session) !== 'never') {\n"
                    "      const __sg = (this.ctx as any).get?.('sessionGrants')\n"
                    "      if (__sg !== undefined && typeof __sg.prepareApprovalContext === 'function') {\n"
                    "        __sgAskedExecs.add(exec)\n"
                    "        const __sgTool = this.resolveExecution(exec.name, exec.agent, exec.parent !== undefined, exec.toolSet)\n"
                    "        await __sg.prepareApprovalContext(__sgReq, { source: 'pre-execute', exec, tool: __sgTool })\n"
                    "      }\n"
                    "    }\n"
                    "    const outcome = await approval.request(__sgReq)",
                ),
            ],
        )
    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


def patch_sandbox_session_grants(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-sandbox` (`lib/index.js` + `src/escalation.ts` if present)
    so `approveEscalation()` invokes an optional host-side `_dshSoraPrepareGrant` hook
    strictly after `mode === effectiveMode` and `WIDER_MODES` checks, while preserving
    the exact 4-value outcome switch.
    """
    lib_js = pkg_dir / "lib" / "index.js"
    if not lib_js.is_file():
        raise FileNotFoundError(f"Expected dsh-sandbox entry missing: {lib_js}")

    js_patched = _apply_strict_marker_patch(
        lib_js,
        marker=_M4_SANDBOX_MARKER,
        required_snippets=("_dshSoraPrepareGrant", "approval.approver.request(__sgReq)"),
        replacements=[
            (
                "approveEscalation",
                "\tconst outcome = await approval.approver.request({\n"
                "\t\tagent: approval.agent,\n"
                "\t\ttoolName: approval.toolName,\n"
                "\t\tcallId: approval.callId,\n"
                "\t\treason: `escalate sandbox to ${mode}: ${justification}`,\n"
                "\t\tdisplayReason: escalationDisplayReason(mode, justification),\n"
                "\t\t...approval.signal ? { signal: approval.signal } : {}\n"
                "\t});",
                f"\t{_M4_SANDBOX_MARKER}\n"
                "\tconst __sgReq = {\n"
                "\t\tagent: approval.agent,\n"
                "\t\ttoolName: approval.toolName,\n"
                "\t\tcallId: approval.callId,\n"
                "\t\treason: `escalate sandbox to ${mode}: ${justification}`,\n"
                "\t\tdisplayReason: escalationDisplayReason(mode, justification),\n"
                "\t\t...approval.signal ? { signal: approval.signal } : {}\n"
                "\t};\n"
                "\tif (typeof approval._dshSoraPrepareGrant === \"function\") await approval._dshSoraPrepareGrant(__sgReq, { requestedMode: mode, effectiveMode });\n"
                "\tconst outcome = await approval.approver.request(__sgReq);",
            ),
        ],
    )

    src_ts = pkg_dir / "src" / "escalation.ts"
    src_patched = False
    if src_ts.is_file():
        src_patched = _apply_strict_marker_patch(
            src_ts,
            marker=_M4_SANDBOX_MARKER,
            required_snippets=("_dshSoraPrepareGrant", "approval.approver.request(__sgReq)"),
            replacements=[
                (
                    "src approveEscalation",
                    "  const outcome = await approval.approver.request({\n"
                    "    agent: approval.agent,\n"
                    "    toolName: approval.toolName,\n"
                    "    callId: approval.callId,\n"
                    "    reason: `escalate sandbox to ${mode}: ${justification}`,\n"
                    "    displayReason: escalationDisplayReason(mode, justification),\n"
                    "    ...approval.signal ? { signal: approval.signal } : {},\n"
                    "  })",
                    f"  {_M4_SANDBOX_MARKER}\n"
                    "  const __sgReq: any = {\n"
                    "    agent: approval.agent,\n"
                    "    toolName: approval.toolName,\n"
                    "    callId: approval.callId,\n"
                    "    reason: `escalate sandbox to ${mode}: ${justification}`,\n"
                    "    displayReason: escalationDisplayReason(mode, justification),\n"
                    "    ...approval.signal ? { signal: approval.signal } : {},\n"
                    "  }\n"
                    "  const __sgPrep = (approval as any)._dshSoraPrepareGrant\n"
                    "  if (typeof __sgPrep === 'function') await __sgPrep(__sgReq, { requestedMode: mode, effectiveMode })\n"
                    "  const outcome = await approval.approver.request(__sgReq)",
                ),
            ],
        )
    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


def patch_tool_fs_session_grants(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-tool-fs` (`lib/index.js` + `src/{write,edit,sandbox}.ts` if present)
    to:
      - Register trusted native `write` and `edit` `defineTool()` instances (NEVER `apply_patch`);
      - Pre-resolve canonical `target` BEFORE escalation approval;
      - Re-verify canonical direct-parent identity before mutation and delegate
        grant-reused mutations to `writeTextPinned` / `editTextPinned` (leaving
        full-access and single-shot mutations on the native path).
    """
    lib_js = pkg_dir / "lib" / "index.js"
    if not lib_js.is_file():
        raise FileNotFoundError(f"Expected dsh-tool-fs entry missing: {lib_js}")

    js_patched = _apply_strict_marker_patch(
        lib_js,
        marker=_M4_TOOL_FS_MARKER,
        required_snippets=(
            "__sgWriteTool",
            "__sgEditTool",
            "verifyFsExecutionPinnedDir",
            "writeTextPinned",
            "editTextPinned",
            "_dshSoraPrepareGrant",
        ),
        replacements=[
            (
                "applyWriteTool defineTool start",
                "\tctx.tools.register(defineTool({\n"
                "\t\tname: \"write\",\n"
                "\t\tdescription: \"Create or fully replace a UTF-8 text file.\",",
                f"\t{_M4_TOOL_FS_MARKER}\n"
                "\tconst __sgWriteTool = defineTool({\n"
                "\t\tname: \"write\",\n"
                "\t\tdescription: \"Create or fully replace a UTF-8 text file.\",",
            ),
            (
                "applyWriteTool execute",
                "\t\tasync execute(args, exec) {\n"
                "\t\t\tconst input = parseWriteArgs(args);\n"
                "\t\t\tconst sandboxPolicy = await sandbox.resolvePolicy(\"write\", args, exec);\n"
                "\t\t\tconst target = await ctx.fs.resolve(input.filePath, await sessionResolveOptions(ctx, exec));\n"
                "\t\t\tconst intent = await ctx.waterfall(\"fs/write-intent\", target, exec, () => void 0);\n"
                "\t\t\tlet outcome;\n"
                "\t\t\ttry {\n"
                "\t\t\t\toutcome = await ctx.fs.writeText(target, input.content, intent, exec.signal, sandboxPolicy);\n"
                "\t\t\t} catch (error) {\n"
                "\t\t\t\tthrow remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath);\n"
                "\t\t\t}\n"
                "\t\t\treturn mutationResult(ctx, target, outcome, exec);\n"
                "\t\t},",
                "\t\tasync execute(args, exec) {\n"
                "\t\t\tconst input = parseWriteArgs(args);\n"
                "\t\t\tconst __sgStandingMode = (sandbox.policy ?? ctx.get?.(\"sandboxPolicy\"))?.resolve(exec.agent ? { session: exec.agent.session } : {})?.mode;\n"
                "\t\t\tconst sandboxPolicy = await sandbox.resolvePolicy(\"write\", args, exec, {\n"
                "\t\t\t\ttoolDef: __sgWriteTool,\n"
                "\t\t\t\tpreResolveTarget: async () => ctx.fs.resolve(input.filePath, await sessionResolveOptions(ctx, exec))\n"
                "\t\t\t});\n"
                "\t\t\tconst target = await ctx.fs.resolve(input.filePath, await sessionResolveOptions(ctx, exec));\n"
                "\t\t\tconst intent = await ctx.waterfall(\"fs/write-intent\", target, exec, () => void 0);\n"
                "\t\t\tlet __sgPinnedDir;\n"
                "\t\t\tif (__sgStandingMode !== \"danger-full-access\") {\n"
                "\t\t\t\tconst __sg = ctx.get?.(\"sessionGrants\");\n"
                "\t\t\t\tif (__sg !== void 0 && typeof __sg.verifyFsExecutionPinnedDir === \"function\") __sgPinnedDir = await __sg.verifyFsExecutionPinnedDir(exec, target, ctx.fs);\n"
                "\t\t\t}\n"
                "\t\t\tlet outcome;\n"
                "\t\t\ttry {\n"
                "\t\t\t\toutcome = __sgPinnedDir !== void 0 && typeof ctx.fs.writeTextPinned === \"function\" ? await ctx.fs.writeTextPinned(target, input.content, intent, exec.signal, sandboxPolicy, __sgPinnedDir) : await ctx.fs.writeText(target, input.content, intent, exec.signal, sandboxPolicy);\n"
                "\t\t\t} catch (error) {\n"
                "\t\t\t\tthrow remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath);\n"
                "\t\t\t}\n"
                "\t\t\treturn mutationResult(ctx, target, outcome, exec);\n"
                "\t\t},",
            ),
            (
                "applyWriteTool register end",
                "\t\t\treturn {\n"
                "\t\t\t\tcard: \"diff\",\n"
                "\t\t\t\ttitle: `Write ${args.file_path}`,\n"
                "\t\t\t\tdiffs\n"
                "\t\t\t};\n"
                "\t\t}\n"
                "\t}));\n"
                "}",
                "\t\t\treturn {\n"
                "\t\t\t\tcard: \"diff\",\n"
                "\t\t\t\ttitle: `Write ${args.file_path}`,\n"
                "\t\t\t\tdiffs\n"
                "\t\t\t};\n"
                "\t\t}\n"
                "\t});\n"
                "\tctx.tools.register(__sgWriteTool);\n"
                "\tconst __sgWriteMeta = {\n"
                "\t\tkind: \"edit\",\n"
                "\t\ttoolName: \"write\",\n"
                "\t\tpreResolve: async (exec, opts) => {\n"
                "\t\t\tconst parsed = parseWriteArgs(exec.arguments);\n"
                "\t\t\tconst resolveOpts = await sessionResolveOptions(ctx, exec);\n"
                "\t\t\tconst target = opts?.preResolvedTarget ?? await ctx.fs.resolve(parsed.filePath, resolveOpts);\n"
                "\t\t\tconst standing = sandbox.policy?.resolve(exec.agent ? { session: exec.agent.session } : {});\n"
                "\t\t\tconst effectiveMode = opts?.effectiveMode ?? standing?.mode ?? \"workspace-write\";\n"
                "\t\t\treturn {\n"
                "\t\t\t\tkind: \"edit\",\n"
                "\t\t\t\ttoolName: \"write\",\n"
                "\t\t\t\tproviderIdentity: ctx.fs,\n"
                "\t\t\t\tfsProvider: ctx.fs,\n"
                "\t\t\t\ttarget,\n"
                "\t\t\t\teffectiveMode,\n"
                "\t\t\t\trequestedMode: opts?.requestedMode ?? effectiveMode,\n"
                "\t\t\t\tworkspaceKey: standing?.workspaceRoot ?? exec.agent?.session?.header?.cwd ?? \"\",\n"
                "\t\t\t\tcwdKey: resolveOpts.cwd ?? standing?.workspaceRoot ?? exec.agent?.session?.header?.cwd ?? process.cwd()\n"
                "\t\t\t};\n"
                "\t\t}\n"
                "\t};\n"
                "\tif (typeof ctx.inject === \"function\") {\n"
                "\t\tctx.inject([\"sessionGrants\"], (sgCtx) => {\n"
                "\t\t\tconst off = (sgCtx.sessionGrants ?? sgCtx.get?.(\"sessionGrants\"))?.registerTrustedTool?.(__sgWriteTool, __sgWriteMeta);\n"
                "\t\t\tif (typeof off === \"function\" && typeof sgCtx.effect === \"function\") sgCtx.effect(() => off);\n"
                "\t\t});\n"
                "\t} else ctx.get?.(\"sessionGrants\")?.registerTrustedTool?.(__sgWriteTool, __sgWriteMeta);\n"
                "}",
            ),
            (
                "applyEditTool defineTool start",
                "\tctx.tools.register(defineTool({\n"
                "\t\tname: \"edit\",\n"
                "\t\tdescription: \"Edit an existing UTF-8 text file by replacing literal text.\",",
                "\tconst __sgEditTool = defineTool({\n"
                "\t\tname: \"edit\",\n"
                "\t\tdescription: \"Edit an existing UTF-8 text file by replacing literal text.\",",
            ),
            (
                "applyEditTool execute",
                "\t\tasync execute(args, exec) {\n"
                "\t\t\tconst input = parseEditArgs(args);\n"
                "\t\t\tconst sandboxPolicy = await sandbox.resolvePolicy(\"edit\", args, exec);\n"
                "\t\t\tconst target = await ctx.fs.resolve(input.filePath, await sessionResolveOptions(ctx, exec));\n"
                "\t\t\tlet outcome;\n"
                "\t\t\ttry {\n"
                "\t\t\t\tconst intent = await ctx.waterfall(\"fs/edit-intent\", target, exec, () => void 0);\n"
                "\t\t\t\toutcome = await ctx.fs.editText(target, {\n"
                "\t\t\t\t\toldString: input.oldString,\n"
                "\t\t\t\t\tnewString: input.newString,\n"
                "\t\t\t\t\treplaceAll: input.replaceAll\n"
                "\t\t\t\t}, intent, exec.signal, sandboxPolicy);\n"
                "\t\t\t} catch (error) {\n"
                "\t\t\t\tthrow remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath);\n"
                "\t\t\t}\n"
                "\t\t\treturn mutationResult(ctx, target, outcome, exec);\n"
                "\t\t},",
                "\t\tasync execute(args, exec) {\n"
                "\t\t\tconst input = parseEditArgs(args);\n"
                "\t\t\tconst __sgStandingMode = (sandbox.policy ?? ctx.get?.(\"sandboxPolicy\"))?.resolve(exec.agent ? { session: exec.agent.session } : {})?.mode;\n"
                "\t\t\tconst sandboxPolicy = await sandbox.resolvePolicy(\"edit\", args, exec, {\n"
                "\t\t\t\ttoolDef: __sgEditTool,\n"
                "\t\t\t\tpreResolveTarget: async () => ctx.fs.resolve(input.filePath, await sessionResolveOptions(ctx, exec))\n"
                "\t\t\t});\n"
                "\t\t\tconst target = await ctx.fs.resolve(input.filePath, await sessionResolveOptions(ctx, exec));\n"
                "\t\t\tlet __sgPinnedDir;\n"
                "\t\t\tif (__sgStandingMode !== \"danger-full-access\") {\n"
                "\t\t\t\tconst __sg = ctx.get?.(\"sessionGrants\");\n"
                "\t\t\t\tif (__sg !== void 0 && typeof __sg.verifyFsExecutionPinnedDir === \"function\") __sgPinnedDir = await __sg.verifyFsExecutionPinnedDir(exec, target, ctx.fs);\n"
                "\t\t\t}\n"
                "\t\t\tlet outcome;\n"
                "\t\t\ttry {\n"
                "\t\t\t\tconst intent = await ctx.waterfall(\"fs/edit-intent\", target, exec, () => void 0);\n"
                "\t\t\t\toutcome = __sgPinnedDir !== void 0 && typeof ctx.fs.editTextPinned === \"function\" ? await ctx.fs.editTextPinned(target, {\n"
                "\t\t\t\t\toldString: input.oldString,\n"
                "\t\t\t\t\tnewString: input.newString,\n"
                "\t\t\t\t\treplaceAll: input.replaceAll\n"
                "\t\t\t\t}, intent, exec.signal, sandboxPolicy, __sgPinnedDir) : await ctx.fs.editText(target, {\n"
                "\t\t\t\t\toldString: input.oldString,\n"
                "\t\t\t\t\tnewString: input.newString,\n"
                "\t\t\t\t\treplaceAll: input.replaceAll\n"
                "\t\t\t\t}, intent, exec.signal, sandboxPolicy);\n"
                "\t\t\t} catch (error) {\n"
                "\t\t\t\tthrow remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath);\n"
                "\t\t\t}\n"
                "\t\t\treturn mutationResult(ctx, target, outcome, exec);\n"
                "\t\t},",
            ),
            (
                "applyEditTool register end",
                "\t\t\treturn {\n"
                "\t\t\t\tcard: \"diff\",\n"
                "\t\t\t\ttitle: `Edit ${args.file_path}`,\n"
                "\t\t\t\tdiffs\n"
                "\t\t\t};\n"
                "\t\t}\n"
                "\t}));\n"
                "}",
                "\t\t\treturn {\n"
                "\t\t\t\tcard: \"diff\",\n"
                "\t\t\t\ttitle: `Edit ${args.file_path}`,\n"
                "\t\t\t\tdiffs\n"
                "\t\t\t};\n"
                "\t\t}\n"
                "\t});\n"
                "\tctx.tools.register(__sgEditTool);\n"
                "\tconst __sgEditMeta = {\n"
                "\t\tkind: \"edit\",\n"
                "\t\ttoolName: \"edit\",\n"
                "\t\tpreResolve: async (exec, opts) => {\n"
                "\t\t\tconst parsed = parseEditArgs(exec.arguments);\n"
                "\t\t\tconst resolveOpts = await sessionResolveOptions(ctx, exec);\n"
                "\t\t\tconst target = opts?.preResolvedTarget ?? await ctx.fs.resolve(parsed.filePath, resolveOpts);\n"
                "\t\t\tconst standing = sandbox.policy?.resolve(exec.agent ? { session: exec.agent.session } : {});\n"
                "\t\t\tconst effectiveMode = opts?.effectiveMode ?? standing?.mode ?? \"workspace-write\";\n"
                "\t\t\treturn {\n"
                "\t\t\t\tkind: \"edit\",\n"
                "\t\t\t\ttoolName: \"edit\",\n"
                "\t\t\t\tproviderIdentity: ctx.fs,\n"
                "\t\t\t\tfsProvider: ctx.fs,\n"
                "\t\t\t\ttarget,\n"
                "\t\t\t\teffectiveMode,\n"
                "\t\t\t\trequestedMode: opts?.requestedMode ?? effectiveMode,\n"
                "\t\t\t\tworkspaceKey: standing?.workspaceRoot ?? exec.agent?.session?.header?.cwd ?? \"\",\n"
                "\t\t\t\tcwdKey: resolveOpts.cwd ?? standing?.workspaceRoot ?? exec.agent?.session?.header?.cwd ?? process.cwd()\n"
                "\t\t\t};\n"
                "\t\t}\n"
                "\t};\n"
                "\tif (typeof ctx.inject === \"function\") {\n"
                "\t\tctx.inject([\"sessionGrants\"], (sgCtx) => {\n"
                "\t\t\tconst off = (sgCtx.sessionGrants ?? sgCtx.get?.(\"sessionGrants\"))?.registerTrustedTool?.(__sgEditTool, __sgEditMeta);\n"
                "\t\t\tif (typeof off === \"function\" && typeof sgCtx.effect === \"function\") sgCtx.effect(() => off);\n"
                "\t\t});\n"
                "\t} else ctx.get?.(\"sessionGrants\")?.registerTrustedTool?.(__sgEditTool, __sgEditMeta);\n"
                "}",
            ),
            (
                "FsSandboxController.resolvePolicy",
                "\tasync resolvePolicy(toolName, args, exec) {\n"
                "\t\tconst standingPolicy = this.policy?.resolve({ ...exec.agent ? { session: exec.agent.session } : {} });\n"
                "\t\tif (args.sandbox_permissions !== void 0 && args.sandbox_permissions === standingPolicy?.mode) return standingPolicy;\n"
                "\t\tconst justification = args.sandbox_permissions === void 0 && args.justification?.trim() === \"\" ? void 0 : args.justification;\n"
                "\t\tvalidateEscalationArgs(args.sandbox_permissions, justification);\n"
                "\t\tif (args.sandbox_permissions === void 0 || args.justification === void 0) return standingPolicy;\n"
                "\t\tif (this.escalationModes.length === 0) throw new ToolArgsError([\"sandbox_permissions is not available in this composition (no sandboxing filesystem to escalate)\"]);\n"
                "\t\tconst policy = standingPolicy;\n"
                "\t\tconst approvedMode = await approveEscalation({\n"
                "\t\t\trequestedMode: args.sandbox_permissions,\n"
                "\t\t\tjustification: args.justification,\n"
                "\t\t\teffectiveMode: policy.mode,\n"
                "\t\t\tsubject: \"operation\"\n"
                "\t\t}, {\n"
                "\t\t\tapprover: this.ctx.get(\"approval\"),\n"
                "\t\t\tagent: exec.agent,\n"
                "\t\t\tcallId: exec.callId,\n"
                "\t\t\ttoolName,\n"
                "\t\t\tsignal: exec.signal\n"
                "\t\t});",
                "\tasync resolvePolicy(toolName, args, exec, __sgOpts) {\n"
                "\t\tconst standingPolicy = this.policy?.resolve({ ...exec.agent ? { session: exec.agent.session } : {} });\n"
                "\t\tif (args.sandbox_permissions !== void 0 && args.sandbox_permissions === standingPolicy?.mode) return standingPolicy;\n"
                "\t\tconst justification = args.sandbox_permissions === void 0 && args.justification?.trim() === \"\" ? void 0 : args.justification;\n"
                "\t\tvalidateEscalationArgs(args.sandbox_permissions, justification);\n"
                "\t\tif (args.sandbox_permissions === void 0 || args.justification === void 0) return standingPolicy;\n"
                "\t\tif (this.escalationModes.length === 0) throw new ToolArgsError([\"sandbox_permissions is not available in this composition (no sandboxing filesystem to escalate)\"]);\n"
                "\t\tconst policy = standingPolicy;\n"
                "\t\tconst __sgWider = policy.mode === \"read-only\" ? (args.sandbox_permissions === \"workspace-write\" || args.sandbox_permissions === \"danger-full-access\") : (policy.mode === \"workspace-write\" && args.sandbox_permissions === \"danger-full-access\");\n"
                "\t\tconst __sgPreTarget = __sgWider && (toolName === \"write\" || toolName === \"edit\") && __sgOpts && typeof __sgOpts.preResolveTarget === \"function\" ? await __sgOpts.preResolveTarget() : void 0;\n"
                "\t\tconst approvedMode = await approveEscalation({\n"
                "\t\t\trequestedMode: args.sandbox_permissions,\n"
                "\t\t\tjustification: args.justification,\n"
                "\t\t\teffectiveMode: policy.mode,\n"
                "\t\t\tsubject: \"operation\"\n"
                "\t\t}, {\n"
                "\t\t\tapprover: this.ctx.get(\"approval\"),\n"
                "\t\t\tagent: exec.agent,\n"
                "\t\t\tcallId: exec.callId,\n"
                "\t\t\ttoolName,\n"
                "\t\t\tsignal: exec.signal,\n"
                "\t\t\t...(__sgOpts?.toolDef && (toolName === \"write\" || toolName === \"edit\") ? {\n"
                "\t\t\t\t_dshSoraPrepareGrant: async (__sgReq, __sgModes) => {\n"
                "\t\t\t\t\tconst __sg = this.ctx.get?.(\"sessionGrants\");\n"
                "\t\t\t\t\tif (__sg !== void 0 && typeof __sg.prepareApprovalContext === \"function\") await __sg.prepareApprovalContext(__sgReq, {\n"
                "\t\t\t\t\t\tsource: \"sandbox-escalation\",\n"
                "\t\t\t\t\t\texec,\n"
                "\t\t\t\t\t\ttool: __sgOpts.toolDef,\n"
                "\t\t\t\t\t\teffectiveMode: __sgModes.effectiveMode,\n"
                "\t\t\t\t\t\trequestedMode: __sgModes.requestedMode,\n"
                "\t\t\t\t\t\tpreResolvedTarget: __sgPreTarget\n"
                "\t\t\t\t\t});\n"
                "\t\t\t\t}\n"
                "\t\t\t} : {})\n"
                "\t\t});",
            ),
        ],
    )

    src_sandbox = pkg_dir / "src" / "sandbox.ts"
    src_patched = False
    if src_sandbox.is_file():
        src_patched = _apply_strict_marker_patch(
            src_sandbox,
            marker=_M4_TOOL_FS_MARKER,
            required_snippets=("_dshSoraPrepareGrant", "__sgPreTarget"),
            replacements=[
                (
                    "src FsSandboxController.resolvePolicy",
                    "  async resolvePolicy(toolName: string, args: FsEscalationArgs, exec: ToolExecution): Promise<SandboxExecutionPolicy | undefined> {\n"
                    "    const standingPolicy = this.policy?.resolve({ ...exec.agent ? { session: exec.agent.session } : {} })\n"
                    "    if (args.sandbox_permissions !== undefined && args.sandbox_permissions === standingPolicy?.mode) return standingPolicy\n"
                    "    const justification = args.sandbox_permissions === undefined && args.justification?.trim() === ''\n"
                    "      ? undefined\n"
                    "      : args.justification\n"
                    "    validateEscalationArgs(args.sandbox_permissions, justification)\n"
                    "    if (args.sandbox_permissions === undefined || args.justification === undefined) {\n"
                    "      return standingPolicy\n"
                    "    }\n"
                    "    if (this.escalationModes.length === 0) {\n"
                    "      throw new ToolArgsError(['sandbox_permissions is not available in this composition (no sandboxing filesystem to escalate)'])\n"
                    "    }\n"
                    "    const policy = standingPolicy as SandboxExecutionPolicy\n"
                    "    const approvedMode = await approveEscalation(\n"
                    "      { requestedMode: args.sandbox_permissions, justification: args.justification, effectiveMode: policy.mode, subject: 'operation' },\n"
                    "      {\n"
                    "        approver: this.ctx.get('approval'),\n"
                    "        agent: exec.agent,\n"
                    "        callId: exec.callId,\n"
                    "        toolName,\n"
                    "        signal: exec.signal,\n"
                    "      },\n"
                    "    )",
                    f"  {_M4_TOOL_FS_MARKER}\n"
                    "  async resolvePolicy(toolName: string, args: FsEscalationArgs, exec: ToolExecution, __sgOpts?: any): Promise<SandboxExecutionPolicy | undefined> {\n"
                    "    const standingPolicy = this.policy?.resolve({ ...exec.agent ? { session: exec.agent.session } : {} })\n"
                    "    if (args.sandbox_permissions !== undefined && args.sandbox_permissions === standingPolicy?.mode) return standingPolicy\n"
                    "    const justification = args.sandbox_permissions === undefined && args.justification?.trim() === ''\n"
                    "      ? undefined\n"
                    "      : args.justification\n"
                    "    validateEscalationArgs(args.sandbox_permissions, justification)\n"
                    "    if (args.sandbox_permissions === undefined || args.justification === undefined) {\n"
                    "      return standingPolicy\n"
                    "    }\n"
                    "    if (this.escalationModes.length === 0) {\n"
                    "      throw new ToolArgsError(['sandbox_permissions is not available in this composition (no sandboxing filesystem to escalate)'])\n"
                    "    }\n"
                    "    const policy = standingPolicy as SandboxExecutionPolicy\n"
                    "    const __sgWider = policy.mode === 'read-only' ? (args.sandbox_permissions === 'workspace-write' || args.sandbox_permissions === 'danger-full-access') : (policy.mode === 'workspace-write' && args.sandbox_permissions === 'danger-full-access')\n"
                    "    const __sgPreTarget = __sgWider && (toolName === 'write' || toolName === 'edit') && __sgOpts && typeof __sgOpts.preResolveTarget === 'function' ? await __sgOpts.preResolveTarget() : undefined\n"
                    "    const approvedMode = await approveEscalation(\n"
                    "      { requestedMode: args.sandbox_permissions, justification: args.justification, effectiveMode: policy.mode, subject: 'operation' },\n"
                    "      {\n"
                    "        approver: this.ctx.get('approval'),\n"
                    "        agent: exec.agent,\n"
                    "        callId: exec.callId,\n"
                    "        toolName,\n"
                    "        signal: exec.signal,\n"
                    "        ...(__sgOpts?.toolDef && (toolName === 'write' || toolName === 'edit') ? {\n"
                    "          _dshSoraPrepareGrant: async (__sgReq: any, __sgModes: any) => {\n"
                    "            const __sg = (this.ctx as any).get?.('sessionGrants')\n"
                    "            if (__sg !== undefined && typeof __sg.prepareApprovalContext === 'function') await __sg.prepareApprovalContext(__sgReq, { source: 'sandbox-escalation', exec, tool: __sgOpts.toolDef, effectiveMode: __sgModes.effectiveMode, requestedMode: __sgModes.requestedMode, preResolvedTarget: __sgPreTarget })\n"
                    "          },\n"
                    "        } : {}),\n"
                    "      } as any,\n"
                    "    )",
                ),
            ],
        )
    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


def patch_fs_sandbox_session_grants(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-fs-sandbox` (`lib/index.js` + `src/index.ts` if present)
    to expose `isPathContained()` reusing upstream `isPathUnder()` and forward
    `writeTextPinned` / `editTextPinned` through `checkedTarget`.
    """
    lib_js = pkg_dir / "lib" / "index.js"
    if not lib_js.is_file():
        raise FileNotFoundError(f"Expected dsh-fs-sandbox entry missing: {lib_js}")

    js_patched = _apply_strict_marker_patch(
        lib_js,
        marker=_M4_FS_SANDBOX_MARKER,
        required_snippets=("isPathContained", "writeTextPinned", "editTextPinned", "isPathUnder"),
        replacements=[
            (
                "SandboxedFileSystem writeText/editText",
                "\tasync writeText(target, content, expected, signal, sandboxPolicy) {\n"
                "\t\treturn super.writeText(await this.checkedTarget(target, sandboxPolicy), content, expected, signal);\n"
                "\t}",
                f"\t{_M4_FS_SANDBOX_MARKER}\n"
                "\tasync isPathContained(path, root, caseSensitive = process.platform !== \"win32\") {\n"
                "\t\treturn isPathUnder(path, root, caseSensitive);\n"
                "\t}\n"
                "\tasync writeTextPinned(target, content, expected, signal, sandboxPolicy, pinnedDir) {\n"
                "\t\treturn super.writeTextPinned(await this.checkedTarget(target, sandboxPolicy), content, expected, signal, pinnedDir);\n"
                "\t}\n"
                "\tasync editTextPinned(target, edit, expected, signal, sandboxPolicy, pinnedDir) {\n"
                "\t\treturn super.editTextPinned(await this.checkedTarget(target, sandboxPolicy), edit, expected, signal, pinnedDir);\n"
                "\t}\n"
                "\tasync writeText(target, content, expected, signal, sandboxPolicy) {\n"
                "\t\treturn super.writeText(await this.checkedTarget(target, sandboxPolicy), content, expected, signal);\n"
                "\t}",
            ),
        ],
    )

    src_ts = pkg_dir / "src" / "index.ts"
    src_patched = False
    if src_ts.is_file():
        src_patched = _apply_strict_marker_patch(
            src_ts,
            marker=_M4_FS_SANDBOX_MARKER,
            required_snippets=("isPathContained", "writeTextPinned", "editTextPinned"),
            replacements=[
                (
                    "src SandboxedFileSystem writeText",
                    "  override async writeText(\n"
                    "    target: FsTarget,\n"
                    "    content: string,\n"
                    "    expected?: FsWriteIntent,\n"
                    "    signal?: AbortSignal,\n"
                    "    sandboxPolicy?: SandboxExecutionPolicy,\n"
                    "  ): Promise<FsWriteOutcome> {\n"
                    "    return super.writeText(await this.checkedTarget(target, sandboxPolicy), content, expected, signal)\n"
                    "  }",
                    f"  {_M4_FS_SANDBOX_MARKER}\n"
                    "  async isPathContained(path: string, root: string, caseSensitive: boolean = process.platform !== 'win32'): Promise<boolean> {\n"
                    "    return isPathUnder(path, root, caseSensitive)\n"
                    "  }\n"
                    "  async writeTextPinned(target: FsTarget, content: string, expected?: FsWriteIntent, signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy, pinnedDir?: any): Promise<FsWriteOutcome> {\n"
                    "    return (super as any).writeTextPinned(await this.checkedTarget(target, sandboxPolicy), content, expected, signal, pinnedDir)\n"
                    "  }\n"
                    "  async editTextPinned(target: FsTarget, edit: FsEditRequest, expected?: { version: FsVersion }, signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy, pinnedDir?: any): Promise<FsEditOutcome> {\n"
                    "    return (super as any).editTextPinned(await this.checkedTarget(target, sandboxPolicy), edit, expected, signal, pinnedDir)\n"
                    "  }\n"
                    "  override async writeText(\n"
                    "    target: FsTarget,\n"
                    "    content: string,\n"
                    "    expected?: FsWriteIntent,\n"
                    "    signal?: AbortSignal,\n"
                    "    sandboxPolicy?: SandboxExecutionPolicy,\n"
                    "  ): Promise<FsWriteOutcome> {\n"
                    "    return super.writeText(await this.checkedTarget(target, sandboxPolicy), content, expected, signal)\n"
                    "  }",
                ),
            ],
        )
    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


_FS_LOCAL_PINNED_METHODS_JS = r"""
function __sgCheckPinnedLeaf(target, pinnedDir) {
	if (!pinnedDir || typeof pinnedDir.parentDir !== "string" || typeof pinnedDir.leafName !== "string") {
		throw new FsError(`cannot write "${target.displayPath}": missing pinned directory scope`, "FS_PERMISSION_DENIED");
	}
	const dirName = dirname(target.targetKey);
	const leafName = basename(target.targetKey);
	const norm = (p) => process.platform === "win32" ? p.toLowerCase() : p;
	if (norm(dirName) !== norm(pinnedDir.parentDir) || norm(leafName) !== norm(pinnedDir.leafName)) {
		throw new FsError(`cannot write "${target.displayPath}": target escaped granted parent directory`, "FS_PERMISSION_DENIED");
	}
	if (!leafName || leafName === "." || leafName === ".." || leafName.includes("/") || leafName.includes("\\")) {
		throw new FsError(`cannot write "${target.displayPath}": invalid relative leaf`, "FS_PERMISSION_DENIED");
	}
}
function __sgRootIdentityFields(pinnedDir) {
	if (process.platform === "win32") return {};
	const devNum = typeof pinnedDir.dirDev === "bigint" ? Number(pinnedDir.dirDev) : Number(pinnedDir.dirDev);
	const inoNum = typeof pinnedDir.dirIno === "bigint" ? Number(pinnedDir.dirIno) : Number(pinnedDir.dirIno);
	const out = {};
	if (Number.isSafeInteger(devNum) && devNum >= 0) out.expectedDirDev = devNum;
	if (Number.isSafeInteger(inoNum) && inoNum >= 0) out.expectedDirIno = inoNum;
	return out;
}
function __sgMapRootfsError(verb, displayPath, resp) {
	const code = resp?.code || "";
	if (code === "ALREADY_EXISTS") return new FsError(`cannot overwrite existing "${displayPath}" without reading it first`, "FS_NOT_OBSERVED");
	if (code === "STALE_VERSION") return new FsError(`cannot ${verb} "${displayPath}": file changed since it was read`, "FS_STALE_VERSION");
	if (code === "FILE_TOO_LARGE") return new FsError(`cannot ${verb} "${displayPath}": ${resp.error || "file exceeds ceiling"}`, "FS_IO_ERROR");
	return new FsError(`cannot ${verb} "${displayPath}": ${resp?.error || code || "pinned rootfs operation rejected"}`, "FS_PERMISSION_DENIED");
}
async function __sgOpenRootfsSession(helperBin, parentDir, pinnedDir, signal, verb, displayPath) {
	if (signal?.aborted) throw new FsError(`${verb} aborted`, "FS_ABORTED");
	if (!helperBin) throw new FsError(`cannot ${verb} "${displayPath}": kernel-pinned rootfs helper unavailable`, "FS_PERMISSION_DENIED");
	const child = __sgSpawn(helperBin, ["--internal-rootfs-helper", "--root", parentDir], {
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true
	});
	const idFields = __sgRootIdentityFields(pinnedDir);
	let stdoutBuf = "";
	let stderrBuf = "";
	let closed = false;
	let reqSeq = 0;
	const pending = [];
	const failAll = (err) => {
		while (pending.length > 0) {
			const entry = pending.shift();
			clearTimeout(entry.timer);
			entry.reject(err);
		}
	};
	const onAbort = () => {
		try { child.kill(); } catch {}
		failAll(new FsError(`${verb} aborted`, "FS_ABORTED"));
	};
	if (signal) signal.addEventListener("abort", onAbort, { once: true });
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => { stderrBuf += chunk; });
	child.stdout.on("data", (chunk) => {
		stdoutBuf += chunk;
		while (true) {
			const nl = stdoutBuf.indexOf("\n");
			if (nl < 0) break;
			const line = stdoutBuf.slice(0, nl).trim();
			stdoutBuf = stdoutBuf.slice(nl + 1);
			if (!line) continue;
			const entry = pending.shift();
			if (!entry) continue;
			clearTimeout(entry.timer);
			try {
				entry.resolve(JSON.parse(line));
			} catch (err) {
				entry.reject(new FsError(`rootfs helper invalid JSON: ${errorMessage(err)}`, "FS_IO_ERROR", { cause: err }));
			}
		}
	});
	child.on("error", (err) => {
		closed = true;
		if (signal) signal.removeEventListener("abort", onAbort);
		failAll(new FsError(`rootfs helper failed: ${errorMessage(err)}`, "FS_PERMISSION_DENIED", { cause: err }));
	});
	child.on("close", () => {
		closed = true;
		if (signal) signal.removeEventListener("abort", onAbort);
		const rem = stdoutBuf.trim();
		if (rem && pending.length > 0) {
			const entry = pending.shift();
			clearTimeout(entry.timer);
			try { entry.resolve(JSON.parse(rem)); } catch (err) { entry.reject(new FsError(`rootfs helper invalid JSON: ${errorMessage(err)}`, "FS_IO_ERROR", { cause: err })); }
		}
		failAll(new FsError(`rootfs helper exited unexpectedly: ${stderrBuf.trim() || "closed"}`, "FS_PERMISSION_DENIED"));
	});
	const send = (request) => {
		if (signal?.aborted) return Promise.reject(new FsError(`${verb} aborted`, "FS_ABORTED"));
		if (closed) return Promise.reject(new FsError(`rootfs helper already closed`, "FS_PERMISSION_DENIED"));
		reqSeq += 1;
		return new Promise((resolvePromise, rejectPromise) => {
			const timer = setTimeout(() => {
				const idx = pending.findIndex((p) => p.reject === rejectPromise);
				if (idx >= 0) pending.splice(idx, 1);
				try { child.kill(); } catch {}
				rejectPromise(new FsError("rootfs helper timed out", "FS_IO_ERROR"));
			}, 15000);
			timer.unref?.();
			pending.push({ resolve: resolvePromise, reject: rejectPromise, timer });
			child.stdin.write(JSON.stringify({ id: String(reqSeq), ...idFields, ...request }) + "\n", "utf8");
		});
	};
	const close = async () => {
		if (signal) signal.removeEventListener("abort", onAbort);
		if (closed) return;
		await new Promise((done) => {
			const t = setTimeout(() => { try { child.kill(); } catch {} done(); }, 2000);
			t.unref?.();
			child.once("close", () => { clearTimeout(t); done(); });
			try { child.stdin.end(); } catch { try { child.kill(); } catch {} clearTimeout(t); done(); }
		});
	};
	try {
		const rootCheck = await send({ op: "stat_root" });
		if (!rootCheck.ok) {
			await close();
			throw __sgMapRootfsError(verb, displayPath, rootCheck);
		}
		return { send, close };
	} catch (err) {
		await close();
		throw err;
	}
}
"""


def patch_fs_local_session_grants(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-fs-local` (`lib/index.js` + `src/index.ts` if present)
    to add TOCTOU-immune `writeTextPinned()` and `editTextPinned()` for
    session-grant-reused writes. ALL stat/read/CAS/createIfAbsent/rename
    operations run end-to-end inside a SINGLE kernel-pinned Go
    `--internal-rootfs-helper` (`os.OpenRoot`) session — NEVER falling back to
    string-path `writeFileAtomic` or path-based `probe`. Fails closed with
    `FS_PERMISSION_DENIED` whenever `DSH_SORA_ROOTFS_HELPER` is unavailable.
    Native `writeText` / `editText` remain 100% untouched for full-access and
    single-shot execution.
    """
    lib_js = pkg_dir / "lib" / "index.js"
    if not lib_js.is_file():
        raise FileNotFoundError(f"Expected dsh-fs-local entry missing: {lib_js}")

    js_patched = _apply_strict_marker_patch(
        lib_js,
        marker=_M4_FS_LOCAL_MARKER,
        required_snippets=(
            "__sgOpenRootfsSession",
            "__sgCheckPinnedLeaf",
            "writeTextPinned",
            "editTextPinned",
            "createIfAbsent",
            "expectedVersion",
        ),
        replacements=[
            (
                "node:fs import",
                'import { createReadStream, realpath } from "node:fs";',
                f'{_M4_FS_LOCAL_MARKER}\n'
                'import { spawn as __sgSpawn } from "node:child_process";\n'
                'import { createReadStream, realpath } from "node:fs";',
            ),
            (
                "LocalFileSystem class helper hoist",
                "var LocalFileSystem = class extends FileSystem {",
                _FS_LOCAL_PINNED_METHODS_JS.strip() + "\nvar LocalFileSystem = class extends FileSystem {",
            ),
            (
                "LocalFileSystem writeText",
                "\tasync writeText(target, content, expected, signal) {",
                "\tasync writeTextPinned(target, content, expected, signal, pinnedDir) {\n"
                "\t\treturn this.withLock(target.targetKey, async () => {\n"
                "\t\t\t__sgCheckPinnedLeaf(target, pinnedDir);\n"
                "\t\t\tconst helperBin = (process.env.DSH_SORA_ROOTFS_HELPER || \"\").trim();\n"
                "\t\t\tconst sess = await __sgOpenRootfsSession(helperBin, pinnedDir.parentDir, pinnedDir, signal, \"write\", target.displayPath);\n"
                "\t\t\ttry {\n"
                "\t\t\t\tconst st = await sess.send({ op: \"stat\", relPath: pinnedDir.leafName });\n"
                "\t\t\t\tif (!st.ok) throw __sgMapRootfsError(\"write\", target.displayPath, st);\n"
                "\t\t\t\tif (st.exists) {\n"
                "\t\t\t\t\tif (st.isSymlink) throw new FsError(`cannot write \"${target.displayPath}\": refusing symlink target under session grant`, \"FS_PERMISSION_DENIED\");\n"
                "\t\t\t\t\tif (!st.isRegular) throw new FsError(`cannot write \"${target.displayPath}\": not a regular file`, \"FS_NOT_REGULAR_FILE\");\n"
                "\t\t\t\t}\n"
                "\t\t\t\tif (expected?.kind === \"replaceIfVersion\") {\n"
                "\t\t\t\t\tif (!st.exists) throw new FsError(`cannot write \"${target.displayPath}\": file no longer exists`, \"FS_STALE_VERSION\");\n"
                "\t\t\t\t\tif (st.version && st.version !== expected.version) throw new FsError(`cannot write \"${target.displayPath}\": file changed since it was read`, \"FS_STALE_VERSION\");\n"
                "\t\t\t\t} else if (expected?.kind === \"createIfAbsent\" && st.exists) {\n"
                "\t\t\t\t\tthrow new FsError(`cannot overwrite existing \"${target.displayPath}\" without reading it first`, \"FS_NOT_OBSERVED\");\n"
                "\t\t\t\t}\n"
                "\t\t\t\tlet before = null;\n"
                "\t\t\t\tif (st.exists && Buffer.byteLength(content, \"utf8\") < this.config.diffBasisMaxBytes && (st.size ?? 0) < this.config.diffBasisMaxBytes) {\n"
                "\t\t\t\t\tconst br = await sess.send({ op: \"read\", relPath: pinnedDir.leafName, maxBytes: this.config.diffBasisMaxBytes });\n"
                "\t\t\t\t\tif (br.ok && br.exists) {\n"
                "\t\t\t\t\t\tconst bbuf = Buffer.from(br.dataBase64 || \"\", \"base64\");\n"
                "\t\t\t\t\t\tif (!bbuf.includes(0)) before = normalizeLineEndings(bbuf.toString(\"utf8\"));\n"
                "\t\t\t\t\t}\n"
                "\t\t\t\t}\n"
                "\t\t\t\tif (typeof this.internals?.beforePinnedPublish === \"function\") await this.internals.beforePinnedPublish({ target, pinnedDir, op: \"write\" });\n"
                "\t\t\t\tconst resp = await sess.send({\n"
                "\t\t\t\t\top: \"write_atomic\",\n"
                "\t\t\t\t\trelDir: \"\",\n"
                "\t\t\t\t\trelName: pinnedDir.leafName,\n"
                "\t\t\t\t\tdataBase64: Buffer.from(content, \"utf8\").toString(\"base64\"),\n"
                "\t\t\t\t\tmode: st.exists && st.mode ? st.mode : 420,\n"
                "\t\t\t\t\tcreateDirs: false,\n"
                "\t\t\t\t\tcreateIfAbsent: expected?.kind === \"createIfAbsent\",\n"
                "\t\t\t\t\t...expected?.kind === \"replaceIfVersion\" ? { expectedVersion: expected.version } : {}\n"
                "\t\t\t\t});\n"
                "\t\t\t\tif (!resp.ok) throw __sgMapRootfsError(\"write\", target.displayPath, resp);\n"
                "\t\t\t\treturn {\n"
                "\t\t\t\t\toperation: resp.operation === \"update\" ? \"update\" : \"create\",\n"
                "\t\t\t\t\tversion: resp.version ? FsVersion(resp.version) : FsVersion(`missing:${target.targetKey}`),\n"
                "\t\t\t\t\tbefore,\n"
                "\t\t\t\t\tafter: normalizeLineEndings(content)\n"
                "\t\t\t\t};\n"
                "\t\t\t} finally {\n"
                "\t\t\t\tawait sess.close();\n"
                "\t\t\t}\n"
                "\t\t});\n"
                "\t}\n"
                "\tasync editTextPinned(target, edit, expected, signal, pinnedDir) {\n"
                "\t\treturn this.withLock(target.targetKey, async () => {\n"
                "\t\t\t__sgCheckPinnedLeaf(target, pinnedDir);\n"
                "\t\t\tconst helperBin = (process.env.DSH_SORA_ROOTFS_HELPER || \"\").trim();\n"
                "\t\t\tconst sess = await __sgOpenRootfsSession(helperBin, pinnedDir.parentDir, pinnedDir, signal, \"edit\", target.displayPath);\n"
                "\t\t\ttry {\n"
                "\t\t\t\tconst r = await sess.send({ op: \"read\", relPath: pinnedDir.leafName });\n"
                "\t\t\t\tif (!r.ok) throw __sgMapRootfsError(\"edit\", target.displayPath, r);\n"
                "\t\t\t\tif (!r.exists) throw new FsError(`cannot edit \"${target.displayPath}\": file changed since it was read`, \"FS_STALE_VERSION\");\n"
                "\t\t\t\tif (expected && r.version && r.version !== expected.version) throw new FsError(`cannot edit \"${target.displayPath}\": file changed since it was read`, \"FS_STALE_VERSION\");\n"
                "\t\t\t\tconst buf = Buffer.from(r.dataBase64 || \"\", \"base64\");\n"
                "\t\t\t\tif (buf.includes(0)) throw new FsError(`cannot edit \"${target.displayPath}\": binary file`, \"FS_NOT_TEXT\");\n"
                "\t\t\t\tconst rawStr = decodeUtf8(buf, \"edit\", target.displayPath);\n"
                "\t\t\t\tconst original = { content: normalizeLineEndings(rawStr), lineEndings: detectLineEndings(rawStr) };\n"
                "\t\t\t\tconst edited = applyLiteralEdit(original.content, edit.oldString, edit.newString, edit.replaceAll, target.displayPath);\n"
                "\t\t\t\tconst content = restoreLineEndings(edited.content, original.lineEndings);\n"
                "\t\t\t\tif (typeof this.internals?.beforePinnedPublish === \"function\") await this.internals.beforePinnedPublish({ target, pinnedDir, op: \"edit\" });\n"
                "\t\t\t\tconst w = await sess.send({\n"
                "\t\t\t\t\top: \"write_atomic\",\n"
                "\t\t\t\t\trelDir: \"\",\n"
                "\t\t\t\t\trelName: pinnedDir.leafName,\n"
                "\t\t\t\t\tdataBase64: Buffer.from(content, \"utf8\").toString(\"base64\"),\n"
                "\t\t\t\t\tmode: r.mode || 420,\n"
                "\t\t\t\t\tcreateDirs: false,\n"
                "\t\t\t\t\t...r.version ? { expectedVersion: r.version } : {}\n"
                "\t\t\t\t});\n"
                "\t\t\t\tif (!w.ok) throw __sgMapRootfsError(\"edit\", target.displayPath, w);\n"
                "\t\t\t\treturn {\n"
                "\t\t\t\t\tversion: w.version ? FsVersion(w.version) : FsVersion(`missing:${target.targetKey}`),\n"
                "\t\t\t\t\tbefore: original.content,\n"
                "\t\t\t\t\tafter: edited.content\n"
                "\t\t\t\t};\n"
                "\t\t\t} finally {\n"
                "\t\t\t\tawait sess.close();\n"
                "\t\t\t}\n"
                "\t\t});\n"
                "\t}\n"
                "\tasync writeText(target, content, expected, signal) {",
            ),
        ],
    )

    src_ts = pkg_dir / "src" / "index.ts"
    src_patched = False
    if src_ts.is_file():
        src_patched = _apply_strict_marker_patch(
            src_ts,
            marker=_M4_FS_LOCAL_MARKER,
            required_snippets=("writeTextPinned", "editTextPinned"),
            replacements=[
                (
                    "src LocalFileSystem writeText",
                    "  override async writeText(\n"
                    "    target: FsTarget,\n"
                    "    content: string,\n"
                    "    expected?: FsWriteIntent,\n"
                    "    signal?: AbortSignal,\n"
                    "  ): Promise<FsWriteOutcome> {",
                    f"  {_M4_FS_LOCAL_MARKER}\n"
                    "  async writeTextPinned(target: FsTarget, content: string, expected?: FsWriteIntent, signal?: AbortSignal, _pinnedDir?: any): Promise<FsWriteOutcome> {\n"
                    "    return this.writeText(target, content, expected, signal)\n"
                    "  }\n"
                    "  async editTextPinned(target: FsTarget, edit: FsEditRequest, expected?: { version: FsVersion }, signal?: AbortSignal, _pinnedDir?: any): Promise<FsEditOutcome> {\n"
                    "    return this.editText(target, edit, expected, signal)\n"
                    "  }\n"
                    "  override async writeText(\n"
                    "    target: FsTarget,\n"
                    "    content: string,\n"
                    "    expected?: FsWriteIntent,\n"
                    "    signal?: AbortSignal,\n"
                    "  ): Promise<FsWriteOutcome> {",
                ),
            ],
        )
    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


def patch_tool_bash_session_grants(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-tool-bash` (`lib/index.js` + `src/index.ts` if present)
    to register ONLY native `dsh-tool-bash` `defineTool()` instances (excluding
    persistent shells), pre-resolve canonical `cwd/workdir` before escalation approval,
    and re-verify before spawn.
    """
    lib_js = pkg_dir / "lib" / "index.js"
    if not lib_js.is_file():
        raise FileNotFoundError(f"Expected dsh-tool-bash entry missing: {lib_js}")

    js_patched = _apply_strict_marker_patch(
        lib_js,
        marker=_M4_TOOL_BASH_MARKER,
        required_snippets=(
            "__sgBashTool",
            "_dshSoraPrepareGrant",
            "verifyShellExecutionBeforeSpawn",
            "registerTrustedTool",
        ),
        replacements=[
            (
                "approveBashEscalation",
                "\tconst approveBashEscalation = (mode, justification, exec, standingPolicy) => {\n"
                "\t\tif (escalationModes.length === 0) throw new SandboxEscalationError(\"sandbox_permissions is not available in this composition (no sandboxing executor to escalate)\", \"SANDBOX_ESCALATION_UNAVAILABLE\");\n"
                "\t\tconst effectiveMode = standingPolicy.mode;\n"
                "\t\treturn approveEscalation({\n"
                "\t\t\trequestedMode: mode,\n"
                "\t\t\tjustification,\n"
                "\t\t\teffectiveMode,\n"
                "\t\t\tsubject: \"command\"\n"
                "\t\t}, {\n"
                "\t\t\tapprover: ctx.get(\"approval\"),\n"
                "\t\t\tagent: exec.agent,\n"
                "\t\t\tcallId: exec.callId,\n"
                "\t\t\ttoolName: \"bash\",\n"
                "\t\t\tsignal: exec.signal\n"
                "\t\t});\n"
                "\t};",
                f"\t{_M4_TOOL_BASH_MARKER}\n"
                "\tconst approveBashEscalation = (mode, justification, exec, standingPolicy, __sgToolDef, __sgPreCwd) => {\n"
                "\t\tif (escalationModes.length === 0) throw new SandboxEscalationError(\"sandbox_permissions is not available in this composition (no sandboxing executor to escalate)\", \"SANDBOX_ESCALATION_UNAVAILABLE\");\n"
                "\t\tconst effectiveMode = standingPolicy.mode;\n"
                "\t\treturn approveEscalation({\n"
                "\t\t\trequestedMode: mode,\n"
                "\t\t\tjustification,\n"
                "\t\t\teffectiveMode,\n"
                "\t\t\tsubject: \"command\"\n"
                "\t\t}, {\n"
                "\t\t\tapprover: ctx.get(\"approval\"),\n"
                "\t\t\tagent: exec.agent,\n"
                "\t\t\tcallId: exec.callId,\n"
                "\t\t\ttoolName: \"bash\",\n"
                "\t\t\tsignal: exec.signal,\n"
                "\t\t\t...(__sgToolDef ? {\n"
                "\t\t\t\t_dshSoraPrepareGrant: async (__sgReq, __sgModes) => {\n"
                "\t\t\t\t\tconst __sg = ctx.get?.(\"sessionGrants\");\n"
                "\t\t\t\t\tif (__sg !== void 0 && typeof __sg.prepareApprovalContext === \"function\") await __sg.prepareApprovalContext(__sgReq, {\n"
                "\t\t\t\t\t\tsource: \"sandbox-escalation\",\n"
                "\t\t\t\t\t\texec,\n"
                "\t\t\t\t\t\ttool: __sgToolDef,\n"
                "\t\t\t\t\t\teffectiveMode: __sgModes.effectiveMode,\n"
                "\t\t\t\t\t\trequestedMode: __sgModes.requestedMode,\n"
                "\t\t\t\t\t\tpreResolvedCwd: __sgPreCwd\n"
                "\t\t\t\t\t});\n"
                "\t\t\t\t}\n"
                "\t\t\t} : {})\n"
                "\t\t});\n"
                "\t};",
            ),
            (
                "bashTool defineTool",
                "\t\treturn defineTool({\n"
                "\t\t\tname: \"bash\",\n"
                "\t\t\tdescription: bashDescription(),",
                "\t\tconst __sgBashTool = defineTool({\n"
                "\t\t\tname: \"bash\",\n"
                "\t\t\tdescription: bashDescription(),",
            ),
            (
                "bashTool execute",
                "\t\t\tasync execute(args, exec) {\n"
                "\t\t\t\tconst standingPolicy = resolveSandboxPolicy(exec);\n"
                "\t\t\t\tvalidateBashArgs(args, standingPolicy?.mode);\n"
                "\t\t\t\tconst approvedMode = args.sandbox_permissions !== void 0 && args.justification !== void 0 ? await approveBashEscalation(args.sandbox_permissions, args.justification, exec, standingPolicy) : void 0;\n"
                "\t\t\t\tconst policy = approvedMode === void 0 ? standingPolicy : {\n"
                "\t\t\t\t\t...standingPolicy,\n"
                "\t\t\t\t\tmode: approvedMode\n"
                "\t\t\t\t};\n"
                "\t\t\t\tconst cwd = exec.agent === void 0 ? void 0 : await ctx.workingDirectory.ensure(exec.agent, exec.signal);\n"
                "\t\t\t\tconst workdir = resolveWorkdir(args.workdir, cwd);\n"
                "\t\t\t\tconst dshEnv = ctx.shellEnv.collect(exec);",
                "\t\t\tasync execute(args, exec) {\n"
                "\t\t\t\tconst standingPolicy = resolveSandboxPolicy(exec);\n"
                "\t\t\t\tvalidateBashArgs(args, standingPolicy?.mode);\n"
                "\t\t\t\tlet cwd;\n"
                "\t\t\t\tlet workdir;\n"
                "\t\t\t\tconst __sgWantsEsc = args.sandbox_permissions !== void 0 && args.justification !== void 0;\n"
                "\t\t\t\tconst __sgNeedsPreCwd = __sgWantsEsc && standingPolicy !== void 0 && standingPolicy.mode !== \"danger-full-access\" && args.sandbox_permissions !== standingPolicy.mode && (standingPolicy.mode === \"read-only\" ? (args.sandbox_permissions === \"workspace-write\" || args.sandbox_permissions === \"danger-full-access\") : (standingPolicy.mode === \"workspace-write\" && args.sandbox_permissions === \"danger-full-access\"));\n"
                "\t\t\t\tif (__sgNeedsPreCwd) {\n"
                "\t\t\t\t\tcwd = exec.agent === void 0 ? void 0 : await ctx.workingDirectory.ensure(exec.agent, exec.signal);\n"
                "\t\t\t\t\tworkdir = resolveWorkdir(args.workdir, cwd);\n"
                "\t\t\t\t}\n"
                "\t\t\t\tconst approvedMode = __sgWantsEsc ? await approveBashEscalation(args.sandbox_permissions, args.justification, exec, standingPolicy, __sgBashTool, cwd) : void 0;\n"
                "\t\t\t\tconst policy = approvedMode === void 0 ? standingPolicy : {\n"
                "\t\t\t\t\t...standingPolicy,\n"
                "\t\t\t\t\tmode: approvedMode\n"
                "\t\t\t\t};\n"
                "\t\t\t\tif (!__sgNeedsPreCwd) {\n"
                "\t\t\t\t\tcwd = exec.agent === void 0 ? void 0 : await ctx.workingDirectory.ensure(exec.agent, exec.signal);\n"
                "\t\t\t\t\tworkdir = resolveWorkdir(args.workdir, cwd);\n"
                "\t\t\t\t}\n"
                "\t\t\t\tconst dshEnv = Object.freeze({ ...ctx.shellEnv.collect(exec) });\n"
                "\t\t\t\tconst __sgStandingMode = (standingPolicy ?? ctx.get?.(\"sandboxPolicy\")?.resolve(exec.agent ? { session: exec.agent.session } : {}))?.mode;\n"
                "\t\t\t\tif (__sgStandingMode !== \"danger-full-access\") {\n"
                "\t\t\t\t\tconst __sgPost = ctx.get?.(\"sessionGrants\");\n"
                "\t\t\t\t\tif (__sgPost !== void 0 && typeof __sgPost.verifyShellExecutionBeforeSpawn === \"function\") await __sgPost.verifyShellExecutionBeforeSpawn(exec, { cwd: workdir ?? cwd ?? process.cwd(), command: args.command, dialect: \"bash\", dshEnv });\n"
                "\t\t\t\t}",
            ),
            (
                "bashTool return",
                "\t\t\tpresentCall: presentBashCall,\n"
                "\t\t\tpresentResult: presentBashResult\n"
                "\t\t});\n"
                "\t};",
                "\t\t\tpresentCall: presentBashCall,\n"
                "\t\t\tpresentResult: presentBashResult\n"
                "\t\t});\n"
                "\t\tconst __sgBashMeta = {\n"
                "\t\t\tkind: \"exec\",\n"
                "\t\t\ttoolName: \"bash\",\n"
                "\t\t\tpreResolve: async (exec, opts) => {\n"
                "\t\t\t\tconst a = exec.arguments;\n"
                "\t\t\t\tif (!a || typeof a !== \"object\" || typeof a.command !== \"string\") return null;\n"
                "\t\t\t\tconst standing = resolveSandboxPolicy(exec);\n"
                "\t\t\t\tconst effectiveMode = opts?.effectiveMode ?? standing?.mode ?? \"workspace-write\";\n"
                "\t\t\t\tconst cwdVal = opts?.preResolvedCwd ?? (exec.agent === void 0 ? void 0 : await ctx.workingDirectory.ensure(exec.agent, exec.signal));\n"
                "\t\t\t\tconst wd = resolveWorkdir(a.workdir, cwdVal) ?? cwdVal ?? process.cwd();\n"
                "\t\t\t\tconst dshEnv = ctx.shellEnv.collect(exec);\n"
                "\t\t\t\treturn {\n"
                "\t\t\t\t\tkind: \"exec\",\n"
                "\t\t\t\t\ttoolName: \"bash\",\n"
                "\t\t\t\t\tproviderIdentity: ctx.shell,\n"
                "\t\t\t\t\tcommand: a.command,\n"
                "\t\t\t\t\tcwd: wd,\n"
                "\t\t\t\t\teffectiveMode,\n"
                "\t\t\t\t\trequestedMode: opts?.requestedMode ?? effectiveMode,\n"
                "\t\t\t\t\tworkspaceKey: standing?.workspaceRoot ?? exec.agent?.session?.header?.cwd ?? \"\",\n"
                "\t\t\t\t\tdshEnv,\n"
                "\t\t\t\t\trunInBackground: a.run_in_background === true,\n"
                "\t\t\t\t\tnetworkAllowed: standing?.network === true,\n"
                "\t\t\t\t\tprogramHint: typeof ctx.shell?.bashPath === \"string\" ? ctx.shell.bashPath : void 0\n"
                "\t\t\t\t};\n"
                "\t\t\t}\n"
                "\t\t};\n"
                "\t\tif (typeof ctx.inject === \"function\") {\n"
                "\t\t\tctx.inject([\"sessionGrants\"], (sgCtx) => {\n"
                "\t\t\t\tconst off = (sgCtx.sessionGrants ?? sgCtx.get?.(\"sessionGrants\"))?.registerTrustedTool?.(__sgBashTool, __sgBashMeta);\n"
                "\t\t\t\tif (typeof off === \"function\" && typeof sgCtx.effect === \"function\") sgCtx.effect(() => off);\n"
                "\t\t\t});\n"
                "\t\t} else ctx.get?.(\"sessionGrants\")?.registerTrustedTool?.(__sgBashTool, __sgBashMeta);\n"
                "\t\treturn __sgBashTool;\n"
                "\t};",
            ),
        ],
    )

    src_ts = pkg_dir / "src" / "index.ts"
    src_patched = False
    if src_ts.is_file():
        src_patched = _apply_strict_marker_patch(
            src_ts,
            marker=_M4_TOOL_BASH_MARKER,
            required_snippets=("_dshSoraPrepareGrant",),
            replacements=[
                (
                    "src approveBashEscalation",
                    "  const approveBashEscalation = (\n"
                    "    mode: string,\n"
                    "    justification: string,\n"
                    "    exec: ToolExecution,\n"
                    "    standingPolicy: SandboxExecutionPolicy | undefined,\n"
                    "  ): Promise<SandboxMode> => {",
                    f"  {_M4_TOOL_BASH_MARKER}\n"
                    "  const approveBashEscalation = (\n"
                    "    mode: string,\n"
                    "    justification: string,\n"
                    "    exec: ToolExecution,\n"
                    "    standingPolicy: SandboxExecutionPolicy | undefined,\n"
                    "    __sgToolDef?: unknown,\n"
                    "    __sgPreCwd?: string,\n"
                    "  ): Promise<SandboxMode> => {\n"
                    "    void __sgToolDef; void __sgPreCwd;",
                ),
                (
                    "src approveBashEscalation call",
                    "        toolName: 'bash',\n"
                    "        signal: exec.signal,\n"
                    "      },",
                    "        toolName: 'bash',\n"
                    "        signal: exec.signal,\n"
                    "        ...(__sgToolDef ? { _dshSoraPrepareGrant: async (__sgReq: any, __sgModes: any) => { const __sg = (ctx as any).get?.('sessionGrants'); if (__sg?.prepareApprovalContext) await __sg.prepareApprovalContext(__sgReq, { source: 'sandbox-escalation', exec, tool: __sgToolDef, effectiveMode: __sgModes.effectiveMode, requestedMode: __sgModes.requestedMode, preResolvedCwd: __sgPreCwd }) } } : {}),\n"
                    "      } as any,",
                ),
            ],
        )
    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


def patch_tool_pwsh_session_grants(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-tool-pwsh` (`lib/index.js` + `src/index.ts` if present)
    to register ONLY native `dsh-tool-pwsh` `defineTool()` instances (excluding
    persistent shells), pre-resolve canonical `cwd/workdir` before escalation approval,
    and re-verify before spawn.
    """
    lib_js = pkg_dir / "lib" / "index.js"
    if not lib_js.is_file():
        raise FileNotFoundError(f"Expected dsh-tool-pwsh entry missing: {lib_js}")

    js_patched = _apply_strict_marker_patch(
        lib_js,
        marker=_M4_TOOL_PWSH_MARKER,
        required_snippets=(
            "__sgPwshTool",
            "_dshSoraPrepareGrant",
            "verifyShellExecutionBeforeSpawn",
            "registerTrustedTool",
        ),
        replacements=[
            (
                "approvePwshEscalation",
                "\tconst approvePwshEscalation = (mode, justification, exec, standingPolicy) => {\n"
                "\t\tif (escalationModes.length === 0) throw new SandboxEscalationError(\"sandbox_permissions is not available in this composition (no sandboxing executor to escalate)\", \"SANDBOX_ESCALATION_UNAVAILABLE\");\n"
                "\t\tconst effectiveMode = standingPolicy.mode;\n"
                "\t\treturn approveEscalation({\n"
                "\t\t\trequestedMode: mode,\n"
                "\t\t\tjustification,\n"
                "\t\t\teffectiveMode,\n"
                "\t\t\tsubject: \"command\"\n"
                "\t\t}, {\n"
                "\t\t\tapprover: ctx.get(\"approval\"),\n"
                "\t\t\tagent: exec.agent,\n"
                "\t\t\tcallId: exec.callId,\n"
                "\t\t\ttoolName: \"pwsh\",\n"
                "\t\t\tsignal: exec.signal\n"
                "\t\t});\n"
                "\t};",
                f"\t{_M4_TOOL_PWSH_MARKER}\n"
                "\tconst approvePwshEscalation = (mode, justification, exec, standingPolicy, __sgToolDef, __sgPreCwd) => {\n"
                "\t\tif (escalationModes.length === 0) throw new SandboxEscalationError(\"sandbox_permissions is not available in this composition (no sandboxing executor to escalate)\", \"SANDBOX_ESCALATION_UNAVAILABLE\");\n"
                "\t\tconst effectiveMode = standingPolicy.mode;\n"
                "\t\treturn approveEscalation({\n"
                "\t\t\trequestedMode: mode,\n"
                "\t\t\tjustification,\n"
                "\t\t\teffectiveMode,\n"
                "\t\t\tsubject: \"command\"\n"
                "\t\t}, {\n"
                "\t\t\tapprover: ctx.get(\"approval\"),\n"
                "\t\t\tagent: exec.agent,\n"
                "\t\t\tcallId: exec.callId,\n"
                "\t\t\ttoolName: \"pwsh\",\n"
                "\t\t\tsignal: exec.signal,\n"
                "\t\t\t...(__sgToolDef ? {\n"
                "\t\t\t\t_dshSoraPrepareGrant: async (__sgReq, __sgModes) => {\n"
                "\t\t\t\t\tconst __sg = ctx.get?.(\"sessionGrants\");\n"
                "\t\t\t\t\tif (__sg !== void 0 && typeof __sg.prepareApprovalContext === \"function\") await __sg.prepareApprovalContext(__sgReq, {\n"
                "\t\t\t\t\t\tsource: \"sandbox-escalation\",\n"
                "\t\t\t\t\t\texec,\n"
                "\t\t\t\t\t\ttool: __sgToolDef,\n"
                "\t\t\t\t\t\teffectiveMode: __sgModes.effectiveMode,\n"
                "\t\t\t\t\t\trequestedMode: __sgModes.requestedMode,\n"
                "\t\t\t\t\t\tpreResolvedCwd: __sgPreCwd\n"
                "\t\t\t\t\t});\n"
                "\t\t\t\t}\n"
                "\t\t\t} : {})\n"
                "\t\t});\n"
                "\t};",
            ),
            (
                "pwshTool defineTool",
                "\t\treturn defineTool({\n"
                "\t\t\tname: \"pwsh\",\n"
                "\t\t\tdescription: pwshDescription(escalationModes.length > 0),",
                "\t\tconst __sgPwshTool = defineTool({\n"
                "\t\t\tname: \"pwsh\",\n"
                "\t\t\tdescription: pwshDescription(escalationModes.length > 0),",
            ),
            (
                "pwshTool execute",
                "\t\t\tasync execute(args, exec) {\n"
                "\t\t\t\tvalidatePwshArgs(args);\n"
                "\t\t\t\tconst standingPolicy = resolveSandboxPolicy(exec);\n"
                "\t\t\t\tconst approvedMode = args.sandbox_permissions !== void 0 && args.justification !== void 0 ? await approvePwshEscalation(args.sandbox_permissions, args.justification, exec, standingPolicy) : void 0;\n"
                "\t\t\t\tconst policy = approvedMode === void 0 ? standingPolicy : {\n"
                "\t\t\t\t\t...standingPolicy,\n"
                "\t\t\t\t\tmode: approvedMode\n"
                "\t\t\t\t};\n"
                "\t\t\t\tconst cwd = exec.agent === void 0 ? void 0 : await ctx.workingDirectory.ensure(exec.agent, exec.signal);\n"
                "\t\t\t\tconst workdir = resolveWorkdir(args.workdir, cwd);\n"
                "\t\t\t\tconst request = {\n"
                "\t\t\t\t\tcommand: args.command,\n"
                "\t\t\t\t\t...workdir !== void 0 ? { workdir } : {},\n"
                "\t\t\t\t\t...args.timeoutMs !== void 0 ? { timeoutMs: args.timeoutMs } : {},\n"
                "\t\t\t\t\tdshEnv: ctx.shellEnv.collect(exec),\n"
                "\t\t\t\t\t...policy !== void 0 ? { sandboxPolicy: policy } : {}\n"
                "\t\t\t\t};",
                "\t\t\tasync execute(args, exec) {\n"
                "\t\t\t\tvalidatePwshArgs(args);\n"
                "\t\t\t\tconst standingPolicy = resolveSandboxPolicy(exec);\n"
                "\t\t\t\tlet cwd;\n"
                "\t\t\t\tlet workdir;\n"
                "\t\t\t\tconst __sgWantsEsc = args.sandbox_permissions !== void 0 && args.justification !== void 0;\n"
                "\t\t\t\tconst __sgNeedsPreCwd = __sgWantsEsc && standingPolicy !== void 0 && standingPolicy.mode !== \"danger-full-access\" && args.sandbox_permissions !== standingPolicy.mode && (standingPolicy.mode === \"read-only\" ? (args.sandbox_permissions === \"workspace-write\" || args.sandbox_permissions === \"danger-full-access\") : (standingPolicy.mode === \"workspace-write\" && args.sandbox_permissions === \"danger-full-access\"));\n"
                "\t\t\t\tif (__sgNeedsPreCwd) {\n"
                "\t\t\t\t\tcwd = exec.agent === void 0 ? void 0 : await ctx.workingDirectory.ensure(exec.agent, exec.signal);\n"
                "\t\t\t\t\tworkdir = resolveWorkdir(args.workdir, cwd);\n"
                "\t\t\t\t}\n"
                "\t\t\t\tconst approvedMode = __sgWantsEsc ? await approvePwshEscalation(args.sandbox_permissions, args.justification, exec, standingPolicy, __sgPwshTool, cwd) : void 0;\n"
                "\t\t\t\tconst policy = approvedMode === void 0 ? standingPolicy : {\n"
                "\t\t\t\t\t...standingPolicy,\n"
                "\t\t\t\t\tmode: approvedMode\n"
                "\t\t\t\t};\n"
                "\t\t\t\tif (!__sgNeedsPreCwd) {\n"
                "\t\t\t\t\tcwd = exec.agent === void 0 ? void 0 : await ctx.workingDirectory.ensure(exec.agent, exec.signal);\n"
                "\t\t\t\t\tworkdir = resolveWorkdir(args.workdir, cwd);\n"
                "\t\t\t\t}\n"
                "\t\t\t\tconst dshEnv = Object.freeze({ ...ctx.shellEnv.collect(exec) });\n"
                "\t\t\t\tconst __sgStandingMode = (standingPolicy ?? ctx.get?.(\"sandboxPolicy\")?.resolve(exec.agent ? { session: exec.agent.session } : {}))?.mode;\n"
                "\t\t\t\tif (__sgStandingMode !== \"danger-full-access\") {\n"
                "\t\t\t\t\tconst __sgPost = ctx.get?.(\"sessionGrants\");\n"
                "\t\t\t\t\tif (__sgPost !== void 0 && typeof __sgPost.verifyShellExecutionBeforeSpawn === \"function\") await __sgPost.verifyShellExecutionBeforeSpawn(exec, { cwd: workdir ?? cwd ?? process.cwd(), command: args.command, dialect: \"pwsh\", dshEnv });\n"
                "\t\t\t\t}\n"
                "\t\t\t\tconst request = {\n"
                "\t\t\t\t\tcommand: args.command,\n"
                "\t\t\t\t\t...workdir !== void 0 ? { workdir } : {},\n"
                "\t\t\t\t\t...args.timeoutMs !== void 0 ? { timeoutMs: args.timeoutMs } : {},\n"
                "\t\t\t\t\tdshEnv,\n"
                "\t\t\t\t\t...policy !== void 0 ? { sandboxPolicy: policy } : {}\n"
                "\t\t\t\t};",
            ),
            (
                "pwshTool return",
                "\t\t\t\t\t...exit\n"
                "\t\t\t\t};\n"
                "\t\t\t}\n"
                "\t\t});\n"
                "\t};",
                "\t\t\t\t\t...exit\n"
                "\t\t\t\t};\n"
                "\t\t\t}\n"
                "\t\t});\n"
                "\t\tconst __sgPwshMeta = {\n"
                "\t\t\tkind: \"exec\",\n"
                "\t\t\ttoolName: \"pwsh\",\n"
                "\t\t\tpreResolve: async (exec, opts) => {\n"
                "\t\t\t\tconst a = exec.arguments;\n"
                "\t\t\t\tif (!a || typeof a !== \"object\" || typeof a.command !== \"string\") return null;\n"
                "\t\t\t\tconst standing = resolveSandboxPolicy(exec);\n"
                "\t\t\t\tconst effectiveMode = opts?.effectiveMode ?? standing?.mode ?? \"workspace-write\";\n"
                "\t\t\t\tconst cwdVal = opts?.preResolvedCwd ?? (exec.agent === void 0 ? void 0 : await ctx.workingDirectory.ensure(exec.agent, exec.signal));\n"
                "\t\t\t\tconst wd = resolveWorkdir(a.workdir, cwdVal) ?? cwdVal ?? process.cwd();\n"
                "\t\t\t\tconst dshEnv = ctx.shellEnv.collect(exec);\n"
                "\t\t\t\treturn {\n"
                "\t\t\t\t\tkind: \"exec\",\n"
                "\t\t\t\t\ttoolName: \"pwsh\",\n"
                "\t\t\t\t\tproviderIdentity: ctx.shell,\n"
                "\t\t\t\t\tcommand: a.command,\n"
                "\t\t\t\t\tcwd: wd,\n"
                "\t\t\t\t\teffectiveMode,\n"
                "\t\t\t\t\trequestedMode: opts?.requestedMode ?? effectiveMode,\n"
                "\t\t\t\t\tworkspaceKey: standing?.workspaceRoot ?? exec.agent?.session?.header?.cwd ?? \"\",\n"
                "\t\t\t\t\tdshEnv,\n"
                "\t\t\t\t\trunInBackground: a.run_in_background === true,\n"
                "\t\t\t\t\tnetworkAllowed: standing?.network === true,\n"
                "\t\t\t\t\tprogramHint: typeof ctx.shell?.pwshPath === \"string\" ? ctx.shell.pwshPath : void 0\n"
                "\t\t\t\t};\n"
                "\t\t\t}\n"
                "\t\t};\n"
                "\t\tif (typeof ctx.inject === \"function\") {\n"
                "\t\t\tctx.inject([\"sessionGrants\"], (sgCtx) => {\n"
                "\t\t\t\tconst off = (sgCtx.sessionGrants ?? sgCtx.get?.(\"sessionGrants\"))?.registerTrustedTool?.(__sgPwshTool, __sgPwshMeta);\n"
                "\t\t\t\tif (typeof off === \"function\" && typeof sgCtx.effect === \"function\") sgCtx.effect(() => off);\n"
                "\t\t\t});\n"
                "\t\t} else ctx.get?.(\"sessionGrants\")?.registerTrustedTool?.(__sgPwshTool, __sgPwshMeta);\n"
                "\t\treturn __sgPwshTool;\n"
                "\t};",
            ),
        ],
    )

    src_ts = pkg_dir / "src" / "index.ts"
    src_patched = False
    if src_ts.is_file():
        src_patched = _apply_strict_marker_patch(
            src_ts,
            marker=_M4_TOOL_PWSH_MARKER,
            required_snippets=("_dshSoraPrepareGrant",),
            replacements=[
                (
                    "src approvePwshEscalation",
                    "  const approvePwshEscalation = (\n"
                    "    mode: string,\n"
                    "    justification: string,\n"
                    "    exec: ToolExecution,\n"
                    "    standingPolicy: SandboxExecutionPolicy | undefined,\n"
                    "  ): Promise<SandboxMode> => {",
                    f"  {_M4_TOOL_PWSH_MARKER}\n"
                    "  const approvePwshEscalation = (\n"
                    "    mode: string,\n"
                    "    justification: string,\n"
                    "    exec: ToolExecution,\n"
                    "    standingPolicy: SandboxExecutionPolicy | undefined,\n"
                    "    __sgToolDef?: unknown,\n"
                    "    __sgPreCwd?: string,\n"
                    "  ): Promise<SandboxMode> => {\n"
                    "    void __sgToolDef; void __sgPreCwd;",
                ),
                (
                    "src approvePwshEscalation call",
                    "        toolName: 'pwsh',\n"
                    "        signal: exec.signal,\n"
                    "      },",
                    "        toolName: 'pwsh',\n"
                    "        signal: exec.signal,\n"
                    "        ...(__sgToolDef ? { _dshSoraPrepareGrant: async (__sgReq: any, __sgModes: any) => { const __sg = (ctx as any).get?.('sessionGrants'); if (__sg?.prepareApprovalContext) await __sg.prepareApprovalContext(__sgReq, { source: 'sandbox-escalation', exec, tool: __sgToolDef, effectiveMode: __sgModes.effectiveMode, requestedMode: __sgModes.requestedMode, preResolvedCwd: __sgPreCwd }) } } : {}),\n"
                    "      } as any,",
                ),
            ],
        )
    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


def patch_user_approval_session_grants(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-user-approval` (`lib/index.js` + `src/index.ts` if present)
    so `ApprovalService.request()` binds pending approval state before `approval/asked`,
    commits in-memory session grants ONLY synchronously after `approval/decided` commits
    with `'allowed-once'`, and always releases pending listeners in `finally`.
    """
    lib_js = pkg_dir / "lib" / "index.js"
    if not lib_js.is_file():
        raise FileNotFoundError(f"Expected dsh-user-approval entry missing: {lib_js}")

    js_patched = _apply_strict_marker_patch(
        lib_js,
        marker=_M4_USER_APPROVAL_MARKER,
        required_snippets=("beginPendingApproval", "commitPendingApproval", "finishPendingApproval"),
        replacements=[
            (
                "ApprovalService.request",
                "\t\tconst id = ApprovalRequestId(randomUUID());\n"
                "\t\tsession.append(\"approval/asked\", {\n"
                "\t\t\tid,\n"
                "\t\t\ttoolName: req.toolName,\n"
                "\t\t\t...req.callId !== void 0 ? { callId: req.callId } : {},\n"
                "\t\t\t...req.reason !== void 0 ? { reason: req.reason } : {}\n"
                "\t\t});\n"
                "\t\tconst outcome = await this.decide(req, session);\n"
                "\t\tsession.append(\"approval/decided\", {\n"
                "\t\t\tid,\n"
                "\t\t\toutcome\n"
                "\t\t});\n"
                "\t\treturn outcome;",
                f"\t\t{_M4_USER_APPROVAL_MARKER}\n"
                "\t\tconst id = ApprovalRequestId(randomUUID());\n"
                "\t\tconst __sg = this.ctx.get(\"sessionGrants\");\n"
                "\t\t__sg?.beginPendingApproval?.(req, { requestId: id, session });\n"
                "\t\ttry {\n"
                "\t\t\tsession.append(\"approval/asked\", {\n"
                "\t\t\t\tid,\n"
                "\t\t\t\ttoolName: req.toolName,\n"
                "\t\t\t\t...req.callId !== void 0 ? { callId: req.callId } : {},\n"
                "\t\t\t\t...req.reason !== void 0 ? { reason: req.reason } : {}\n"
                "\t\t\t});\n"
                "\t\t\tconst outcome = await this.decide(req, session);\n"
                "\t\t\tsession.append(\"approval/decided\", {\n"
                "\t\t\t\tid,\n"
                "\t\t\t\toutcome\n"
                "\t\t\t});\n"
                "\t\t\t__sg?.commitPendingApproval?.(req, outcome);\n"
                "\t\t\treturn outcome;\n"
                "\t\t} finally {\n"
                "\t\t\t__sg?.finishPendingApproval?.(req);\n"
                "\t\t}",
            ),
        ],
    )

    src_ts = pkg_dir / "src" / "index.ts"
    src_patched = False
    if src_ts.is_file():
        src_patched = _apply_strict_marker_patch(
            src_ts,
            marker=_M4_USER_APPROVAL_MARKER,
            required_snippets=("beginPendingApproval", "commitPendingApproval", "finishPendingApproval"),
            replacements=[
                (
                    "src ApprovalService.request",
                    "    const id = ApprovalRequestId(randomUUID())\n"
                    "    session.append('approval/asked', {\n"
                    "      id,\n"
                    "      toolName: req.toolName,\n"
                    "      ...req.callId !== undefined ? { callId: req.callId } : {},\n"
                    "      ...req.reason !== undefined ? { reason: req.reason } : {},\n"
                    "    })\n"
                    "    const outcome = await this.decide(req, session)\n"
                    "    session.append('approval/decided', { id, outcome })\n"
                    "    return outcome",
                    f"    {_M4_USER_APPROVAL_MARKER}\n"
                    "    const id = ApprovalRequestId(randomUUID())\n"
                    "    const __sg = (this.ctx as any).get?.('sessionGrants')\n"
                    "    __sg?.beginPendingApproval?.(req, { requestId: id, session })\n"
                    "    try {\n"
                    "      session.append('approval/asked', {\n"
                    "        id,\n"
                    "        toolName: req.toolName,\n"
                    "        ...req.callId !== undefined ? { callId: req.callId } : {},\n"
                    "        ...req.reason !== undefined ? { reason: req.reason } : {},\n"
                    "      })\n"
                    "      const outcome = await this.decide(req, session)\n"
                    "      session.append('approval/decided', { id, outcome })\n"
                    "      __sg?.commitPendingApproval?.(req, outcome)\n"
                    "      return outcome\n"
                    "    } finally {\n"
                    "      __sg?.finishPendingApproval?.(req)\n"
                    "    }",
                ),
            ],
        )
    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


def patch_api_remotes_session_grants(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-api-remotes` (`lib/index.js` + `src/{remote-events,index}.ts`)
    to:
      1. Forward `dsh-sora/session-grants-changed` emit notifications;
      2. Consult `sessionGrants.tryResolveBeforeRemote(request, agent)` right before
         `forwardWaterfall()` on `approval/request` (strictly after `dsh-auto-approve`
         prepend classifier).
    """
    lib_js = pkg_dir / "lib" / "index.js"
    if not lib_js.is_file():
        raise FileNotFoundError(f"Expected dsh-api-remotes entry missing: {lib_js}")

    js_patched = _apply_strict_marker_patch(
        lib_js,
        marker=_M4_API_REMOTES_MARKER,
        required_snippets=("dsh-sora/session-grants-changed", "tryResolveBeforeRemote"),
        replacements=[
            (
                "API_REMOTE_FORWARDED_EVENTS",
                "\t{\n"
                "\t\tevent: \"approval/request\",\n"
                "\t\tmode: \"waterfall\"\n"
                "\t},",
                f"\t{_M4_API_REMOTES_MARKER}\n"
                "\t{\n"
                "\t\tevent: \"dsh-sora/session-grants-changed\",\n"
                "\t\tmode: \"emit\"\n"
                "\t},\n"
                "\t{\n"
                "\t\tevent: \"approval/request\",\n"
                "\t\tmode: \"waterfall\"\n"
                "\t},",
            ),
            (
                "forwardWaterfall hook",
                "\t\t\t\treturn forwardWaterfall(queue, event, request, {\n"
                "\t\t\t\t\tvalue: agent.ctx,\n"
                "\t\t\t\t\tsubject: agent,\n"
                "\t\t\t\t\tagentId: agent.id\n"
                "\t\t\t\t}, next);",
                "\t\t\t\tif (event === \"approval/request\") {\n"
                "\t\t\t\t\tconst __sg = ctx.get(\"sessionGrants\");\n"
                "\t\t\t\t\tif (__sg !== void 0 && typeof __sg.tryResolveBeforeRemote === \"function\") {\n"
                "\t\t\t\t\t\tconst __sgHit = __sg.tryResolveBeforeRemote(request, agent);\n"
                "\t\t\t\t\t\tif (__sgHit !== void 0) return __sgHit;\n"
                "\t\t\t\t\t}\n"
                "\t\t\t\t}\n"
                "\t\t\t\treturn forwardWaterfall(queue, event, request, {\n"
                "\t\t\t\t\tvalue: agent.ctx,\n"
                "\t\t\t\t\tsubject: agent,\n"
                "\t\t\t\t\tagentId: agent.id\n"
                "\t\t\t\t}, next);",
            ),
        ],
    )

    src_patched = False
    src_events = pkg_dir / "src" / "remote-events.ts"
    if src_events.is_file():
        src_patched = _apply_strict_marker_patch(
            src_events,
            marker=_M4_API_REMOTES_MARKER,
            required_snippets=("dsh-sora/session-grants-changed",),
            replacements=[
                (
                    "src remote-events",
                    "  { event: 'approval/request', mode: 'waterfall' },",
                    f"  {_M4_API_REMOTES_MARKER}\n"
                    "  { event: 'dsh-sora/session-grants-changed', mode: 'emit' } as any,\n"
                    "  { event: 'approval/request', mode: 'waterfall' },",
                ),
            ],
        ) or src_patched

    src_index = pkg_dir / "src" / "index.ts"
    if src_index.is_file():
        src_patched = _apply_strict_marker_patch(
            src_index,
            marker=_M4_API_REMOTES_MARKER,
            required_snippets=("tryResolveBeforeRemote",),
            replacements=[
                (
                    "src forwardWaterfall",
                    "        return forwardWaterfall(\n"
                    "          queue,\n"
                    "          event,\n"
                    "          request,\n"
                    "          { value: agent.ctx, subject: agent, agentId: agent.id },\n"
                    "          next,\n"
                    "        )",
                    f"        {_M4_API_REMOTES_MARKER}\n"
                    "        if (event === 'approval/request') {\n"
                    "          const __sg = (ctx as any).get?.('sessionGrants')\n"
                    "          if (__sg !== undefined && typeof __sg.tryResolveBeforeRemote === 'function') {\n"
                    "            const __sgHit = __sg.tryResolveBeforeRemote(request, agent)\n"
                    "            if (__sgHit !== undefined) return __sgHit\n"
                    "          }\n"
                    "        }\n"
                    "        return forwardWaterfall(\n"
                    "          queue,\n"
                    "          event,\n"
                    "          request,\n"
                    "          { value: agent.ctx, subject: agent, agentId: agent.id },\n"
                    "          next,\n"
                    "        )",
                ),
            ],
        ) or src_patched

    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


def patch_api_gateway_session_grants(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-api-gateway` (`lib/index.js` + `src/index.ts` if present)
    to:
      1. Strictly restrict `dsh-sora/session-grants-changed` broadcasts to Owner peers;
      2. Validate extended `{ decision: "allow_session" }` replies in
         `receiveRemoteEventResult()` ONLY on `approval/request` after all native
         Owner/Peer/clientId/delivery checks have passed, mapping back to strict
         4-value outcomes via `sessionGrants.recordWebAllowSessionIntent()`.
    """
    lib_js = pkg_dir / "lib" / "index.js"
    if not lib_js.is_file():
        raise FileNotFoundError(f"Expected dsh-api-gateway entry missing: {lib_js}")

    js_patched = _apply_strict_marker_patch(
        lib_js,
        marker=_M4_API_GATEWAY_MARKER,
        required_snippets=("dsh-sora/session-grants-changed", "recordWebAllowSessionIntent", 'pending.source.event === "approval/request"'),
        replacements=[
            (
                "broadcastRemoteEvent owner-only guard",
                "\t\tfor (const client of this.remoteEventClients.values()) {\n"
                "\t\t\tif (!client.answers) {",
                f"\t\t{_M4_API_GATEWAY_MARKER}\n"
                "\t\tfor (const client of this.remoteEventClients.values()) {\n"
                "\t\t\tif (frame.event === \"dsh-sora/session-grants-changed\" && (!client.answers || client.principal?.kind !== \"owner\")) continue;\n"
                "\t\t\tif (!client.answers) {",
            ),
            (
                "receiveRemoteEventResult allow_session mapping",
                "\t\tif (result.outcome.kind === \"result\") this.settleRemoteEvent(pending, {\n"
                "\t\t\tkind: \"result\",\n"
                "\t\t\tvalue: result.outcome.value\n"
                "\t\t});",
                "\t\tif (result.outcome.kind === \"result\") {\n"
                "\t\t\tlet __sgVal = result.outcome.value;\n"
                "\t\t\tif (pending.source.event === \"approval/request\" && __sgVal !== null && typeof __sgVal === \"object\") {\n"
                "\t\t\t\tconst __sg = this.ctx.get(\"sessionGrants\");\n"
                "\t\t\t\t__sgVal = __sg !== void 0 && typeof __sg.recordWebAllowSessionIntent === \"function\" ? __sg.recordWebAllowSessionIntent(pending.source.request, __sgVal, { event: pending.source.event, peerKind: client.peer?.principal?.kind }) : \"unavailable\";\n"
                "\t\t\t}\n"
                "\t\t\tthis.settleRemoteEvent(pending, {\n"
                "\t\t\t\tkind: \"result\",\n"
                "\t\t\t\tvalue: __sgVal\n"
                "\t\t\t});\n"
                "\t\t}",
            ),
        ],
    )

    src_ts = pkg_dir / "src" / "index.ts"
    src_patched = False
    if src_ts.is_file():
        src_patched = _apply_strict_marker_patch(
            src_ts,
            marker=_M4_API_GATEWAY_MARKER,
            required_snippets=("dsh-sora/session-grants-changed", "recordWebAllowSessionIntent"),
            replacements=[
                (
                    "src broadcastRemoteEvent",
                    "    for (const client of this.remoteEventClients.values()) {\n"
                    "      if (!client.answers) {",
                    f"    {_M4_API_GATEWAY_MARKER}\n"
                    "    for (const client of this.remoteEventClients.values()) {\n"
                    "      if (frame.event === 'dsh-sora/session-grants-changed' && (!client.answers || client.principal?.kind !== 'owner')) continue\n"
                    "      if (!client.answers) {",
                ),
                (
                    "src receiveRemoteEventResult",
                    "    if (result.outcome.kind === 'result') {\n"
                    "      this.settleRemoteEvent(pending, {\n"
                    "        kind: 'result',\n"
                    "        value: result.outcome.value,\n"
                    "      })\n"
                    "    }",
                    "    if (result.outcome.kind === 'result') {\n"
                    "      let __sgVal: unknown = result.outcome.value\n"
                    "      if (pending.source.event === 'approval/request' && __sgVal !== null && typeof __sgVal === 'object') {\n"
                    "        const __sg = (this.ctx as any).get?.('sessionGrants')\n"
                    "        __sgVal = __sg !== undefined && typeof __sg.recordWebAllowSessionIntent === 'function'\n"
                    "          ? __sg.recordWebAllowSessionIntent(pending.source.request, __sgVal, { event: pending.source.event, peerKind: client.peer?.principal?.kind })\n"
                    "          : 'unavailable'\n"
                    "      }\n"
                    "      this.settleRemoteEvent(pending, {\n"
                    "        kind: 'result',\n"
                    "        value: __sgVal,\n"
                    "      })\n"
                    "    }",
                ),
            ],
        )
    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


def patch_auto_approve_session_memory_off(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `dsh-auto-approve/index.js` so:
      1. `resolved.sessionMemory` is locked to `false` (blocking legacy user profile
         overrides from resurrecting implicit memory);
      2. `writeScopeViolation` and Auto classifier evidence include the session's
         live `sandboxPolicy.resolve({ session }).additionalWritableRoots` (deduped
         and filtered to valid strings) alongside static `trustedWriteRoots`, while
         unauthorized external paths still fail deterministic write-scope checks;
      3. At the original `memory.lookup` checkpoint (strictly after danger list and
         outside-workspace-write checks), records in-memory `markAutoPrecheckPassed(req, session)`
         and disables implicit `memoryKey` lookup/remember even for direct callers.
    """
    index_js = pkg_dir / "index.js"
    if not index_js.is_file():
        raise FileNotFoundError(f"Expected dsh-auto-approve entry missing: {index_js}")

    js_patched = _apply_strict_marker_patch(
        index_js,
        marker=_M4_AUTO_APPROVE_MARKER,
        required_snippets=(
            "sessionMemory: false",
            "markAutoPrecheckPassed",
            "additionalWritableRoots",
            "__dshSoraIsSafeAdditionalRoot",
            "__dshSoraEffectiveTrustedWriteRoots",
        ),
        replacements=[
            (
                "createApprovalHandler writeScopeViolation additionalWritableRoots",
                "      const outsideWrite = writeScopeViolation(command, session.header?.cwd, req.toolName, toolArguments, trustedWriteRoots)",
                "      const __dshSoraIsSafeAdditionalRoot = (raw) => {\n"
                "        if (typeof raw !== 'string' || raw.length === 0 || raw.trim().length === 0) return false\n"
                r"        if (/[\x00-\x1f\x7f]/.test(raw)) return false" "\n"
                "        const s = raw.trim()\n"
                r"        if (/^(?:\\\\|\/\/)/.test(s)) return false" "\n"
                r"        const isWinAbs = /^[A-Za-z]:[\\/]/.test(s)" "\n"
                "        const isPosixAbs = s.startsWith('/')\n"
                "        if (!isWinAbs && !isPosixAbs) return false\n"
                r"        const segs = s.split(/[\\/]+/)" "\n"
                "        if (segs.some((seg) => seg === '..')) return false\n"
                "        if (isWinAbs) {\n"
                r"          const norm = path.win32.normalize(s).replace(/[\\/]+$/, '')" "\n"
                "          return !/^[A-Za-z]:$/i.test(norm)\n"
                "        }\n"
                r"        const norm = path.posix.normalize(s).replace(/\/+$/, '')" "\n"
                "        return norm.length > 0\n"
                "      }\n"
                "      const __dshSoraExtraRoots = (() => {\n"
                "        try {\n"
                "          return ctx.get?.('sandboxPolicy')?.resolve?.({ session })?.additionalWritableRoots\n"
                "        } catch {\n"
                "          return undefined\n"
                "        }\n"
                "      })()\n"
                "      const __dshSoraSafeExtraRoots = Array.isArray(__dshSoraExtraRoots)\n"
                "        ? __dshSoraExtraRoots.filter(__dshSoraIsSafeAdditionalRoot).map((r) => r.trim())\n"
                "        : []\n"
                "      const __dshSoraEffectiveTrustedWriteRoots = __dshSoraSafeExtraRoots.length > 0\n"
                "        ? [...new Set([...trustedWriteRoots, ...__dshSoraSafeExtraRoots])]\n"
                "        : trustedWriteRoots\n"
                "      const outsideWrite = writeScopeViolation(command, session.header?.cwd, req.toolName, toolArguments, __dshSoraEffectiveTrustedWriteRoots)",
            ),
            (
                "createApprovalHandler memory checkpoint",
                "      const memoryKey = config.sessionMemory && memory !== undefined && toolArguments !== undefined\n"
                "        ? commandMemoryKey(req.toolName, toolArguments)\n"
                "        : undefined",
                f"      {_M4_AUTO_APPROVE_MARKER}\n"
                "      ctx.get?.('sessionGrants')?.markAutoPrecheckPassed?.(req, session)\n"
                "      const memoryKey = false && config.sessionMemory && memory !== undefined && toolArguments !== undefined\n"
                "        ? commandMemoryKey(req.toolName, toolArguments)\n"
                "        : undefined",
            ),
            (
                "createApprovalHandler classify trustedWriteRoots",
                "        workspacePath: session.header?.cwd ?? null,\n"
                "        trustedWriteRoots,\n"
                "        latestUserMessage: userMessage.text,",
                "        workspacePath: session.header?.cwd ?? null,\n"
                "        trustedWriteRoots: __dshSoraEffectiveTrustedWriteRoots,\n"
                "        latestUserMessage: userMessage.text,",
            ),
            (
                "apply resolved.sessionMemory lock",
                "  const resolved = Config(config)",
                "  const resolved = { ...Config(config), sessionMemory: false }",
            ),
        ],
    )
    return {"indexJsPatched": js_patched}


def patch_official_bundles_protected_grants(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-official-bundles` (`lib/index.js` + `src/plugin-manager.ts`
    if present) to add `@dsh-sora/dsh-session-grants` to `PROTECTED_PLUGINS`.
    """
    lib_js = pkg_dir / "lib" / "index.js"
    if not lib_js.is_file():
        raise FileNotFoundError(f"Expected dsh-official-bundles runtime missing: {lib_js}")

    js_patched = _apply_strict_marker_patch(
        lib_js,
        marker=_M4_OFFICIAL_BUNDLES_PROTECTED_MARKER,
        required_snippets=('"@dsh-sora/dsh-session-grants"', "PROTECTED_PLUGINS"),
        replacements=[
            (
                "PROTECTED_PLUGINS",
                '\t"@deepseek-ai/dsh-tools",\n\t"@deepseek-ai/dsh-hmr"\n]);',
                f'\t"@deepseek-ai/dsh-tools",\n\t"@deepseek-ai/dsh-hmr",\n\t{_M4_OFFICIAL_BUNDLES_PROTECTED_MARKER} "@dsh-sora/dsh-session-grants"\n]);',
            ),
        ],
    )

    src_ts = pkg_dir / "src" / "plugin-manager.ts"
    src_patched = False
    if src_ts.is_file():
        src_patched = _apply_strict_marker_patch(
            src_ts,
            marker=_M4_OFFICIAL_BUNDLES_PROTECTED_MARKER,
            required_snippets=("'@dsh-sora/dsh-session-grants'", "PROTECTED_PLUGINS"),
            replacements=[
                (
                    "src PROTECTED_PLUGINS",
                    "  '@deepseek-ai/dsh-host-frontend-static', '@deepseek-ai/dsh-tools',\n  '@deepseek-ai/dsh-hmr',\n])",
                    f"  '@deepseek-ai/dsh-host-frontend-static', '@deepseek-ai/dsh-tools',\n  '@deepseek-ai/dsh-hmr',\n  {_M4_OFFICIAL_BUNDLES_PROTECTED_MARKER} '@dsh-sora/dsh-session-grants',\n])",
                ),
            ],
        )
    return {"libJsPatched": js_patched, "srcTsPatched": src_patched}


def patch_client_ui_approval_session_grants(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-client-ui-approval` (`lib/client.js` + `src/client/locales.ts`
    if present) to render a 3-state approval card when `canAllowSession === true`:
      - Passes `canAllowSession` and safe `grantPreview` through `answerApproval` / `PendingApproval` / `ApprovalPanel`;
      - Uses dedicated `allowSession` copy (zh: 本次会话允许 / en: Allow for this session)
        without altering upstream `allowAlways`;
      - Hides the 3rd button when `canAllowSession` is false or omitted;
      - Keeps default focus & Enter bound to `allowOnce`, Escape bound to `reject`,
        preserving IME composition / repeat / double-click guards;
      - Disables added animations under `html[data-motion="off"]`.
    """
    client_js = pkg_dir / "lib" / "client.js"
    if not client_js.is_file():
        raise FileNotFoundError(f"Expected dsh-client-ui-approval client bundle missing: {client_js}")

    js_patched = _apply_strict_marker_patch(
        client_js,
        marker=_M4_CLIENT_UI_APPROVAL_MARKER,
        required_snippets=(
            "allowSession:`本次会话允许`",
            "allowSession:`Allow for this session`",
            "onAllowSession",
            "allow_session",
            "canAllowSession",
            "grantPreview",
            'html[data-motion="off"]',
        ),
        replacements=[
            (
                "CSS motion-off and grantPreview style",
                ".mna1RW_withSubject .mna1RW_actionRow{flex-wrap:wrap}`",
                '.mna1RW_withSubject .mna1RW_actionRow{flex-wrap:wrap}.mna1RW_grantPreview{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-subtle,rgba(127,127,127,.08));border-radius:6px;padding:4px 8px;word-break:break-all}html[data-motion="off"] .mna1RW_card,html[data-motion="off"] .mna1RW_card *{animation:none!important;transition:none!important}`',
            ),
            (
                "ApprovalFlow props & allowOnce default focus",
                "const{requestKey,title,description,subject,warning,allowLabel,canAnswer,onAllow,onReject,onAlways,t}=props;",
                f"{_M4_CLIENT_UI_APPROVAL_MARKER}const{{requestKey,title,description,subject,warning,allowLabel,canAnswer,onAllow,onReject,onAlways,onAllowSession,grantPreview,t}}=props;const allowOnceRef=(0,react.useRef)(null);(0,react.useEffect)(()=>{{const el=allowOnceRef.current;if(el&&typeof el.focus===`function`&&(!document.activeElement||document.activeElement===document.body||el.closest(`[data-approval-key]`)?.contains(document.activeElement)))el.focus({{preventScroll:true}})}},[requestKey]);",
            ),
            (
                "ApprovalFlow grantPreview & 3-state actionRow",
                "detail!==null&&(0,react_jsx_runtime.jsx)(`div`,{className:ApprovalPanel_module_css_default.command,children:detail})]}),(0,react_jsx_runtime.jsxs)(`div`,{className:ApprovalPanel_module_css_default.actionRow,children:[(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button,{variant:`outline`,className:ApprovalPanel_module_css_default.reject,disabled:answered,onClick:()=>{answer(onReject)},children:t(`reject`)}),(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button,{variant:onAlways===void 0?`primary`:`outline`,disabled:answered,onClick:()=>{answer(onAllow)},children:allowLabel??t(`allowOnce`)}),onAlways!==void 0&&(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button,{variant:`primary`,disabled:answered,onClick:()=>{answer(onAlways)},children:t(`allowAlways`)})]})]})})}",
                "grantPreview!==void 0&&typeof grantPreview.scopeLabel===`string`&&grantPreview.scopeLabel.length>0&&(0,react_jsx_runtime.jsx)(`div`,{className:`mna1RW_grantPreview`,\"data-approval-grant-preview\":`true`,\"data-grant-kind\":grantPreview.kind,\"data-grant-target-mode\":grantPreview.requestedMode,children:grantPreview.scopeLabel}),detail!==null&&(0,react_jsx_runtime.jsx)(`div`,{className:ApprovalPanel_module_css_default.command,children:detail})]}),(0,react_jsx_runtime.jsxs)(`div`,{className:ApprovalPanel_module_css_default.actionRow,children:[(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button,{variant:`outline`,className:ApprovalPanel_module_css_default.reject,\"data-approval-action\":`reject`,disabled:answered,onClick:()=>{answer(onReject)},children:t(`reject`)}),onAllowSession!==void 0&&(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button,{variant:`outline`,\"data-approval-action\":`allow-session`,disabled:answered,onClick:()=>{answer(onAllowSession)},children:t(`allowSession`)}),(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button,{ref:allowOnceRef,variant:onAlways===void 0?`primary`:`outline`,\"data-approval-action\":`allow-once`,disabled:answered,onClick:()=>{answer(onAllow)},children:allowLabel??t(`allowOnce`)}),onAlways!==void 0&&(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button,{variant:`primary`,\"data-approval-action\":`allow-always`,disabled:answered,onClick:()=>{answer(onAlways)},children:t(`allowAlways`)})]})]})})}",
            ),
            (
                "ApprovalPanel callback forwarding",
                "onAllow:()=>approval.answer(`allowed-once`),onReject:()=>approval.answer(`rejected`)})",
                "onAllow:()=>approval.answer(`allowed-once`),onReject:()=>approval.answer(`rejected`),...approval.canAllowSession===true?{onAllowSession:()=>approval.answer({decision:`allow_session`}),...approval.grantPreview!==void 0?{grantPreview:approval.grantPreview}:{}}:{}})",
            ),
            (
                "PendingApproval fields",
                "this.reason=request.reason;this.displayReason=request.displayReason;",
                "this.reason=request.reason;this.displayReason=request.displayReason;this.canAllowSession=request.canAllowSession===true;this.grantPreview=request.grantPreview;",
            ),
            (
                "locales allowSession",
                "allowOnce:`允许一次`,allowAlways:`始终允许`};const en={waiting:`Waiting for approval`,\"detail.aria\":`Approval details`,escalation:`Tool {toolName} requests privileged execution`,reject:`Reject`,allow:`Allow`,allowOnce:`Allow once`,allowAlways:`Always allow`};const ja={\"waiting\":`承認待ち`,\"detail.aria\":`承認の詳細`,\"escalation\":`ツール {toolName} が特権実行を要求しています`,\"reject\":`拒否`,\"allow\":`許可`,\"allowOnce\":`1 回だけ許可`,\"allowAlways\":`常に許可`};const es={waiting:`Esperando aprobación`,\"detail.aria\":`Detalles de aprobación`,escalation:`La herramienta {toolName} solicita ejecución privilegiada`,reject:`Rechazar`,allow:`Permitir`,allowOnce:`permitir una vez`,allowAlways:`Permitir siempre`};const fr={waiting:`En attente d'approbation`,\"detail.aria\":`Détails de l'approbation`,escalation:`L'outil {toolName} demande une exécution privilégiée`,reject:`Rejeter`,allow:`Autoriser`,allowOnce:`Autoriser une fois`,allowAlways:`Toujours autoriser`};const de={waiting:`Warten auf Genehmigung`,\"detail.aria\":`Einzelheiten zur Genehmigung`,escalation:`Tool {toolName} fordert privilegierte Ausführung an`,reject:`Ablehnen`,allow:`Erlauben`,allowOnce:`Einmal zulassen`,allowAlways:`Immer zulassen`};const ru={waiting:`Ожидание одобрения`,\"detail.aria\":`Детали утверждения`,escalation:`Инструмент {toolName} запрашивает привилегированное выполнение`,reject:`Отклонить`,allow:`Разрешить`,allowOnce:`Разрешить один раз`,allowAlways:`Всегда разрешать`};const pt={waiting:`Aguardando aprovação`,\"detail.aria\":`Detalhes de aprovação`,escalation:`A ferramenta {toolName} solicita execução privilegiada`,reject:`Rejeitar`,allow:`Permitir`,allowOnce:`Permitir uma vez`,allowAlways:`Sempre permitir`};",
                "allowOnce:`允许一次`,allowAlways:`始终允许`,allowSession:`本次会话允许`};const en={waiting:`Waiting for approval`,\"detail.aria\":`Approval details`,escalation:`Tool {toolName} requests privileged execution`,reject:`Reject`,allow:`Allow`,allowOnce:`Allow once`,allowAlways:`Always allow`,allowSession:`Allow for this session`};const ja={\"waiting\":`承認待ち`,\"detail.aria\":`承認の詳細`,\"escalation\":`ツール {toolName} が特権実行を要求しています`,\"reject\":`拒否`,\"allow\":`許可`,\"allowOnce\":`1 回だけ許可`,\"allowAlways\":`常に許可`,\"allowSession\":`このセッションで許可`};const es={waiting:`Esperando aprobación`,\"detail.aria\":`Detalles de aprobación`,escalation:`La herramienta {toolName} solicita ejecución privilegiada`,reject:`Rechazar`,allow:`Permitir`,allowOnce:`permitir una vez`,allowAlways:`Permitir siempre`,allowSession:`Permitir en esta sesión`};const fr={waiting:`En attente d'approbation`,\"detail.aria\":`Détails de l'approbation`,escalation:`L'outil {toolName} demande une exécution privilégiée`,reject:`Rejeter`,allow:`Autoriser`,allowOnce:`Autoriser une fois`,allowAlways:`Toujours autoriser`,allowSession:`Autoriser pour cette session`};const de={waiting:`Warten auf Genehmigung`,\"detail.aria\":`Einzelheiten zur Genehmigung`,escalation:`Tool {toolName} fordert privilegierte Ausführung an`,reject:`Ablehnen`,allow:`Erlauben`,allowOnce:`Einmal zulassen`,allowAlways:`Immer zulassen`,allowSession:`Für diese Sitzung zulassen`};const ru={waiting:`Ожидание одобрения`,\"detail.aria\":`Детали утверждения`,escalation:`Инструмент {toolName} запрашивает привилегированное выполнение`,reject:`Отклонить`,allow:`Разрешить`,allowOnce:`Разрешить один раз`,allowAlways:`Всегда разрешать`,allowSession:`Разрешить на эту сессию`};const pt={waiting:`Aguardando aprovação`,\"detail.aria\":`Detalhes de aprovação`,escalation:`A ferramenta {toolName} solicita execução privilegiada`,reject:`Rejeitar`,allow:`Permitir`,allowOnce:`Permitir uma vez`,allowAlways:`Sempre permitir`,allowSession:`Permitir nesta sessão`};",
            ),
            (
                "answerApproval forward canAllowSession & grantPreview",
                "...request.displayReason===void 0?{}:{displayReason:request.displayReason},...request.signal===void 0?{}:{signal:request.signal}})",
                "...request.displayReason===void 0?{}:{displayReason:request.displayReason},...request.canAllowSession===true?{canAllowSession:true}:{},...request.grantPreview!==void 0?{grantPreview:request.grantPreview}:{},...request.signal===void 0?{}:{signal:request.signal}})",
            ),
        ],
    )

    src_locales = pkg_dir / "src" / "client" / "locales.ts"
    src_patched = False
    if src_locales.is_file():
        src_patched = _apply_strict_marker_patch(
            src_locales,
            marker=_M4_CLIENT_UI_APPROVAL_MARKER,
            required_snippets=("allowSession: '本次会话允许'", "allowSession: 'Allow for this session'"),
            replacements=[
                (
                    "src locales zh",
                    "  allowOnce: '允许一次',\n  allowAlways: '始终允许',\n} satisfies Record<string, string>",
                    f"  {_M4_CLIENT_UI_APPROVAL_MARKER}\n  allowOnce: '允许一次',\n  allowAlways: '始终允许',\n  allowSession: '本次会话允许',\n}} satisfies Record<string, string>",
                ),
                (
                    "src locales en",
                    "  allowOnce: 'Allow once',\n  allowAlways: 'Always allow',\n} satisfies Record<ApprovalKey, string>",
                    "  allowOnce: 'Allow once',\n  allowAlways: 'Always allow',\n  allowSession: 'Allow for this session',\n} satisfies Record<ApprovalKey, string>",
                ),
                (
                    "src locales ja",
                    "  'allowOnce': '1 回だけ許可',\n  'allowAlways': '常に許可',\n}",
                    "  'allowOnce': '1 回だけ許可',\n  'allowAlways': '常に許可',\n  'allowSession': 'このセッションで許可',\n}",
                ),
                (
                    "src locales es",
                    "  allowOnce: 'permitir una vez',\n  allowAlways: 'Permitir siempre',\n}",
                    "  allowOnce: 'permitir una vez',\n  allowAlways: 'Permitir siempre',\n  allowSession: 'Permitir en esta sesión',\n}",
                ),
                (
                    "src locales fr",
                    "  allowOnce: 'Autoriser une fois',\n  allowAlways: 'Toujours autoriser',\n}",
                    "  allowOnce: 'Autoriser une fois',\n  allowAlways: 'Toujours autoriser',\n  allowSession: 'Autoriser pour cette session',\n}",
                ),
                (
                    "src locales de",
                    "  allowOnce: 'Einmal zulassen',\n  allowAlways: 'Immer zulassen',\n}",
                    "  allowOnce: 'Einmal zulassen',\n  allowAlways: 'Immer zulassen',\n  allowSession: 'Für diese Sitzung zulassen',\n}",
                ),
                (
                    "src locales ru",
                    "  allowOnce: 'Разрешить один раз',\n  allowAlways: 'Всегда разрешать',\n}",
                    "  allowOnce: 'Разрешить один раз',\n  allowAlways: 'Всегда разрешать',\n  allowSession: 'Разрешить на эту сессию',\n}",
                ),
                (
                    "src locales pt",
                    "  allowOnce: 'Permitir uma vez',\n  allowAlways: 'Sempre permitir',\n}",
                    "  allowOnce: 'Permitir uma vez',\n  allowAlways: 'Sempre permitir',\n  allowSession: 'Permitir nesta sessão',\n}",
                ),
            ],
        )

    return {"clientJsPatched": js_patched, "srcTsPatched": src_patched}


# ── Conversation Header Utilities Order & Symmetrical Bottom-Toggle Icon ──────

_CONVERSATION_HEADER_MORE_ORDER_MARKER = "/* dsh-sora:conversation-header-more-order:v1 */"
_BETTER_SIDEBAR_BOTTOM_TOGGLE_MARKER = "/* dsh-sora:better-sidebar-bottom-toggle:v2 */"

_CONV_HEADER_UTILITIES_ANCHOR = (
    "(0,react_jsx_runtime.jsxs)(`div`,{className:ConversationRoot_module_css_default.headerUtilities,"
    "children:[renderSlot(`conversation.session.header.utilities`,{}),"
    "renderFactorySlot(`contextMenu.button`,{target:{kind:`sessionHeader`,value:{sessionId}},"
    "label:t(`header.more`),className:ConversationRoot_module_css_default.headerMenuButton,size:`sm`})]})"
)

_CONV_HEADER_UTILITIES_REPLACEMENT = (
    "(0,react_jsx_runtime.jsx)(`div`,{className:ConversationRoot_module_css_default.headerUtilities,"
    f"children:{_CONVERSATION_HEADER_MORE_ORDER_MARKER}"
    "renderSlot(`conversation.session.header.utilities`,{})})"
)

_CONV_REGISTER_SESSION_HEADER_ANCHOR = "yield registerSessionHeader();yield registerComposerBar()"

_CONV_REGISTER_SESSION_HEADER_REPLACEMENT = (
    "yield registerSessionHeader();"
    "yield slots.register({name:`conversation.session.header.utilities`,id:`dsh-sora:session-header-more`,"
    "order:500,locale:NS},({sessionId,renderFactorySlot,t})=>"
    "renderFactorySlot(`contextMenu.button`,{target:{kind:`sessionHeader`,value:{sessionId}},"
    "label:t(`header.more`),className:ConversationRoot_module_css_default.headerMenuButton,size:`sm`}));"
    "yield registerComposerBar()"
)


def patch_conversation_header_more_order(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `@deepseek-ai/dsh-client-ui-conversation/lib/client.js` so the session
    header overflow menu (`⋯`) participates in `conversation.session.header.utilities`
    at `order: 500` instead of being hardcoded after all utilities.

    This preserves exact default behavior on `minimal` (where `⋯` remains the last
    utility left of `headerCorner`) while allowing layout toggles such as
    `dsh-better-sidebar:bottom-toggle` (`order: 990`) to sit strictly to the right
    of `⋯` and immediately adjacent to the native right-sidebar toggle (`◨`) in
    both real DOM order and keyboard Tab order.
    """
    client_js = pkg_dir / "lib" / "client.js"
    if not client_js.is_file():
        raise FileNotFoundError(
            f"Expected dsh-client-ui-conversation client bundle missing: {client_js}"
        )

    js_patched = _apply_strict_marker_patch(
        client_js,
        marker=_CONVERSATION_HEADER_MORE_ORDER_MARKER,
        required_snippets=(
            "id:`dsh-sora:session-header-more`,order:500,locale:NS",
            "target:{kind:`sessionHeader`,value:{sessionId}}",
            "ConversationRoot_module_css_default.headerMenuButton",
        ),
        replacements=[
            (
                "header utilities container",
                _CONV_HEADER_UTILITIES_ANCHOR,
                _CONV_HEADER_UTILITIES_REPLACEMENT,
            ),
            (
                "register session header more utility",
                _CONV_REGISTER_SESSION_HEADER_ANCHOR,
                _CONV_REGISTER_SESSION_HEADER_REPLACEMENT,
            ),
        ],
    )
    return {"clientJsPatched": js_patched}


_BS_BOTTOM_TOGGLE_ANCHOR = (
    'function registerBottomToggle(ctx, store) {\n'
    '\t\t\treturn ctx.slots.inject("conversation.session.header.utilities", () => ctx.slots.register({\n'
    '\t\t\t\tname: "conversation.session.header.utilities",\n'
    '\t\t\t\tid: "dsh-better-sidebar:bottom-toggle",\n'
    '\t\t\t\torder: 10,\n'
    '\t\t\t\tregistrant: "dsh-better-sidebar"\n'
    '\t\t\t}, () => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(BottomDockToggle, { store })));\n'
    '\t\t}'
)

_BS_BOTTOM_TOGGLE_REPLACEMENT = (
    'function registerBottomToggle(ctx, store) {\n'
    f'\t\t\t{_BETTER_SIDEBAR_BOTTOM_TOGGLE_MARKER}\n'
    '\t\t\treturn ctx.slots.inject("conversation.session.header.utilities", () => ctx.slots.register({\n'
    '\t\t\t\tname: "conversation.session.header.utilities",\n'
    '\t\t\t\tid: "dsh-better-sidebar:bottom-toggle",\n'
    '\t\t\t\torder: 990,\n'
    '\t\t\t\tregistrant: "dsh-better-sidebar"\n'
    '\t\t\t}, () => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(BottomDockToggle, { store })));\n'
    '\t\t}'
)

_BS_BOTTOM_ICON_ANCHOR = (
    'const IconPanelBottomOutline16 = ({ size = 16, className }) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {\n'
    '\t\t\tclassName,\n'
    '\t\t\tstyle: {\n'
    '\t\t\t\tdisplay: "inline-flex",\n'
    '\t\t\t\twidth: size,\n'
    '\t\t\t\theight: size,\n'
    '\t\t\t\ttransform: "rotate(-90deg)"\n'
    '\t\t\t},\n'
    '\t\t\tchildren: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconPanelLeftOutlineRegular, { size })\n'
    '\t\t});'
)

_BS_BOTTOM_ICON_REPLACEMENT = (
    'const IconPanelBottomOutline16 = ({ size = 16, className }) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("svg", {\n'
    '\t\t\twidth: size,\n'
    '\t\t\theight: size,\n'
    '\t\t\tclassName,\n'
    '\t\t\tviewBox: "0 0 16 16",\n'
    '\t\t\tfill: "none",\n'
    '\t\t\tstrokeWidth: "1",\n'
    '\t\t\t"aria-hidden": "true",\n'
    '\t\t\t"data-dsh-sora-icon": "panel-bottom-outline",\n'
    '\t\t\tchildren: [\n'
    '\t\t\t\t/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {\n'
    '\t\t\t\t\td: "M13.5 1.5H2.5C1.94772 1.5 1.5 1.94772 1.5 2.5V13.5C1.5 14.0523 1.94772 14.5 2.5 14.5H13.5C14.0523 14.5 14.5 14.0523 14.5 13.5V2.5C14.5 1.94772 14.0523 1.5 13.5 1.5Z",\n'
    '\t\t\t\t\tstroke: "currentColor"\n'
    '\t\t\t\t}),\n'
    '\t\t\t\t/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {\n'
    '\t\t\t\t\td: "M1.5 10.5H14.5",\n'
    '\t\t\t\t\tstroke: "currentColor"\n'
    '\t\t\t\t})\n'
    '\t\t\t]\n'
    '\t\t});'
)

_BS_DOCK_FALLBACK_ANCHOR = (
    'function DockFallback({ store }) {\n'
    '\t\t\tconst phase = useSessionPhase((0, react.useSyncExternalStore)((0, react.useCallback)((callback) => store.subscribe(callback), [store]), (0, react.useCallback)(() => store.getSnapshot(), [store])).sessionId);\n'
    '\t\t\tconst rightOpen = useRightPanelOpen();\n'
    '\t\t\tconst [pos, setPos] = (0, react.useState)(() => measure(rightOpen));\n'
    '\t\t\tconst [headerEntry, setHeaderEntry] = (0, react.useState)(headerEntryPresent);\n'
    '\t\t\tconst rendered = phase !== void 0 && phase.blank && !headerEntry;\n'
    '\t\t\tconst onResize = (0, react.useCallback)(() => {\n'
    '\t\t\t\tif (document.hidden) return;\n'
    '\t\t\t\tconst next = measure(rightOpen);\n'
    '\t\t\t\tsetPos((prev) => prev.top === next.top && prev.left === next.left ? prev : next);\n'
    '\t\t\t\tsetHeaderEntry(headerEntryPresent());\n'
    '\t\t\t}, [rightOpen]);\n'
    '\t\t\t(0, react.useEffect)(() => {\n'
    '\t\t\t\twindow.addEventListener("resize", onResize);\n'
    '\t\t\t\treturn () => {\n'
    '\t\t\t\t\twindow.removeEventListener("resize", onResize);\n'
    '\t\t\t\t};\n'
    '\t\t\t}, [onResize]);\n'
    '\t\t\t(0, react.useEffect)(() => {\n'
    '\t\t\t\tif (!rendered) return;\n'
    '\t\t\t\tonResize();\n'
    '\t\t\t\tconst timer = setInterval(onResize, REALIGN_MS);\n'
    '\t\t\t\tconst onVisibilityChange = () => {\n'
    '\t\t\t\t\tif (!document.hidden) onResize();\n'
    '\t\t\t\t};\n'
    '\t\t\t\tdocument.addEventListener("visibilitychange", onVisibilityChange);\n'
    '\t\t\t\treturn () => {\n'
    '\t\t\t\t\tclearInterval(timer);\n'
    '\t\t\t\t\tdocument.removeEventListener("visibilitychange", onVisibilityChange);\n'
    '\t\t\t\t};\n'
    '\t\t\t}, [rendered, onResize]);\n'
    '\t\t\tif (phase === void 0 || !phase.blank) return null;\n'
    '\t\t\tif (headerEntry) return null;\n'
    '\t\t\treturn (0, react_dom.createPortal)(/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {\n'
    '\t\t\t\tclassName: sidebar_module_css_default.dockFallback,\n'
    '\t\t\t\t"data-dsh-dock-fallback": true,\n'
    '\t\t\t\tstyle: {\n'
    '\t\t\t\t\ttop: pos.top,\n'
    '\t\t\t\t\tleft: pos.left\n'
    '\t\t\t\t},\n'
    '\t\t\t\tchildren: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(BottomDockToggle, { store })\n'
    '\t\t\t}), document.body);\n'
    '\t\t}'
)

_BS_DOCK_FALLBACK_REPLACEMENT = (
    'function findBlankHeaderTitleRow() {\n'
    '\t\t\tif (typeof document === "undefined") return null;\n'
    '\t\t\treturn document.querySelector("header.wSkVaW_headerBlank .wSkVaW_titleRow");\n'
    '\t\t}\n'
    '\t\tfunction DockFallback({ store }) {\n'
    '\t\t\tconst phase = useSessionPhase((0, react.useSyncExternalStore)((0, react.useCallback)((callback) => store.subscribe(callback), [store]), (0, react.useCallback)(() => store.getSnapshot(), [store])).sessionId);\n'
    '\t\t\tconst rightOpen = useRightPanelOpen();\n'
    '\t\t\tconst [pos, setPos] = (0, react.useState)(() => measure(rightOpen));\n'
    '\t\t\tconst [headerEntry, setHeaderEntry] = (0, react.useState)(headerEntryPresent);\n'
    '\t\t\tconst [inlineHost, setInlineHost] = (0, react.useState)(findBlankHeaderTitleRow);\n'
    '\t\t\tconst isBlank = phase !== void 0 && phase.blank;\n'
    '\t\t\tconst activeInlineHost = inlineHost !== null && inlineHost.isConnected ? inlineHost : null;\n'
    '\t\t\tconst rendered = isBlank && !headerEntry;\n'
    '\t\t\tconst onResize = (0, react.useCallback)(() => {\n'
    '\t\t\t\tif (document.hidden) return;\n'
    '\t\t\t\tconst nextHeaderEntry = headerEntryPresent();\n'
    '\t\t\t\tsetHeaderEntry((prev) => prev === nextHeaderEntry ? prev : nextHeaderEntry);\n'
    '\t\t\t\tconst nextHost = findBlankHeaderTitleRow();\n'
    '\t\t\t\tsetInlineHost((prev) => prev === nextHost ? prev : nextHost);\n'
    '\t\t\t\tif (nextHost === null && !nextHeaderEntry) {\n'
    '\t\t\t\t\tconst next = measure(rightOpen);\n'
    '\t\t\t\t\tsetPos((prev) => prev.top === next.top && prev.left === next.left ? prev : next);\n'
    '\t\t\t\t}\n'
    '\t\t\t}, [rightOpen]);\n'
    '\t\t\t(0, react.useEffect)(() => {\n'
    '\t\t\t\twindow.addEventListener("resize", onResize);\n'
    '\t\t\t\treturn () => {\n'
    '\t\t\t\t\twindow.removeEventListener("resize", onResize);\n'
    '\t\t\t\t};\n'
    '\t\t\t}, [onResize]);\n'
    '\t\t\t(0, react.useEffect)(() => {\n'
    '\t\t\t\tif (!isBlank) {\n'
    '\t\t\t\t\tsetInlineHost(null);\n'
    '\t\t\t\t\treturn;\n'
    '\t\t\t\t}\n'
    '\t\t\t\tonResize();\n'
    '\t\t\t\tconst observerTarget = document.querySelector(".pI_x6G_centerCol") ?? document.body;\n'
    '\t\t\t\tconst mo = typeof MutationObserver === "function" && observerTarget ? new MutationObserver(() => {\n'
    '\t\t\t\t\tconst nextHeaderEntry = headerEntryPresent();\n'
    '\t\t\t\t\tsetHeaderEntry((prev) => prev === nextHeaderEntry ? prev : nextHeaderEntry);\n'
    '\t\t\t\t\tconst nextHost = findBlankHeaderTitleRow();\n'
    '\t\t\t\t\tsetInlineHost((prev) => prev === nextHost ? prev : nextHost);\n'
    '\t\t\t\t}) : null;\n'
    '\t\t\t\tmo?.observe(observerTarget, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });\n'
    '\t\t\t\tconst timer = activeInlineHost === null ? setInterval(onResize, REALIGN_MS) : void 0;\n'
    '\t\t\t\tconst onVisibilityChange = () => {\n'
    '\t\t\t\t\tif (!document.hidden) onResize();\n'
    '\t\t\t\t};\n'
    '\t\t\t\tdocument.addEventListener("visibilitychange", onVisibilityChange);\n'
    '\t\t\t\treturn () => {\n'
    '\t\t\t\t\tmo?.disconnect();\n'
    '\t\t\t\t\tif (timer !== void 0) clearInterval(timer);\n'
    '\t\t\t\t\tdocument.removeEventListener("visibilitychange", onVisibilityChange);\n'
    '\t\t\t\t};\n'
    '\t\t\t}, [isBlank, activeInlineHost, onResize]);\n'
    '\t\t\tif (!rendered) return null;\n'
    '\t\t\tif (activeInlineHost !== null) {\n'
    '\t\t\t\treturn (0, react_dom.createPortal)(/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {\n'
    '\t\t\t\t\tclassName: sidebar_module_css_default.dockFallback,\n'
    '\t\t\t\t\t"data-dsh-dock-fallback": true,\n'
    '\t\t\t\t\t"data-dsh-dock-fallback-inline": "true",\n'
    '\t\t\t\t\tchildren: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(BottomDockToggle, { store })\n'
    '\t\t\t\t}), activeInlineHost);\n'
    '\t\t\t}\n'
    '\t\t\treturn (0, react_dom.createPortal)(/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {\n'
    '\t\t\t\tclassName: sidebar_module_css_default.dockFallback,\n'
    '\t\t\t\t"data-dsh-dock-fallback": true,\n'
    '\t\t\t\tstyle: {\n'
    '\t\t\t\t\ttop: pos.top,\n'
    '\t\t\t\t\tleft: pos.left\n'
    '\t\t\t\t},\n'
    '\t\t\t\tchildren: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(BottomDockToggle, { store })\n'
    '\t\t\t}), document.body);\n'
    '\t\t}'
)

_BS_BOTTOM_TOGGLE_REQUIRED_SNIPPETS = (
    'id: "dsh-better-sidebar:bottom-toggle",\n\t\t\t\torder: 990,',
    '"data-dsh-sora-icon": "panel-bottom-outline"',
    'd: "M1.5 10.5H14.5"',
    '"data-dsh-dock-fallback-inline": "true"',
)


def patch_better_sidebar_bottom_toggle(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `dsh-better-sidebar` (`lib/client.js` and optional `lib/client-registry.js`):
      1. Raise `dsh-better-sidebar:bottom-toggle` slot order from `10` to `990`
         so it renders at the far right of `conversation.session.header.utilities`,
         immediately beside the native right-sidebar toggle (`◨`) in DOM & Tab order.
      2. Replace the rotated `IconPanelBottomOutline16` span with an un-rotated,
         strictly homologous 16×16 SVG matching `IconPanelLeftOutlineRegular`
         (identical `viewBox`, outer 13×13 rounded frame, `strokeWidth="1"`, and
         symmetric `y = 10.5` bottom pane divider).
      3. Mount blank-session `DockFallback` inline inside
         `header.wSkVaW_headerBlank .wSkVaW_titleRow` (when present) so the
         bottom-bar toggle rides AppFrame's native `grid-template-columns`
         transition with 0ms lag instead of waiting on a 500ms `setInterval` poll.

    Idempotent with strict `count == 1` marker & required_snippets integrity checks.
    Callers on `minimal` presets without `dsh-better-sidebar` skip invoking this helper.
    """
    client_js = pkg_dir / "lib" / "client.js"
    if not client_js.is_file():
        raise FileNotFoundError(
            f"Expected dsh-better-sidebar client bundle missing: {client_js}"
        )

    replacements = [
        ("registerBottomToggle order 990", _BS_BOTTOM_TOGGLE_ANCHOR, _BS_BOTTOM_TOGGLE_REPLACEMENT),
        ("IconPanelBottomOutline16 symmetric 16x16 SVG", _BS_BOTTOM_ICON_ANCHOR, _BS_BOTTOM_ICON_REPLACEMENT),
        ("DockFallback inline blank-header portal (0ms rightbar sync)", _BS_DOCK_FALLBACK_ANCHOR, _BS_DOCK_FALLBACK_REPLACEMENT),
    ]

    client_patched = _apply_strict_marker_patch(
        client_js,
        marker=_BETTER_SIDEBAR_BOTTOM_TOGGLE_MARKER,
        required_snippets=_BS_BOTTOM_TOGGLE_REQUIRED_SNIPPETS,
        replacements=replacements,
    )

    registry_js = pkg_dir / "lib" / "client-registry.js"
    registry_patched = False
    if registry_js.is_file():
        registry_patched = _apply_strict_marker_patch(
            registry_js,
            marker=_BETTER_SIDEBAR_BOTTOM_TOGGLE_MARKER,
            required_snippets=_BS_BOTTOM_TOGGLE_REQUIRED_SNIPPETS,
            replacements=replacements,
        )

    return {
        "clientJsPatched": client_patched,
        "clientRegistryJsPatched": registry_patched,
    }


_COMPOSER_PREDICTIONS_SINGLE_MARKER = "/* dsh-sora:composer-predictions-single-v1 */"

_CP_INDEX_DEFAULTS_ANCHOR = "  maxSuggestions: 3,"
_CP_INDEX_DEFAULTS_REPLACEMENT = "  maxSuggestions: 1,"
_CP_INDEX_RESOLVE_ANCHOR = "    maxSuggestions: option('maxSuggestions', 1, 5),"
_CP_INDEX_RESOLVE_REPLACEMENT = (
    f"    {_COMPOSER_PREDICTIONS_SINGLE_MARKER}\n"
    "    maxSuggestions: 1,"
)
_CP_INDEX_REQUIRED_SNIPPETS = (
    "maxSuggestions: 1,",
)

_CP_CLIENT_SETTLE_ANCHOR = """          const settle = (items) => {
            if (controller.signal.aborted) return
            setGhost((previous) => {
              if (previous.mode !== mode) return previous
              if (items.length === 0) return NO_GHOST
              return { mode, items, index: 0, stream: '', active: false }
            })
          }"""
_CP_CLIENT_SETTLE_REPLACEMENT = f"""          const settle = (items) => {{
            {_COMPOSER_PREDICTIONS_SINGLE_MARKER}
            if (controller.signal.aborted) return
            const single = Array.isArray(items) ? items.slice(0, 1) : []
            setGhost((previous) => {{
              if (previous.mode !== mode) return previous
              if (single.length === 0) return NO_GHOST
              return {{ mode, items: single, index: 0, stream: '', active: false }}
            }})
          }}"""
_CP_CLIENT_READY_EN_ANCHOR = (
    "ready: 'Suggestion: {text}. Press Tab to accept. Alt+Down or Alt+Up changes candidates. Escape dismisses.',"
)
_CP_CLIENT_READY_EN_REPLACEMENT = (
    "ready: 'Suggestion: {text}. Press Tab to accept. Escape dismisses.',"
)
_CP_CLIENT_READY_ZH_ANCHOR = (
    "ready: '建议：{text}。按 Tab 采纳，Alt+↓ 或 Alt+↑ 切换，Escape 关闭。',"
)
_CP_CLIENT_READY_ZH_REPLACEMENT = (
    "ready: '建议：{text}。按 Tab 采纳，Escape 关闭。',"
)
_CP_CLIENT_REQUIRED_SNIPPETS = (
    "const single = Array.isArray(items) ? items.slice(0, 1) : []",
    "ready: 'Suggestion: {text}. Press Tab to accept. Escape dismisses.',",
    "ready: '建议：{text}。按 Tab 采纳，Escape 关闭。',",
)


def patch_composer_predictions_single_suggestion(pkg_dir: Path) -> dict[str, bool]:
    """
    Patch `dsh-composer-predictions` (`index.js`, `client.js`, and locale metadata)
    so input prediction strictly generates and renders a single candidate:
      1. Host (`index.js`): default and clamp `maxSuggestions` to `1` even if an
         external overlay sets `maxSuggestions: 3`, saving ~2/3 prediction tokens
         and cutting auxiliary LLM latency.
      2. Client (`client.js`): cap settled candidates to `items.slice(0, 1)` so
         the multi-candidate `1/3` counter badge next to `Tab` never renders,
         leaving clean single-line prediction with `Tab` to accept and `Esc` to dismiss.
      3. Locale copy (`client.js`, `locale/zh.json`, `locale/en.json`): remove
         multi-candidate switching copy.

    Idempotent with strict `count == 1` marker & required_snippets integrity checks.
    """
    index_js = pkg_dir / "index.js"
    client_js = pkg_dir / "client.js"
    if not index_js.is_file():
        raise FileNotFoundError(
            f"Expected dsh-composer-predictions host bundle missing: {index_js}"
        )
    if not client_js.is_file():
        raise FileNotFoundError(
            f"Expected dsh-composer-predictions client bundle missing: {client_js}"
        )

    index_patched = _apply_strict_marker_patch(
        index_js,
        marker=_COMPOSER_PREDICTIONS_SINGLE_MARKER,
        required_snippets=_CP_INDEX_REQUIRED_SNIPPETS,
        replacements=[
            ("DEFAULTS.maxSuggestions = 1", _CP_INDEX_DEFAULTS_ANCHOR, _CP_INDEX_DEFAULTS_REPLACEMENT),
            ("resolveOptions maxSuggestions clamp to 1", _CP_INDEX_RESOLVE_ANCHOR, _CP_INDEX_RESOLVE_REPLACEMENT),
        ],
    )

    client_patched = _apply_strict_marker_patch(
        client_js,
        marker=_COMPOSER_PREDICTIONS_SINGLE_MARKER,
        required_snippets=_CP_CLIENT_REQUIRED_SNIPPETS,
        replacements=[
            ("settle single candidate clamp", _CP_CLIENT_SETTLE_ANCHOR, _CP_CLIENT_SETTLE_REPLACEMENT),
            ("en ready copy single candidate", _CP_CLIENT_READY_EN_ANCHOR, _CP_CLIENT_READY_EN_REPLACEMENT),
            ("zh ready copy single candidate", _CP_CLIENT_READY_ZH_ANCHOR, _CP_CLIENT_READY_ZH_REPLACEMENT),
        ],
    )

    locale_patched = False
    locale_replacements = (
        (
            pkg_dir / "locale" / "zh.json",
            "按 Tab 采纳，Alt+↓ 切换候选。",
            "按 Tab 采纳。",
        ),
        (
            pkg_dir / "locale" / "en.json",
            "press Tab to accept and Alt+Down to cycle candidates.",
            "press Tab to accept.",
        ),
    )
    for locale_path, old_copy, new_copy in locale_replacements:
        if not locale_path.is_file():
            continue
        raw = locale_path.read_text(encoding="utf-8")
        if old_copy in raw:
            locale_path.write_text(raw.replace(old_copy, new_copy, 1), encoding="utf-8")
            locale_patched = True

    return {
        "indexJsPatched": index_patched,
        "clientJsPatched": client_patched,
        "localePatched": locale_patched,
    }


_LLM_STREAM_OVERRIDE_MARKER = "/* dsh-sora:llm-stream-override-v1 */"
_LLM_STREAM_OVERRIDE_ANCHOR = (
    "\t\tstreamWithRegistration(options, prepared) {\n"
    '\t\t\treturn this.ctx.waterfall(this, "llm/stream", options, () => this.adapterStream(options, prepared));\n'
    "\t\t}"
)
_LLM_STREAM_OVERRIDE_REPLACEMENT = (
    "\t\tstreamWithRegistration(options, prepared) {\n"
    f"\t\t\t{_LLM_STREAM_OVERRIDE_MARKER}\n"
    '\t\t\tif (this.ctx?.events && typeof this.ctx.events.dispatch === "function") {\n'
    '\t\t\t\tconst callbacks = this.ctx.events.dispatch("waterfall", [this, "llm/stream", options]);\n'
    "\t\t\t\tlet currentOptions = options;\n"
    "\t\t\t\tlet overridden = false;\n"
    "\t\t\t\tconst run = (index) => {\n"
    "\t\t\t\t\tif (index >= callbacks.length) {\n"
    "\t\t\t\t\t\treturn overridden ? this.adapterStream(currentOptions, void 0) : this.adapterStream(options, prepared);\n"
    "\t\t\t\t\t}\n"
    "\t\t\t\t\tlet called = false;\n"
    "\t\t\t\t\tconst next = (overrideOptions) => {\n"
    '\t\t\t\t\t\tif (called) throw new Error("next() called multiple times");\n'
    "\t\t\t\t\t\tcalled = true;\n"
    "\t\t\t\t\t\tif (overrideOptions !== void 0) {\n"
    "\t\t\t\t\t\t\tcurrentOptions = overrideOptions;\n"
    "\t\t\t\t\t\t\toverridden = true;\n"
    "\t\t\t\t\t\t}\n"
    "\t\t\t\t\t\treturn run(index + 1);\n"
    "\t\t\t\t\t};\n"
    "\t\t\t\t\treturn callbacks[index](currentOptions, next);\n"
    "\t\t\t\t};\n"
    "\t\t\t\treturn run(0);\n"
    "\t\t\t}\n"
    '\t\t\treturn this.ctx.waterfall(this, "llm/stream", options, (overrideOptions) => overrideOptions === void 0 ? this.adapterStream(options, prepared) : this.adapterStream(overrideOptions, void 0));\n'
    "\t\t}"
)
_LLM_STREAM_OVERRIDE_REQUIRED_SNIPPETS = (
    "return overridden ? this.adapterStream(currentOptions, void 0) : this.adapterStream(options, prepared);",
    "overrideOptions === void 0 ? this.adapterStream(options, prepared) : this.adapterStream(overrideOptions, void 0)",
)


def patch_llm_stream_override(pkg_dir: Path) -> dict[str, bool]:
    """
    Minimal surgical patch for `@deepseek-ai/dsh-llm/lib/index.js` so `llm/stream`
    waterfall listeners may call `next(overrideOptions)` with a cloned, redacted
    `GenerateOptions` payload without re-entering `llm/stream`:
      - Calling `next()` with `undefined` preserves exact upstream behavior
        `this.adapterStream(options, prepared)` (100% backward compatible).
      - Calling `next(overrideOptions)` dispatches `this.adapterStream(overrideOptions, undefined)`
        directly without re-triggering any `llm/stream` listeners.
      - Works both under real Cordis `ctx.events.dispatch('waterfall', ...)` (whose
        default `ctx.waterfall` drops arguments to `next()`) and standalone `ctx.waterfall`
        mocks.

    Idempotent with strict marker & required_snippets checks.
    """
    lib_js = pkg_dir / "lib" / "index.js"
    if not lib_js.is_file():
        raise FileNotFoundError(f"Expected @deepseek-ai/dsh-llm bundle missing: {lib_js}")

    lib_patched = _apply_strict_marker_patch(
        lib_js,
        marker=_LLM_STREAM_OVERRIDE_MARKER,
        required_snippets=_LLM_STREAM_OVERRIDE_REQUIRED_SNIPPETS,
        replacements=[
            (
                "streamWithRegistration overrideOptions support",
                _LLM_STREAM_OVERRIDE_ANCHOR,
                _LLM_STREAM_OVERRIDE_REPLACEMENT,
            ),
        ],
    )
    return {"libJsPatched": lib_patched}
