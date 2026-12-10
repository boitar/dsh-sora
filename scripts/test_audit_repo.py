#!/usr/bin/env python3
"""Unit tests for scripts/audit_repo.py."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from audit_repo import audit_repository

REPO_ROOT = Path(__file__).resolve().parent.parent


class AuditRepoTests(unittest.TestCase):
    def test_real_repository_passes_audit(self) -> None:
        errors = audit_repository(REPO_ROOT)
        self.assertEqual(errors, [], f"Expected clean repo, got: {errors}")

    def test_detects_secret_forbidden_file_and_deny_word(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "LICENSE").write_text("MIT License\n", encoding="utf-8")
            (root / "THIRD_PARTY_NOTICES.md").write_text(
                "# Third-Party Notices\n\nIncludes MIT open-source dependencies.\n",
                encoding="utf-8",
            )
            (root / "runtime").mkdir()
            (root / "runtime" / "cordis.base-clean.yml").write_text(
                "- id: webserver\n  config:\n    host: '127.0.0.1'\n",
                encoding="utf-8",
            )
            # Clean baseline check
            self.assertEqual(audit_repository(root, deny_words=["forbidden-org"]), [])

            # Inject secret, forbidden file, and deny term
            fake_secret = "sk-" + "test1234567890abcd"
            (root / "leak.txt").write_text(f"token={fake_secret}\norg=forbidden-org\n", encoding="utf-8")
            (root / ".credentials.yaml").write_text("version: 1\nrefs: {}\n", encoding="utf-8")

            errors = audit_repository(root, deny_words=["forbidden-org"])
            joined = "\n".join(errors)
            self.assertIn("[SECRET:openai-style-sk]", joined)
            self.assertIn("[DENY:deny:forbidden-org]", joined)
            self.assertIn("[FORBIDDEN_FILE]", joined)

    def test_detects_duplicate_cordis_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "LICENSE").write_text("MIT License\n", encoding="utf-8")
            (root / "THIRD_PARTY_NOTICES.md").write_text(
                "# Third-Party Notices\n\nIncludes MIT open-source dependencies.\n",
                encoding="utf-8",
            )
            (root / "runtime").mkdir()
            (root / "runtime" / "cordis.base-clean.yml").write_text(
                "- id: webserver\n  config:\n    host: '127.0.0.1'\n"
                "- id: product-analytics\n  disabled: true\n  disabled: true\n",
                encoding="utf-8",
            )
            errors = audit_repository(root)
            self.assertTrue(any("[DUPLICATE_KEY]" in e for e in errors), errors)


if __name__ == "__main__":
    unittest.main()
