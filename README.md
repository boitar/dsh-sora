# DSH MyGo

A lightweight, pure-Go (`CGO_ENABLED=0`), zero-telemetry open-source desktop shell for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh-v0.2.2-rc.5`), powered by [egoist/mygo](https://github.com/egoist/mygo) system WebView (`WKWebView` on macOS, `WebView2` on Windows).

## Highlights

- **Zero-Telemetry Loopback Baseline (`runtime/cordis.base-clean.yml`)**: Pins `webserver.config.host` to `'127.0.0.1'`, disables telemetry/analytics/account/cloud-search/marketplace outbound pings in-place, and ships `@deepseek-ai/dsh-compaction-basic` anti-truncation guidance.
- **8 Open-Source Gateway Presets (`runtime/presets/gateways.json`)**: Shared directly with the Go shell via `go:embed`:
  1. `vllm-qwen4` — vLLM / SGLang + Qwen4 (`chat-template`, omits `medium`, `supportsDeveloperRole: false`, `max_tokens`)
  2. `local-qwen3` — vLLM / llama.cpp / oMLX + Qwen3 / 3.5 / 3.8
  3. `dashscope-qwen` — DashScope Qwen (`thinkingFormat: qwen`)
  4. `deepseek-kimi` — DeepSeek / Kimi compatible gateways (`requiresReasoningContentOnAssistantMessages: true`)
  5. `glm-zai` — GLM / Z.ai (`thinkingFormat: zai`, `supportsStore: false`)
  6. `ollama-thinking` — Ollama local thinking models (top-level `think: true/false` via `requestBodyPatch`)
  7. `oneapi-litellm` — One-API / New-API / LiteLLM relays (strips `stream_options`, `prompt_cache_key`, off-mode `reasoning_effort`)
  8. `openai-standard` — OpenAI / OpenRouter standard interface
- **Minimal Upstream `onPayload` Patch (`runtime/patches/0001-llm-pi-ai-request-body-patch.patch`)**: Adds declarative `compat.requestBodyPatch` rules (`whenThinking`, `set` with `$var` substitution, dot-path `delete`, strict prototype-pollution blocking) cleanly on top of `dsh-v0.2.2-rc.5` (`9c2670d3`).
- **Out-of-Repo Overlay Injection (`scripts/apply_overlay.py`)**: Merge custom branding, defaults, and plugin manifests into an isolated staging directory without modifying tracked source files.
- **Native Desktop Shell (`cmd/dsh-mygo` + `internal/*`)**:
  - Cross-platform single-instance lock with foreground wake (`flock` + Unix socket on macOS/Unix, Win32 `CreateMutexW` + loopback nonce on Windows)
  - Zero-zombie child process supervision (Windows Job Object `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, Unix process-group `SIGTERM` -> `SIGKILL`)
  - Loopback-only authenticating HTTP/SSE (`FlushInterval: -1`) + full-duplex WebSocket reverse proxy exchanging `?token=` for `dsh-auth-*` cookies in process memory (token never exposed in WebView URLs), protected by Host/Origin DNS-rebinding guards and per-process CSRF tokens
  - Zero-external-link first-run setup UI (`/__dsh_mygo/setup`) with live `/chat/completions` gateway compatibility probing (`internal/probe`) and atomic `0600` `version: 1` `.credentials.yaml` persistence
  - Windows WebView2 non-roaming `WEBVIEW2_USER_DATA_FOLDER`, automatic RDP (`SM_REMOTESESSION`) and DXGI software-renderer GPU fallback, plus `mygo.WebViewAvailable()` browser fallback

## Quick Verification

```bash
# 1. Go unit & race tests
go test -race -v ./...

# 2. Cross-platform zero-CGO builds
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -ldflags="-s -w" -o .build/dsh-mygo-darwin ./cmd/dsh-mygo
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -ldflags="-H=windowsgui -s -w" -o .build/dsh-mygo-win.exe ./cmd/dsh-mygo

# 3. Upstream requestBodyPatch unit tests
node --test runtime/patches/request_body_patch.test.mjs

# 4. Overlay injector tests & repository hygiene audit
python3 -m unittest discover -s scripts -p "test_*.py" -v
python3 scripts/audit_repo.py
```

## License

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
