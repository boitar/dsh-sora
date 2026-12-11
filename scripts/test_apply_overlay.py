#!/usr/bin/env python3
"""Unit tests for scripts/apply_overlay.py."""

from __future__ import annotations

import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from apply_overlay import apply_overlay

REPO_ROOT = Path(__file__).resolve().parent.parent


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


class ApplyOverlayTests(unittest.TestCase):
    def test_merges_example_overlay_without_modifying_repo(self) -> None:
        tracked_files = [
            REPO_ROOT / "internal" / "config" / "defaults" / "app.json",
            REPO_ROOT / "runtime" / "upstream.lock.json",
            REPO_ROOT / "runtime" / "cordis.base-clean.yml",
        ]
        before_hashes = {p: _sha256(p) for p in tracked_files}

        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "staged"
            manifest = apply_overlay(REPO_ROOT, REPO_ROOT / "overlay.example", out_dir)

            self.assertEqual(manifest["appName"], "Acme AI Studio")
            self.assertEqual(manifest["appId"], "com.example.acme-ai-studio")
            self.assertEqual(manifest["profile"], "standard")

            merged_app = json.loads((out_dir / "app.json").read_text(encoding="utf-8"))
            self.assertEqual(merged_app["appName"], "Acme AI Studio")
            self.assertEqual(merged_app["defaultPreset"], "vllm-qwen4")
            self.assertEqual(merged_app["defaultProvider"], "acme-gateway")
            self.assertEqual(merged_app["defaultApiKeyEnv"], "ACME_LLM_API_KEY")

            merged_plugins = json.loads((out_dir / "plugins.lock.json").read_text(encoding="utf-8"))
            plugin_versions = {p["name"]: p["version"] for p in merged_plugins["communityPlugins"]}
            self.assertIn("dsh-better-sidebar", plugin_versions)
            self.assertIn("dsh-basics-panel", plugin_versions)
            self.assertEqual(plugin_versions.get("dsh-context"), "0.93.0")

            enforced_cordis = (out_dir / "cordis.enforced.yml").read_text(encoding="utf-8")
            bundle_cordis = (out_dir / "cordis.bundle.yml").read_text(encoding="utf-8")
            self.assertIn("host: '127.0.0.1'", enforced_cordis)
            self.assertEqual(enforced_cordis.count("- id: ui-plugin-manager"), 1)
            self.assertNotIn("- id: compaction-basic", enforced_cordis)
            self.assertIn("- id: compaction-basic", bundle_cordis)
            self.assertIn('brandName: "Acme AI Studio"', bundle_cordis)

        after_hashes = {p: _sha256(p) for p in tracked_files}
        self.assertEqual(before_hashes, after_hashes, "Tracked repo files must never be modified")

    def test_rejects_out_dir_inside_tracked_source(self) -> None:
        with self.assertRaises(ValueError):
            apply_overlay(REPO_ROOT, REPO_ROOT / "overlay.example", REPO_ROOT)
        with self.assertRaises(ValueError):
            apply_overlay(REPO_ROOT, REPO_ROOT / "overlay.example", REPO_ROOT / "internal" / "config")

    def test_rejects_secret_api_key_in_overlay(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            overlay_dir = Path(tmp) / "bad-overlay"
            overlay_dir.mkdir()
            bad_token = "sk-" + "live1234567890abcdef"
            (overlay_dir / "overlay.json").write_text(
                json.dumps(
                    {
                        "schemaVersion": 1,
                        "defaults": {"apiKeyEnv": bad_token},
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "real API key"):
                apply_overlay(REPO_ROOT, overlay_dir, Path(tmp) / "out")

    def test_rejects_incompatible_better_sidebar_alpha(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            overlay_dir = Path(tmp) / "bad-plugin"
            overlay_dir.mkdir()
            (overlay_dir / "overlay.json").write_text(
                json.dumps(
                    {
                        "schemaVersion": 1,
                        "plugins": {
                            "profile": "minimal",
                            "extra": [{"name": "dsh-better-sidebar", "version": "0.34.0-alpha"}],
                        },
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "incompatible plugin"):
                apply_overlay(REPO_ROOT, overlay_dir, Path(tmp) / "out")

    def test_appends_extra_disabled_ids_and_extra_cordis(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            overlay_dir = Path(tmp) / "custom-overlay"
            overlay_dir.mkdir()
            (overlay_dir / "overlay.json").write_text(
                json.dumps(
                    {
                        "schemaVersion": 1,
                        "brand": {"appName": "Custom Desktop"},
                        "plugins": {
                            "profile": "minimal",
                            "disabledIds": ["custom-plugin-row"],
                        },
                    }
                ),
                encoding="utf-8",
            )
            (overlay_dir / "extra.cordis.yml").write_text("- id: extra-row\n  disabled: true\n", encoding="utf-8")
            out_dir = Path(tmp) / "staged"
            apply_overlay(REPO_ROOT, overlay_dir, out_dir)
            enforced = (out_dir / "cordis.enforced.yml").read_text(encoding="utf-8")
            bundle = (out_dir / "cordis.bundle.yml").read_text(encoding="utf-8")
            self.assertIn("- id: custom-plugin-row", enforced)
            self.assertNotIn("- id: extra-row", enforced)
            self.assertIn("- id: extra-row", bundle)

    def test_rejects_brand_logo_path_escapes_and_absolute_paths(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            outside = root / "secret.svg"
            outside.write_text("<svg xmlns='http://www.w3.org/2000/svg'/>", encoding="utf-8")
            overlay_dir = root / "ov"
            overlay_dir.mkdir()
            (overlay_dir / "link.svg").symlink_to(outside)

            for bad_path in ("../secret.svg", str(outside), "./link.svg"):
                (overlay_dir / "overlay.json").write_text(
                    json.dumps({"schemaVersion": 1, "brand": {"brandLogoPath": bad_path}}),
                    encoding="utf-8",
                )
                with self.assertRaises(ValueError, msg=f"expected rejection for {bad_path!r}"):
                    apply_overlay(REPO_ROOT, overlay_dir, root / "staged")

    def test_standard_cordis_precedes_overlay_extra_and_deduplicates_inserts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            overlay_dir = root / "ov"
            overlay_dir.mkdir()
            (overlay_dir / "overlay.json").write_text(
                json.dumps({"schemaVersion": 1, "brand": {"appName": "CustomApp"}}),
                encoding="utf-8",
            )
            (overlay_dir / "extra.cordis.yml").write_text(
                "- id: auto-approve\n"
                "  config:\n"
                "    provider: fast-route\n"
                "    model: small-model\n\n"
                "- insert:\n"
                "    - id: basics-panel\n"
                "      name: 'dsh-basics-panel'\n"
                "    - id: custom-extra\n"
                "      name: 'my-extra-plugin'\n",
                encoding="utf-8",
            )
            std_text = (REPO_ROOT / "runtime" / "cordis.standard.yml").read_text(encoding="utf-8")
            out_dir = root / "staged"
            apply_overlay(REPO_ROOT, overlay_dir, out_dir, standard_cordis_text=std_text)
            bundle = (out_dir / "cordis.bundle.yml").read_text(encoding="utf-8")
            enforced = (out_dir / "cordis.enforced.yml").read_text(encoding="utf-8")

            # Standard insert of auto-approve must appear BEFORE overlay mutation `- id: auto-approve`
            pos_insert = bundle.index("    - id: auto-approve")
            pos_override = bundle.index("\n- id: auto-approve\n")
            self.assertLess(pos_insert, pos_override)
            # Duplicate insert of basics-panel must appear only once
            self.assertEqual(bundle.count("    - id: basics-panel"), 1)
            # Non-duplicate extra insert must be kept
            self.assertIn("    - id: custom-extra", bundle)
            # Standard permission preset row must be present in bundle, not enforced --patch
            self.assertIn("sandboxed-auto:", bundle)
            self.assertNotIn("sandboxed-auto:", enforced)

    def test_enforced_cordis_path_and_disjoint_layer_conflict_gate(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            overlay_dir = root / "ov"
            overlay_dir.mkdir()
            (overlay_dir / "enforced.yml").write_text(
                "- id: org-enforced-lock\n  disabled: true\n",
                encoding="utf-8",
            )
            (overlay_dir / "overlay.json").write_text(
                json.dumps(
                    {
                        "schemaVersion": 1,
                        "brand": {"appName": "CustomApp"},
                        "enforcedCordisPath": "enforced.yml",
                    }
                ),
                encoding="utf-8",
            )
            out_dir = root / "staged"
            apply_overlay(REPO_ROOT, overlay_dir, out_dir)
            enforced = (out_dir / "cordis.enforced.yml").read_text(encoding="utf-8")
            self.assertIn("- id: org-enforced-lock", enforced)

            # Conflict: same plugin ID in both enforcedCordisPath and extra.cordis.yml MUST abort
            (overlay_dir / "extra.cordis.yml").write_text(
                "- id: org-enforced-lock\n  config:\n    foo: bar\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "Cordis layer conflict.*org-enforced-lock"):
                apply_overlay(REPO_ROOT, overlay_dir, root / "staged-conflict")

    def test_brand_feedback_passthrough_and_validation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            overlay_dir = root / "ov"
            overlay_dir.mkdir()

            # Default / omitted feedback emits no feedback key
            (overlay_dir / "overlay.json").write_text(
                json.dumps({"schemaVersion": 1, "brand": {"appName": "CustomApp"}}),
                encoding="utf-8",
            )
            out_empty = root / "staged-empty"
            apply_overlay(REPO_ROOT, overlay_dir, out_empty)
            bundle_empty = (out_empty / "cordis.bundle.yml").read_text(encoding="utf-8")
            self.assertNotIn("feedback:", bundle_empty)

            # Valid trimmed feedback passes through into dsh-sora-brand config
            (overlay_dir / "overlay.json").write_text(
                json.dumps(
                    {
                        "schemaVersion": 1,
                        "brand": {"appName": "CustomApp", "feedback": "  support@example.org  "},
                    }
                ),
                encoding="utf-8",
            )
            out_with_fb = root / "staged-fb"
            apply_overlay(REPO_ROOT, overlay_dir, out_with_fb)
            bundle_fb = (out_with_fb / "cordis.bundle.yml").read_text(encoding="utf-8")
            self.assertIn('feedback: "support@example.org"', bundle_fb)

            # Overlong feedback (> 120 chars) must fail closed
            (overlay_dir / "overlay.json").write_text(
                json.dumps(
                    {
                        "schemaVersion": 1,
                        "brand": {"appName": "CustomApp", "feedback": "x" * 121},
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "brand.feedback"):
                apply_overlay(REPO_ROOT, overlay_dir, root / "staged-long")

            # Non-string feedback must fail closed
            (overlay_dir / "overlay.json").write_text(
                json.dumps(
                    {
                        "schemaVersion": 1,
                        "brand": {"appName": "CustomApp", "feedback": 12345},
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "brand.feedback"):
                apply_overlay(REPO_ROOT, overlay_dir, root / "staged-badtype")


if __name__ == "__main__":
    unittest.main()
