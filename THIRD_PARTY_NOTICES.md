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

## Go Dependencies

- `gopkg.in/yaml.v3` — MIT / Apache-2.0 (YAML v3 parsing and serialization for `.credentials.yaml` and profile patch files)
- `golang.org/x/sys` — BSD-3-Clause (Windows Job Object, RDP/DXGI probes, and POSIX `flock` system calls)
- `github.com/gorilla/websocket` — BSD-2-Clause (Full-duplex WebSocket upgrade and proxy tunneling)

## Node.js Runtime & Optional Community Plugins

- Node.js (`v24.24.0` target runtime) — MIT
- Optional `standard` build profile community plugins (installed at build time from the public npm registry under their respective licenses):
  - `dsh-basics-panel@0.4.3`
  - `dsh-context@0.92.0`
  - `@changfenhuang/dsh-genui@0.18.0`
  - `dsh-better-sidebar@0.33.0`
