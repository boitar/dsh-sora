#!/usr/bin/env python3
"""
Out-of-repo overlay merger for DSH Sora.

Reads an external overlay directory (`--overlay <dir>`) and merges branding,
default provider settings, and plugin selections into an isolated build staging
directory (`--out <dir>`), without ever modifying tracked source files.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import sys
from pathlib import Path
from typing import Any

from brand_icons import resolve_contained_overlay_path
from build_common import assert_disjoint_cordis_layers, extract_cordis_plugin_ids

SECRET_RE = re.compile(r"(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{12,}")
INCOMPATIBLE_PLUGINS = {
    ("dsh-better-sidebar", "0.34.0-alpha"),
}
ALLOWED_REPO_SUBDIRS = {".build", "dist", "build", "out"}


def _contains_secret(value: Any, path: str = "$") -> str | None:
    if isinstance(value, str):
        if SECRET_RE.search(value):
            return path
        return None
    if isinstance(value, dict):
        for k, v in value.items():
            found = _contains_secret(v, f"{path}.{k}")
            if found:
                return found
    elif isinstance(value, list):
        for i, item in enumerate(value):
            found = _contains_secret(item, f"{path}[{i}]")
            if found:
                return found
    return None


def _ensure_safe_out_dir(repo_dir: Path, out_dir: Path) -> None:
    repo_resolved = repo_dir.resolve()
    out_resolved = out_dir.resolve()
    if out_resolved == repo_resolved:
        raise ValueError("--out must not be the repository root itself")
    try:
        rel = out_resolved.relative_to(repo_resolved)
    except ValueError:
        return  # Output is outside repository: always safe.
    if not rel.parts or rel.parts[0] not in ALLOWED_REPO_SUBDIRS:
        raise ValueError(
            f"--out inside repository must live under one of {sorted(ALLOWED_REPO_SUBDIRS)}, "
            f"got: {rel.as_posix()}"
        )


def _merge_plugins(lock_data: dict[str, Any], overlay_plugins: dict[str, Any]) -> dict[str, Any]:
    profiles = lock_data.get("profiles", {})
    profile_name = overlay_plugins.get("profile", "standard")
    if profile_name not in profiles:
        raise ValueError(f"Unknown plugin profile {profile_name!r}; expected one of {sorted(profiles)}")

    merged_map: dict[str, dict[str, Any]] = {}
    base_list = profiles[profile_name].get("communityPlugins", [])
    for entry in base_list:
        merged_map[entry["name"]] = dict(entry)

    for entry in overlay_plugins.get("extra", []):
        name = entry.get("name", "").strip()
        version = entry.get("version", "").strip()
        if not name or not version:
            raise ValueError("Each entry in plugins.extra must specify non-empty name and version")
        if (name, version) in INCOMPATIBLE_PLUGINS or (
            name == "dsh-better-sidebar" and "alpha" in version.lower()
        ):
            raise ValueError(f"Refusing incompatible plugin version: {name}@{version}")
        merged_map[name] = {"name": name, "version": version}

    return {
        "profile": profile_name,
        "communityPlugins": list(merged_map.values()),
        "disabledIds": list(overlay_plugins.get("disabledIds", [])),
    }


def _collect_inserted_ids(yaml_text: str) -> set[str]:
    """Collect row IDs declared inside top-level `- insert:` blocks."""
    inserted: set[str] = set()
    in_insert = False
    for raw in yaml_text.splitlines():
        if re.match(r"^-\s+insert:\s*$", raw):
            in_insert = True
            continue
        if re.match(r"^-\s+\S", raw):
            in_insert = False
            continue
        if in_insert:
            m = re.match(r"^    -\s+id:\s+([A-Za-z0-9_.-]+)\s*$", raw)
            if m:
                inserted.add(m.group(1))
    return inserted


def _deduplicate_insert_blocks(extra_yaml: str, already_inserted_ids: set[str]) -> str:
    """
    Remove duplicate `    - id: <id>` rows inside `- insert:` blocks of `extra_yaml`
    when `<id>` was already inserted by an earlier layer (e.g. `cordis.standard.yml`),
    while preserving all top-level `- id:` mutation blocks intact.
    """
    if not already_inserted_ids:
        return extra_yaml
    lines = extra_yaml.splitlines()
    out: list[str] = []
    i = 0
    while i < len(lines):
        line = lines[i]
        if re.match(r"^-\s+insert:\s*$", line):
            insert_header = line
            i += 1
            kept_rows: list[list[str]] = []
            cur_row: list[str] = []
            cur_id: str | None = None
            while i < len(lines) and not re.match(r"^-\s+\S", lines[i]):
                cur_line = lines[i]
                m_row = re.match(r"^    -\s+id:\s+([A-Za-z0-9_.-]+)\s*$", cur_line)
                if m_row:
                    if cur_row and (cur_id not in already_inserted_ids):
                        kept_rows.append(cur_row)
                    cur_id = m_row.group(1)
                    cur_row = [cur_line]
                elif cur_row:
                    cur_row.append(cur_line)
                else:
                    # Comment or blank line before first row in - insert:
                    if cur_line.strip().startswith("#"):
                        out.append(cur_line)
                i += 1
            if cur_row and (cur_id not in already_inserted_ids):
                kept_rows.append(cur_row)
            if kept_rows:
                out.append(insert_header)
                for row_lines in kept_rows:
                    out.extend(row_lines)
        else:
            out.append(line)
            i += 1
    return "\n".join(out)


def apply_overlay(
    repo_dir: Path,
    overlay_dir: Path,
    out_dir: Path,
    *,
    standard_cordis_text: str | None = None,
) -> dict[str, Any]:
    repo_dir = repo_dir.resolve()
    overlay_dir = overlay_dir.resolve()
    out_dir = out_dir.resolve()

    _ensure_safe_out_dir(repo_dir, out_dir)

    overlay_json_path = overlay_dir / "overlay.json"
    if not overlay_json_path.is_file():
        raise FileNotFoundError(f"Overlay manifest not found: {overlay_json_path}")

    overlay = json.loads(overlay_json_path.read_text(encoding="utf-8"))
    if overlay.get("schemaVersion") != 1:
        raise ValueError(f"Unsupported overlay schemaVersion: {overlay.get('schemaVersion')!r}")

    secret_path = _contains_secret(overlay)
    if secret_path is not None:
        raise ValueError(f"Refusing to merge overlay containing real API key pattern at {secret_path}")

    base_app_path = repo_dir / "internal" / "config" / "defaults" / "app.json"
    lock_path = repo_dir / "runtime" / "upstream.lock.json"
    base_cordis_path = repo_dir / "runtime" / "cordis.base-clean.yml"
    bundle_base_cordis_path = repo_dir / "runtime" / "cordis.bundle-base.yml"

    for req in (base_app_path, lock_path, base_cordis_path, bundle_base_cordis_path):
        if not req.is_file():
            raise FileNotFoundError(f"Required repository file missing: {req}")

    app_cfg = json.loads(base_app_path.read_text(encoding="utf-8"))
    lock_data = json.loads(lock_path.read_text(encoding="utf-8"))
    base_cordis = base_cordis_path.read_text(encoding="utf-8")
    bundle_base_cordis = bundle_base_cordis_path.read_text(encoding="utf-8")

    # Merge brand fields
    brand = overlay.get("brand", {})
    for src_key, dst_key in (
        ("appName", "appName"),
        ("appId", "appId"),
        ("windowTitle", "windowTitle"),
    ):
        if isinstance(brand.get(src_key), str) and brand[src_key].strip():
            app_cfg[dst_key] = brand[src_key].strip()

    # Merge default provider settings
    defaults = overlay.get("defaults", {})
    for src_key, dst_key in (
        ("preset", "defaultPreset"),
        ("provider", "defaultProvider"),
        ("displayName", "defaultDisplayName"),
        ("baseURL", "defaultBaseURL"),
        ("model", "defaultModel"),
        ("apiKeyEnv", "defaultApiKeyEnv"),
        ("reasoning", "defaultReasoning"),
    ):
        if isinstance(defaults.get(src_key), str) and defaults[src_key].strip():
            app_cfg[dst_key] = defaults[src_key].strip()
    if isinstance(defaults.get("disableGpu"), bool):
        app_cfg["disableGpu"] = defaults["disableGpu"]

    # Merge plugin manifest
    plugins_cfg = _merge_plugins(lock_data, overlay.get("plugins", {}))

    # Build two strictly disjoint Cordis layers:
    #   1) Enforced `--patch` layer (`cordis.enforced.yml`): base-clean + disabledIds + optional enforcedCordisPath
    #   2) Editable deployment bundle (`cordis.bundle.yml`): bundle-base + standard + brand overrides + extra.cordis.yml
    enforced_parts = [base_cordis.rstrip()]
    bundle_parts = [bundle_base_cordis.rstrip()]
    inserted_ids = _collect_inserted_ids(bundle_base_cordis)
    if standard_cordis_text and standard_cordis_text.strip():
        bundle_parts.append(standard_cordis_text.strip())
        inserted_ids |= _collect_inserted_ids(standard_cordis_text)

    # Apply brand overrides (appName and optional brand.brandLogoPath / icon.svg) to @dsh-sora/dsh-brand
    overlay_icon_svg: Path | None = None
    logo_raw = brand.get("brandLogoPath")
    if isinstance(logo_raw, str) and logo_raw.strip():
        overlay_icon_svg = resolve_contained_overlay_path(overlay_dir, logo_raw, field_name="brand.brandLogoPath")
    elif (overlay_dir / "icon.svg").exists():
        overlay_icon_svg = resolve_contained_overlay_path(overlay_dir, "icon.svg", field_name="icon.svg")

    brand_override_lines: list[str] = []
    if isinstance(brand.get("appName"), str) and brand["appName"].strip():
        brand_override_lines.append(f"    brandName: {json.dumps(brand['appName'].strip(), ensure_ascii=False)}")
    feedback_raw = brand.get("feedback")
    if isinstance(feedback_raw, str):
        feedback = re.sub(r"[\x00-\x1f\x7f-\x9f]", "", feedback_raw).strip()
        if len(feedback) > 120:
            raise ValueError(f"brand.feedback exceeds maximum length of 120 characters (got {len(feedback)})")
        if feedback:
            brand_override_lines.append(f"    feedback: {json.dumps(feedback, ensure_ascii=False)}")
    elif feedback_raw is not None:
        raise ValueError("brand.feedback must be a string")
    default_locale = defaults.get("defaultLocale") or brand.get("defaultLocale")
    if isinstance(default_locale, str) and default_locale.strip():
        loc = default_locale.strip()
        if not re.fullmatch(r"[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*", loc):
            raise ValueError(f"Invalid BCP-47 defaultLocale in overlay: {loc!r}")
        brand_override_lines.append(f"    defaultLocale: {json.dumps(loc, ensure_ascii=False)}")
    if overlay_icon_svg is not None and overlay_icon_svg.is_file():
        svg_text = overlay_icon_svg.read_text(encoding="utf-8").strip()
        if svg_text.startswith("<svg"):
            brand_override_lines.append(f"    svgIcon: {json.dumps(svg_text, ensure_ascii=False)}")
    if brand_override_lines:
        bundle_parts.append(
            "# ── Overlay brand override (@dsh-sora/dsh-brand) ─────────────────────────────\n"
            "- id: dsh-sora-brand\n"
            "  config:\n"
            + "\n".join(brand_override_lines)
        )

    disabled_ids = plugins_cfg.get("disabledIds", [])
    if disabled_ids:
        existing_enforced_ids = extract_cordis_plugin_ids(base_cordis)
        extra_disabled = [pid for pid in disabled_ids if pid not in existing_enforced_ids]
        if extra_disabled:
            enforced_parts.append("\n# ── Overlay additional disabled rows ─────────────────────────────────────────")
            for pid in extra_disabled:
                if not re.fullmatch(r"[A-Za-z0-9_.-]+", pid):
                    raise ValueError(f"Invalid Cordis plugin id in disabledIds: {pid!r}")
                enforced_parts.append(f"- id: {pid}\n  disabled: true")

    # Optional enforced overlay YAML (strictly contained inside overlay_dir) -> `--patch`
    enforced_cordis_raw = overlay.get("enforcedCordisPath")
    if isinstance(enforced_cordis_raw, str) and enforced_cordis_raw.strip():
        enforced_extra_path = resolve_contained_overlay_path(
            overlay_dir, enforced_cordis_raw, field_name="enforcedCordisPath"
        )
        enforced_extra_text = enforced_extra_path.read_text(encoding="utf-8").strip()
        if SECRET_RE.search(enforced_extra_text):
            raise ValueError("Refusing enforcedCordisPath containing real API key pattern")
        if enforced_extra_text:
            enforced_parts.append("\n# ── Overlay enforcedCordisPath ───────────────────────────────────────────────")
            enforced_parts.append(enforced_extra_text)

    # Overlay `extra.cordis.yml` routes into editable `@dsh-sora/dsh-deployment-bundle`
    extra_cordis_path = overlay_dir / "extra.cordis.yml"
    if extra_cordis_path.is_file():
        extra_text = extra_cordis_path.read_text(encoding="utf-8")
        if SECRET_RE.search(extra_text):
            raise ValueError("Refusing extra.cordis.yml containing real API key pattern")
        deduped_extra = _deduplicate_insert_blocks(extra_text, inserted_ids).rstrip()
        if deduped_extra:
            bundle_parts.append("\n# ── Overlay extra.cordis.yml ─────────────────────────────────────────────────")
            bundle_parts.append(deduped_extra)

    enforced_cordis = "\n\n".join(enforced_parts) + "\n"
    bundle_cordis = "\n\n".join(bundle_parts) + "\n"

    # Hard build-time gate: no plugin ID may appear in both layers.
    assert_disjoint_cordis_layers(enforced_cordis, bundle_cordis)

    # Stage everything cleanly into out_dir (never touching repo_dir)
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    (out_dir / "app.json").write_text(json.dumps(app_cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    (out_dir / "plugins.lock.json").write_text(
        json.dumps(plugins_cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    (out_dir / "cordis.enforced.yml").write_text(enforced_cordis, encoding="utf-8")
    (out_dir / "cordis.bundle.yml").write_text(bundle_cordis, encoding="utf-8")

    manifest = {
        "schemaVersion": 1,
        "overlaySource": str(overlay_dir),
        "appName": app_cfg["appName"],
        "appId": app_cfg["appId"],
        "profile": plugins_cfg["profile"],
        "pluginCount": len(plugins_cfg["communityPlugins"]),
        "outputs": ["app.json", "plugins.lock.json", "cordis.enforced.yml", "cordis.bundle.yml"],
    }
    (out_dir / "overlay.manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    return manifest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Merge an external overlay into a DSH Sora build staging directory.")
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parent.parent, help="Path to dsh-sora repository")
    parser.add_argument("--overlay", type=Path, required=True, help="Path to external overlay directory")
    parser.add_argument("--out", type=Path, required=True, help="Output staging directory (outside tracked source tree)")
    args = parser.parse_args(argv)

    manifest = apply_overlay(args.repo, args.overlay, args.out)
    print(json.dumps(manifest, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
