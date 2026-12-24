# DSH Sora (`v0.2.8`)

A lightweight, pure-Go (`CGO_ENABLED=0`), zero-telemetry open-source desktop shell for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh-v0.2.2-rc.5`), powered by [egoist/mygo](https://github.com/egoist/mygo) system WebView (`WKWebView` on macOS, `WebView2` on Windows) and an embedded Node 24 runtime.

## Changes in v0.2.8

- **Visual Unification & Calmer Sidebar Hierarchy (`@dsh-sora/dsh-offline-skins` & Built-in Plugins)**: Unifies surface tokens, semantic colors, radii, typography, and interactive controls across all built-in plugins and themes, delivering a calmer, higher-focus sidebar and cohesive hover/active states.
- **Cross-Platform Titlebar & Rightbar Geometry Alignment**: Aligns Windows and macOS frameless titlebar and `76px` rightbar divider geometry with clean platform-aware styling (without injecting `html[data-platform]`), eliminating header misalignment across platforms.
- **Hero Bottom-Bar Toggle Animation Sync**: Synchronizes the Hero view bottom-bar toggle inline with the rightbar collapse/expand animation for jitter-free layout transitions.
- **Release `v0.2.8` Metadata & Packaging Hygiene**: Upgrades all 7 built-in `@dsh-sora/*` plugins, `@dsh-sora/dsh-deployment-bundle` default version, bilingual About page copy, and macOS `Info.plist` (`0.2.8` / `CFBundleVersion = 20800`) while keeping upstream `dsh-v0.2.2-rc.5`, `Node 24.24.0`, and `dsh-auto-approve 0.8.0` locks untouched.

## Changes in v0.2.7

- **Turbo Mode Safe Parallel Engine (`@dsh-sora/dsh-turbo-mode` & `internal/turbo`)**: Introduces a built-in pure-Go stdio turbo helper (`--internal-turbo-helper`) and `@dsh-sora/dsh-turbo-mode` plugin providing bounded DAG batching, LRU caching, structured web digest, and strict permission-gated parallel workspace operations, configurable via **Settings › Turbo Mode** (disabled by default, concurrency 4, cache 16 MB).
- **Invisible Edge Drag-to-Resize Reading Width Rails (`@dsh-sora/dsh-offline-skins`)**: Adds Kettu-style invisible edge drag resize rails flanking the conversation reading column that stay hidden at rest (`opacity: 0`), reveal a `1px` guide line and capsule handle on hover, symmetrically resize both the message column and bottom composer with a live pixel readout badge, double-click to reset to `760px`, and sync bidirectionally with the 3-tier presets in **Settings › Appearance**.
- **Release `v0.2.7` Metadata & Packaging Hygiene**: Upgrades all 7 built-in `@dsh-sora/*` plugins, `@dsh-sora/dsh-deployment-bundle` default version, bilingual About page copy, and macOS `Info.plist` (`0.2.7` / `CFBundleVersion = 20700`) while keeping upstream `dsh-v0.2.2-rc.5`, `Node 24.24.0`, and `dsh-auto-approve 0.8.0` locks untouched.

## Changes in v0.2.6

- **Workspace Project Mode (Mode A) Enhancements (`@dsh-sora/dsh-task-sidebar`)**: Adds default recent-session sorting with multi-criteria sorting (`recent` / `name` / `created`), workspace pinning, one-click expand/collapse all, fail-closed additional workspace folders management with strict `additionalWritableRoots` runtime validation, and clean borderless context-menu triggers across Windows and macOS.
- **Wide Markdown Table Reading & 3-Tier Reading Width (`@dsh-sora/dsh-offline-skins`)**: Enables natural cell wrapping and readable minimum column widths for Markdown tables, automatically breaks wide tables out past the `760px` reading axis (up to `min(1160px, 100%)` centered, smoothly shrinking with zero sidebar overlap), adds a borderless `⤢` Expand Table modal (sticky headers, sanitized read-only clone, one-click TSV copy, `Esc` focus restoration, `data-motion="off"` safe), and adds a persisted 3-tier **Conversation Reading Width** switcher (`Standard (760px)` / `Wide (1040px)` / `Full`) in **Settings › Appearance**.
- **Release `v0.2.6` Metadata & Packaging Hygiene**: Upgrades all 6 built-in `@dsh-sora/*` plugins, `@dsh-sora/dsh-deployment-bundle` default version, bilingual About page copy, and macOS `Info.plist` (`0.2.6` / `CFBundleVersion = 20600`) while keeping upstream `dsh-v0.2.2-rc.5` and `Node 24.24.0` locks untouched.

## Changes in v0.2.5-rc

- **Runtime Permission Engine — Explicit Session Grants (`@dsh-sora/dsh-session-grants`)**: Adds pure in-memory (`WeakMap<Session, SessionGrantState>`) "Allow for this session" (`本次会话允许`) approval scoped strictly by host-computed canonical keys (direct parent directory for `write`/`edit` with pinned-dir `(dev, ino)` & Go `os.OpenRoot` / POSIX `O_NOFOLLOW` TOCTOU defense; conservative finite-lexer allowlist for read-only Bash/PowerShell commands), while preserving zero-intervention native `danger-full-access`, full `Sandboxed Auto` classifier & danger/write-scope checks, strict 4-value `ApprovalOutcome` & clean V4 audit logs, and disabling implicit `sessionMemory` across configs and runtime.
- **3-State Approval Card & Composer Footer Grant Manager**: Extends `@deepseek-ai/dsh-client-ui-approval` with dedicated `allowSession` bilingual copy (keeping Enter/default focus on `Allow once` and Escape on `Reject`, hiding the 3rd button when ineligible) and mounts a real-time multi-tab synced `会话授权 n` popover in `conversation.input.left` backed by 3 fail-closed Owner-authenticated, Peer-CSRF & CAS-protected exact HTTP endpoints.
- **Enforced Assembly & Release Hygiene**: Enforces `@dsh-sora/dsh-session-grants` in `cordis.base-clean.yml` and `PROTECTED_PLUGINS`, upgrades all 6 built-in `@dsh-sora/*` plugins and bundle defaults to `0.2.5-rc`, and splits macOS `Info.plist` release display (`0.2.5-rc`) from Apple-compliant numeric `CFBundleShortVersionString` (`0.2.5`) and `CFBundleVersion`.

## Changes in v0.2.4

- **Session Import Architecture Overhaul**: Single-pass shared directory traversal, two-phase lazy JSONL summary scanning (`<= 128 KiB` single read / `> 128 KiB` bounded head-tail windows), `(path, mtimeNs, size, dev, ino)` LRU summary cache, O(S+M+P) batched SQLite scanning for OpenCode & Pi Desktop, reusable Node `worker_threads` background isolation, live scan progress & `AbortController` cancellation, frontend result caching, and independent 1.5s per-drive Windows L4 timeouts.
- **Wave 1 Hot-Path & Reliability Hardening**: `Buffer[]` chunked rootfs framing and narrowed rightbar DOM observation in Prompt Stash; zero-body `HEAD` / `304 ETag` responses in Offline Skins; isolated running-row elapsed timer in Task Sidebar; immediate `pendingAttach` checkpointing inside `onPersisted`, Windows legacy mutex guards, and profile migration backup rotation.

## Changes in v0.2.3

- Profile migration saves a timestamped backup before editing configuration. Moving the data directory requires confirmed shutdown and preserves project lockfiles.
- Session Import checks on-disk targets, retries failed workspace attachment and appends using the actual session tail. Large lists show 20 rows per project or 50 flat. Selection covers hidden rows.
- Prompt Stash protects concurrent edits and stops writes on index corruption. Sidebar sync ignores stale responses. Background changes commit settings before deleting the previous image.
- The optional Windows installer requires an empty destination and uninstalls from its file manifest.

## Highlights

### BYOK Gateway Adaptation & Session Affinity

- **8 Open-Source Gateway Presets (`runtime/presets/gateways.json`)**: Embedded directly into the Go shell via `go:embed` for any OpenAI-Compatible endpoint:
  1. `vllm-qwen4` — vLLM / SGLang + Qwen4 (`chat-template`, omits `medium`, `supportsDeveloperRole: false`, `max_tokens`)
  2. `local-qwen3` — vLLM / llama.cpp / oMLX + Qwen3 / 3.5 / 3.8
  3. `dashscope-qwen` — DashScope Qwen (`thinkingFormat: qwen`)
  4. `deepseek-kimi` — DeepSeek / Kimi compatible gateways (`requiresReasoningContentOnAssistantMessages: true`)
  5. `glm-zai` — GLM / Z.ai (`thinkingFormat: zai`, `supportsStore: false`)
  6. `ollama-thinking` — Ollama local thinking models (top-level `think: true/false` via `requestBodyPatch`)
  7. `oneapi-litellm` — One-API / New-API / LiteLLM relays (strips `stream_options`, `prompt_cache_key`, off-mode `reasoning_effort`)
  8. `openai-standard` — OpenAI / OpenRouter standard interface
- **Minimal Upstream `llm-pi-ai` Patch (`runtime/patches/0001-llm-pi-ai-request-body-patch.patch`)**: Cleanly extends `dsh-v0.2.2-rc.5` (`9c2670d3`) with declarative `compat.requestBodyPatch` rules (`whenThinking`, `set` with `$var` substitution, dot-path `delete`, strict prototype-pollution blocking) and automatic session-affinity HTTP headers (`x-session-id` and `x-deepseek-harness-session-id`) for custom gateways and sticky-cache relays.

### Two-Layer Cordis Configuration Architecture

- **Enforced Security & Offline Lock Layer (`--patch`, `runtime/cordis.base-clean.yml`)**: Top-level immutable patch pinning `webserver.config.host` to `'127.0.0.1'` and disabling telemetry, analytics, cloud accounts, cloud feedback, cloud search, public registry probes, and onboarding dialogs in place.
- **Native Editable Deployment Bundle (`@dsh-sora/dsh-deployment-bundle`)**: Built from `runtime/cordis.bundle-base.yml` (plus `runtime/cordis.standard.yml` for `--preset standard`) and mounted before `$DSH_HOME/profiles/web/cordis.patch.yml`, so users can freely edit, add, remove, and save models/plugins in **Settings › Models** and other UIs without patch-lock errors, with anti-truncation defaults for `@deepseek-ai/dsh-compaction-basic`.
- **Out-of-Repo Overlay Injection & Seamless Upgrade Migration**: `scripts/apply_overlay.py` merges custom branding, defaults, and extra plugin manifests cleanly into the bundle layer in an isolated staging directory without touching tracked source files, while `internal/harness/profile_migration.go` automatically migrates legacy user profiles on startup.

### Dual-Mode Task Sidebar & Navigation Customization (`@dsh-sora/dsh-task-sidebar`)

- **Dual-Mode Session Views**: Defaults to the T3 task status stream (`Pinned / Active / Working / Snoozed / Settled`) with one-click switching back to the Workspace project tree.
- **Whisper Chevron Line Collapse**: A minimalist divider chevron beneath top navigation collapses and restores top sidebar items under **New Session** in one click with persistent state.
- **Sidebar Navigation Settings**: **Settings › Sidebar Navigation** lets users pin/unpin any panel entry (including Plugins), reorder items, and restore defaults with live hot sync, complemented by direct pin controls in the **More** menu.

### Full-Stack Offline Migration: Sessions, Skills & MCP (`@dsh-sora/dsh-session-import`)

- **Sessions (7 Sources + 4-Layer Discovery)**: Read-only importers for `pi`, `omp`, `pi-desktop`, `opencode`, `claude-code`, `codex`, and `dsh`, with multi-root and Windows fixed-drive auto-discovery (`internal/proxy/drives_*.go`) plus remembered custom scan directories.
- **Skills Import**: One-click offline Skill import with automatic `~/.agents/skills` (and multi-tool) discovery, compatible frontmatter normalization, symlink-safe path checks, and atomic writes.
- **MCP Import**: One-click MCP server import with full secret redaction automatically stored in `.credentials.yaml`, security-first defaults (`stdio` servers imported disabled until reviewed), live connectivity `probe`, and zero-restart hot reload.

### Streamlined Appearance & Offline Custom Background Image (`@dsh-sora/dsh-offline-skins`)

- **10 Pure-CSS Themes & OKLab Editor**: 10 WCAG-verified light/dark pure-CSS themes plus a live 4-color OKLab palette editor.
- **Offline Custom Background Images**: Supports local `PNG`, `JPEG`, `WebP`, and `GIF` images verified strictly by magic bytes (atomic `0600` symlink-safe storage, ETag caching), with VDI / no-GPU friendly default (`blur: 0`), opacity/blur/surface scrim sliders, and automatic light/dark readability guardrails.

### Hardened Artifacts, 10 Offline Skills & Curated Community Plugins

- **Artifact Enhancements (`dsh-artifact`)**: Race-free `writing-artifacts` skill and prompt registration, explicit Artifact vs `dsh-ui` division guidance, 100% offline font stacks, upgraded in-message preview cards, and automatic artifact list refresh.
- **10 Pinned Offline Skills (`runtime/skills.lock.json`)**: Mounted automatically by the Go harness with zero network dependencies — `ui-ux-pro-max` (with pure-Node search), `taste-skill`, `impeccable`, `apple-hig`, `systematic-debugging`, `verification-before-completion`, `writing-plans`, `requesting-code-review`, `skill-creator`, and `security-code-review`.
- **12 Curated Offline Community Plugins (`--preset standard`, `runtime/cordis.standard.yml`)**: Pure-local SQLite + FTS5 long-term memory (`@modusensus/dsh-mneme`), local auto-resume (`@weibaohui/dsh-continue`), synchronized conversation/file rewind (`dsh-rewind-plugin`), `Sandboxed Auto` classifier approval (`dsh-auto-approve`), Tab ghost-text input predictions (`dsh-composer-predictions`), selection annotation hardened with fail-closed auth (`dsh-annotation`), plus `dsh-artifact`, `dsh-auto-paste`, `dsh-basics-panel`, `dsh-context`, `@changfenhuang/dsh-genui`, and `dsh-better-sidebar`.

### Native Desktop Shell & Unified Window Titles (`cmd/dsh-sora`, `internal/*`, `@dsh-sora/dsh-brand`)

- **Unified Dynamic Titles & Clear Version Copy**: Synchronizes web document titles and native macOS/Windows window titles as `{Session Title} — DSH Sora` (sanitizing loopback URLs and tokens on boot), and clarifies the **Current DSH Version** label in General Settings.
- **Single-Instance & Zero-Zombie Supervision**: Cross-platform single-instance lock with foreground wake (`flock` + Unix socket on macOS/Unix, Win32 `CreateMutexW` + loopback nonce on Windows) and clean child process teardown (Windows Job Object `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, Unix process-group `SIGTERM` -> `SIGKILL`).
- **Loopback Authenticating Reverse Proxy**: HTTP/SSE (`FlushInterval: -1`) + full-duplex WebSocket proxy exchanging `?token=` for in-memory `dsh-auth-*` cookies (token never exposed in WebView URLs), protected by Host/Origin DNS-rebinding guards and per-process CSRF tokens.
- **Offline First-Run Setup & VDI Resilience**: Zero-external-link setup UI (`/__dsh_sora/setup`) with live `/chat/completions` probing (`internal/probe`) and atomic `0600` `version: 1` `.credentials.yaml` persistence; Windows WebView2 non-roaming `WEBVIEW2_USER_DATA_FOLDER`, automatic RDP (`SM_REMOTESESSION`) and DXGI software-renderer GPU fallback, plus `mygo.WebViewAvailable()` browser fallback.

## Quick Verification

```bash
# 1. Go unit & race tests
go test -race -v ./...

# 2. Cross-platform zero-CGO builds
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -ldflags="-s -w" -o .build/dsh-sora-darwin ./cmd/dsh-sora
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -ldflags="-H=windowsgui -s -w" -o .build/dsh-sora-win.exe ./cmd/dsh-sora

# 3. Strict TypeScript gate for built-in @dsh-sora/* plugins (tsc --noEmit)
python3 scripts/typecheck_plugins.py

# 4. Node 24 runtime patch, bundled skill, and built-in plugin unit tests
node --test \
  runtime/patches/request_body_patch.test.mjs \
  runtime/skills/ui-ux-pro-max-node/search.test.mjs \
  plugins/*/test/*.test.mjs

# 5. Python build/overlay/audit script unit tests
python3 -m unittest discover -s scripts -p "test_*.py" -v

# 6. Open-source hygiene & security audit
python3 scripts/audit_repo.py
```

## License

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
