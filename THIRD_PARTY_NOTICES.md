# Third-Party Notices

DSH MyGo builds upon and draws architectural inspiration from the following open-source projects.
All dependencies and referenced designs are used in strict accordance with their respective licenses.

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

## Built-in Plugins & Offline Skin Ecosystem

### double-coding-lab/dsh-session-import
- Repository: https://github.com/double-coding-lab/dsh-session-import
- License: MIT
- Usage: Architectural inspiration for separating data-driven session providers, core normalization/deduplication, and client settings UI in `@dsh-mygo/dsh-session-import`; implemented cleanly from scratch targeting DSH v4 JSONL/Zstd persistence and Node 24 native `node:sqlite` + `node:zlib`.

### orxz/deepseek-harness-themes
- Repository: https://github.com/orxz/deepseek-harness-themes
- License: MIT
- Usage: Inspiration for curated pure CSS-token color schemes in `@dsh-mygo/dsh-offline-skins`; authored cleanly with zero dependency on removed `@deepseek-ai/dsh-client-runtime`.

### zhu1090093659/dsh-skins
- Repository: https://github.com/zhu1090093659/dsh-skins
- License: BSD-3-Clause
- Usage: Five curated offline skin packages (`blue-fantasy`, `whale-song`, `blueprint`, `crt-phosphor`, `maid-atelier`) pinned by commit SHA and SHA-256 checksums in `plugins/offline-skins/skins.lock.json` and fetched/verified at package build time (not committed as binary assets in Git).

### @linxin666/dsh-client-ui-skin-center (v0.4.24)
- Usage: Local `$DSH_HOME/skins/<id>/skin.json` v2 manifest and scoped stylesheet compatibility contract in `@dsh-mygo/dsh-offline-skins` (strictly offline; all remote marketplace endpoints disabled).

## Go Dependencies

- `gopkg.in/yaml.v3` — MIT / Apache-2.0 (YAML v3 parsing and serialization for `.credentials.yaml` and profile patch files)
- `golang.org/x/sys` — BSD-3-Clause (Windows Job Object, RDP/DXGI probes, and POSIX `flock` system calls)
- `github.com/gorilla/websocket` — BSD-2-Clause (Full-duplex WebSocket upgrade and proxy tunneling)

## Node.js Runtime & Optional Community Plugins

- Node.js (`v24.24.0` target runtime) — MIT
- Optional `standard` build profile community plugins (installed at build time from the public npm registry under their respective licenses):
  - `dsh-basics-panel@0.4.3` (MIT)
  - `dsh-context@0.92.0` (Apache-2.0)
  - `@changfenhuang/dsh-genui@0.18.0` (MIT)
  - `dsh-better-sidebar@0.33.0` (MIT)
  - `@modusensus/dsh-mneme@0.18.1` (MIT) — Long-term memory engine configured in strict offline SQLite + FTS5 + Markdown mirror mode
  - `@weibaohui/dsh-continue@0.3.13` (MIT) — Local rule-based auto-resume engine
