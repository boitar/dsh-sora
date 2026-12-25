# Third-Party Notices

DSH Sora builds upon and draws architectural inspiration from the following open-source projects.
All dependencies, bundled skills, and referenced designs are used in strict accordance with their respective licenses.

## Runtime & Desktop Shell

### deepseek-ai/deepseek-harness
- Repository: https://github.com/deepseek-ai/deepseek-harness
- License: MIT
- Usage: Official upstream harness runtime pinned at tag `dsh-v0.2.2-rc.5` (`9c2670d3bce5275e0d1610272958121af87787bb`), including the Cordis plugin composition model and `@deepseek-ai/dsh-llm-pi-ai` adapter patched cleanly via `runtime/patches/0001-llm-pi-ai-request-body-patch.patch`.

### egoist/mygo
- Repository: https://github.com/egoist/mygo
- License: MIT
- Usage: Pure-Go (`CGO_ENABLED=0`) cross-platform system WebView (WKWebView on macOS, WebView2 on Windows) and native window/dialog/theme shell.

### lonelymeko/DeepSeekHarnessDesktop
- Repository: https://github.com/lonelymeko/DeepSeekHarnessDesktop
- License: MIT
- Usage: Architectural reference for the loopback cookie-exchanging reverse proxy pattern that keeps launch tokens out of WebView URLs; re-implemented cleanly from scratch in Go.

## Built-in Plugins & Offline Visual System

### double-coding-lab/dsh-session-import
- Repository: https://github.com/double-coding-lab/dsh-session-import
- License: MIT
- Usage: Architectural inspiration for separating data-driven session providers, core normalization/deduplication, and client settings UI in `@dsh-sora/dsh-session-import`; implemented cleanly from scratch targeting DSH v4 JSONL/Zstd persistence and Node 24 native `node:sqlite` + `node:zlib`.

### orxz/deepseek-harness-themes
- Repository: https://github.com/orxz/deepseek-harness-themes
- License: MIT
- Usage: Inspiration for curated pure CSS-token color schemes in `@dsh-sora/dsh-offline-skins`; authored cleanly with zero dependency on removed `@deepseek-ai/dsh-client-runtime`.

### yetone/magpie
- Repository: https://github.com/yetone/magpie
- License: MIT (Copyright (c) 2026 yetone)
- Usage: Pure-Go (`CGO_ENABLED=0`) privacy masking core (`internal/lazyre`, `internal/steady`, `internal/redact`) and CPU SIMD INT8 ONNX inference runtime (`internal/pii/guard`, stripped of CGO CoreML/Level Zero backends), ported and extended with enterprise `PRIVATE_IP`, one-way HMAC `AllowHashes`, and per-session isolation.

### QuantumNous/astrlink-guard
- Repository: https://huggingface.co/QuantumNous/astrlink-guard
- License: Apache-2.0
- Usage: Optional local INT8 ONNX token-classification model (`model_int8.onnx`, `model_int8.onnx_data`, `tokenizer.json`) for free-text PII/secret detection. **Never bundled** in the source repository or installers; downloaded or offline-imported on demand by the user with pinned SHA-256 verification.

## Go Dependencies

