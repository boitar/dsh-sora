#!/usr/bin/env python3
"""
Open-source hygiene & security auditor for DSH Sora.

Checks:
  1. Required open-source compliance files: LICENSE (MIT) and THIRD_PARTY_NOTICES.md.
  2. Zero real API secrets (`sk-[A-Za-z0-9_-]{12,}`, PEM private keys, etc.) in tracked/workspace files.
  3. Zero forbidden private/untracked files (`.credentials.yaml`, `.env`, `overlay.local/`, `*.local.*`).
  4. Deny-list terms check (built-in generic internal-leak guards + optional `--deny-word` /
     `--deny-file` / `DSH_SORA_DENY_WORDS` custom organization deny-list).
  5. Baseline integrity: `runtime/cordis.base-clean.yml` locks loopback host `'127.0.0.1'` and has no duplicate keys.
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from pathlib import Path

SECRET_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("openai-style-sk", re.compile(r"(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{12,}")),
    ("pem-private-key", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----")),
]

# Built-in generic internal-leak indicators (pure open-source; callers may pass
# extra organization-specific terms via --deny-word / --deny-file / env).
DEFAULT_DENY_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("intranet-tld", re.compile(r"https?://[^\s/\"']+\.(?:corp|intranet|internal|lan)(?::\d+)?(?:/|\b)", re.IGNORECASE)),
]

FORBIDDEN_BASENAMES = {
    ".credentials.yaml",
    ".env",
}
FORBIDDEN_DIR_PREFIXES = (
    "overlay.local/",
)
LOCAL_FILE_RE = re.compile(r"(^|/)[^/]+\.local\.[^/]+$")

SKIP_DIRS = {
    ".git",
    "node_modules",
    "dist",
    ".build",
    "__pycache__",
}
BINARY_EXTS = {
    ".png", ".jpg", ".jpeg", ".gif", ".ico", ".icns", ".webp",
    ".zip", ".tar", ".gz", ".tgz", ".exe", ".dll", ".dylib", ".so", ".node",
    ".woff", ".woff2", ".ttf", ".pdf",
}


def _git_tracked_files(repo_dir: Path) -> list[str] | None:
    try:
        res = subprocess.run(
            ["git", "-C", str(repo_dir), "ls-files"],
            check=True,
            capture_output=True,
            text=True,
        )
        return [line.strip() for line in res.stdout.splitlines() if line.strip()]
    except Exception:
        return None


def _iter_repo_files(repo_dir: Path) -> list[Path]:
    files: list[Path] = []
    for root, dirs, filenames in os.walk(repo_dir):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for fname in filenames:
            files.append(Path(root) / fname)
    return sorted(files)


def _check_cordis_baseline(cordis_path: Path, errors: list[str]) -> None:
    if not cordis_path.is_file():
        errors.append(f"[MISSING_BASELINE] Missing {cordis_path.name}")
        return
    text = cordis_path.read_text(encoding="utf-8")
    if "host: '127.0.0.1'" not in text and 'host: "127.0.0.1"' not in text:
        errors.append("[BASELINE_HOST] runtime/cordis.base-clean.yml must lock webserver host to '127.0.0.1'")

    # Detect duplicate top-level `- id:` entries or duplicate keys within the same row block.
    seen_ids: set[str] = set()
    current_row_keys: set[str] = set()
    current_id = ""
    for lineno, raw in enumerate(text.splitlines(), 1):
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        m_id = re.match(r"^-\s+id:\s+([A-Za-z0-9_.-]+)\s*$", raw)
        if m_id:
            current_id = m_id.group(1)
            if current_id in seen_ids:
                errors.append(f"[DUPLICATE_ID] Duplicate row id {current_id!r} in cordis.base-clean.yml:{lineno}")
            seen_ids.add(current_id)
            current_row_keys = {"id"}
            continue
        m_key = re.match(r"^  ([A-Za-z0-9_-]+):", raw)
        if m_key and current_id:
            k = m_key.group(1)
            if k in current_row_keys:
                errors.append(
                    f"[DUPLICATE_KEY] Duplicate key {k!r} in row {current_id!r} at cordis.base-clean.yml:{lineno}"
                )
            current_row_keys.add(k)


def audit_repository(
    repo_dir: Path,
    *,
    deny_words: list[str] | None = None,
    check_workspace_forbidden: bool = True,
) -> list[str]:
    repo_dir = repo_dir.resolve()
    errors: list[str] = []

    # 1. License & third-party notices
    license_path = repo_dir / "LICENSE"
    if not license_path.is_file() or "MIT License" not in license_path.read_text(encoding="utf-8", errors="ignore"):
        errors.append("[LICENSE] Missing or invalid MIT LICENSE file at repository root")

    notices_path = repo_dir / "THIRD_PARTY_NOTICES.md"
    if not notices_path.is_file() or len(notices_path.read_text(encoding="utf-8", errors="ignore").strip()) < 40:
        errors.append("[NOTICES] Missing or empty THIRD_PARTY_NOTICES.md at repository root")

    # 2. Check tracked files for forbidden secrets/overlays
    tracked = _git_tracked_files(repo_dir)
    if tracked is not None:
        for rel in tracked:
            base = Path(rel).name
            if base in FORBIDDEN_BASENAMES or base.startswith(".env."):
                errors.append(f"[TRACKED_SECRET_FILE] Forbidden file tracked in Git: {rel}")
            if any(rel.startswith(prefix) for prefix in FORBIDDEN_DIR_PREFIXES):
                errors.append(f"[TRACKED_OVERLAY] Forbidden local overlay tracked in Git: {rel}")
            if LOCAL_FILE_RE.search(rel):
                errors.append(f"[TRACKED_LOCAL_FILE] Forbidden *.local.* file tracked in Git: {rel}")

    # 3. Compile extra deny-word patterns
    compiled_deny: list[tuple[str, re.Pattern[str]]] = list(DEFAULT_DENY_PATTERNS)
    extra_words = list(deny_words or [])
    env_words = os.environ.get("DSH_SORA_DENY_WORDS", "").strip()
    if env_words:
        extra_words.extend(w.strip() for w in env_words.split(",") if w.strip())
    for word in extra_words:
        if not word:
            continue
        compiled_deny.append((f"deny:{word}", re.compile(re.escape(word), re.IGNORECASE)))

    # 4. Walk repository files
    for path in _iter_repo_files(repo_dir):
        rel = path.relative_to(repo_dir).as_posix()
        base = path.name

        if check_workspace_forbidden:
            if base in FORBIDDEN_BASENAMES or base.startswith(".env."):
                errors.append(f"[FORBIDDEN_FILE] Residual forbidden file in workspace: {rel}")
            if any(rel.startswith(prefix) for prefix in FORBIDDEN_DIR_PREFIXES):
                errors.append(f"[FORBIDDEN_DIR] Residual local overlay file in workspace: {rel}")
            if LOCAL_FILE_RE.search(rel):
                errors.append(f"[FORBIDDEN_LOCAL_FILE] Residual *.local.* file in workspace: {rel}")

        # Check path itself against custom deny words
        for label, pat in compiled_deny:
            if label.startswith("deny:") and pat.search(rel):
                errors.append(f"[DENY_PATH] Path matches {label}: {rel}")

        if path.suffix.lower() in BINARY_EXTS or path.is_symlink():
            continue

        try:
            content = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue

        for label, pat in SECRET_PATTERNS:
            for m in pat.finditer(content):
                lineno = content.count("\n", 0, m.start()) + 1
                errors.append(f"[SECRET:{label}] Potential secret in {rel}:{lineno}")

        for label, pat in compiled_deny:
            for m in pat.finditer(content):
                lineno = content.count("\n", 0, m.start()) + 1
                errors.append(f"[DENY:{label}] Forbidden term matched in {rel}:{lineno}")

    # 5. Cordis baseline integrity
    _check_cordis_baseline(repo_dir / "runtime" / "cordis.base-clean.yml", errors)

    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Audit DSH Sora repository for open-source hygiene and security.")
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parent.parent, help="Repository root")
    parser.add_argument("--deny-word", action="append", default=[], help="Extra case-insensitive forbidden term (repeatable)")
    parser.add_argument("--deny-file", type=Path, help="Optional newline-delimited file of forbidden terms")
    args = parser.parse_args(argv)

    words = list(args.deny_word)
    if args.deny_file and args.deny_file.is_file():
        for line in args.deny_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                words.append(line)

    errors = audit_repository(args.repo, deny_words=words)
    if errors:
        print(f"AUDIT FAILED ({len(errors)} issue(s)):", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print(f"AUDIT PASSED: {args.repo.resolve()} is clean (0 issues).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