- `gopkg.in/yaml.v3` — MIT / Apache-2.0 (YAML v3 parsing and serialization for `.credentials.yaml` and profile patch files)
- `golang.org/x/sys` — BSD-3-Clause (Windows Job Object, RDP/DXGI probes, and POSIX `flock` system calls)
- `golang.org/x/net` — BSD-3-Clause (`publicsuffix` ICANN domain validation for email masking)
- `github.com/clipperhouse/uax29/v2` — MIT (Unicode UAX #29 grapheme segmentation for the pure-Go SentencePiece/Unigram tokenizer)
- `github.com/gorilla/websocket` — BSD-2-Clause (Full-duplex WebSocket upgrade and proxy tunneling)

## Node.js Runtime & Optional Community Plugins

- Node.js (`v24.24.0` target runtime) — MIT
- Optional `standard` build profile community plugins (installed at build time from the public npm registry under their respective licenses):
  - `dsh-basics-panel@0.4.3` (MIT)
  - `dsh-context@0.93.0` (Apache-2.0)
  - `@changfenhuang/dsh-genui@0.18.0` (MIT)
  - `dsh-better-sidebar@0.33.0` (MIT)
  - `@modusensus/dsh-mneme@0.18.1` (MIT) — Long-term memory engine configured in strict offline SQLite + FTS5 + Markdown mirror mode
  - `@weibaohui/dsh-continue@0.3.13` (MIT) — Local rule-based auto-resume engine
  - `dsh-artifact@0.8.1` (MIT) — Split-pane HTML artifact viewer, visual slide deck editor with client-side `.pptx` export, and version history
  - `dsh-auto-approve@0.8.0` (MIT) — `Sandboxed Auto` permission preset with classifier escalation review
  - `dsh-rewind-plugin@0.26.0` (MIT) — Synchronized conversation and workspace file rewind
  - `dsh-auto-paste@0.4.2` (MIT) — Large pasted text auto-save to workspace files with compact reference chips
  - `dsh-annotation@0.1.11` (Apache-2.0; includes upstream `LICENSE`, `LICENSE-dsh-btw`, and `NOTICE`) — Selection annotation capsule and tool-free read-only side-question overlay, hardened at build time with a strict fail-closed HTTP 503 auth guard
  - `dsh-composer-predictions@1.3.3` (MIT) — Composer Tab ghost-text predictions, draft continuations, and `Alt+Down` candidate cycling

## Bundled Offline Skills (`runtime/skills.lock.json`)

The following 10 zero-network skills are bundled into `<runtime>/skills/` and automatically exposed via `DSH_BUNDLED_SKILL_DIR`:

1. **`ui-ux-pro-max`**
   - Upstream: https://github.com/nextlevelbuilder/ui-ux-pro-max-skill (commit `95b29e8302d486bb41278b3e0d3602637d7e059a`)
   - License: MIT
   - Copyright: nextlevelbuilder
   - Notes: Bundled with a zero-dependency Node 24 `scripts/search.mjs` runner so offline retrieval works on macOS and Windows without Python 3.

2. **`taste-skill`**
   - Upstream: https://github.com/Leonxlnx/taste-skill (commit `952435f63acece7d2fcb4b4d3c1786c1c43603e0`)
   - License: MIT
   - Copyright: Leonxlnx
   - Notes: Core `SKILL.md` and `LICENSE` retained.

3. **`impeccable`**
   - Upstream: https://github.com/pbakaus/impeccable (commit `06493d77ec5f6cef2d6feca5d7d5f96ed4566f38`)
   - License: Apache-2.0
   - Copyright: Paul Bakaus (pbakaus)
   - Notes: Retains `SKILL.md`, `agents/`, `reference/`, pure JS/JSON scripts, `LICENSE`, and `NOTICE.md`; excludes platform binaries (`scripts/bin/`).

4. **`apple-hig`**
   - Upstream: https://github.com/justinwetch/HIGAgentSkills (commit `2206ff935b4affa9ad249a5399a3e8e29f5f6edd`)
   - License: MIT (retains both `LICENSE` and `NOTICE`)
   - Copyright: Justin Wetch (justinwetch)
   - Notes: Retains `SKILL.md`, `distilled/`, `references/`, `routing-index.md`, `process.md`, `commands/`, `LICENSE`, and `NOTICE`; excludes raw source archives (`docs/`, `sources/`, `tests/`).

5. **`systematic-debugging`**
   - Upstream: https://github.com/obra/superpowers (commit `22f0b463e7a5e579904dd6211a520321035526f7`)
   - License: MIT
   - Copyright: Jesse Vincent (obra)

6. **`verification-before-completion`**
   - Upstream: https://github.com/obra/superpowers (commit `22f0b463e7a5e579904dd6211a520321035526f7`)
   - License: MIT
   - Copyright: Jesse Vincent (obra)

7. **`writing-plans`**
   - Upstream: https://github.com/obra/superpowers (commit `22f0b463e7a5e579904dd6211a520321035526f7`)
   - License: MIT
   - Copyright: Jesse Vincent (obra)

8. **`requesting-code-review`**
   - Upstream: https://github.com/obra/superpowers (commit `22f0b463e7a5e579904dd6211a520321035526f7`)
   - License: MIT
   - Copyright: Jesse Vincent (obra)

9. **`skill-creator`**
   - Upstream: https://github.com/anthropics/skills (`skills/skill-creator`, commit `c82f95bc9d46711013adb11f692bcd915f559ce0`)
   - License: Apache-2.0 (retains `LICENSE.txt`)
   - Copyright: Anthropic

10. **`security-code-review`**
    - Source: First-party DSH Sora skill (`runtime/skills/security-code-review/SKILL.md`)
    - License: MIT
    - Copyright: DSH Sora Contributors
