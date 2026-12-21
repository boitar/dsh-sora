package proxy

import (
	"fmt"
	"html"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

const defaultSetupLogoSVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128"><defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#0B0D11"/><stop offset="100%" stop-color="#181B22"/></linearGradient><linearGradient id="rim" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.24"/><stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.06"/></linearGradient><linearGradient id="fish" x1="15%" y1="12%" x2="90%" y2="88%"><stop offset="0%" stop-color="#FFFFFF"/><stop offset="70%" stop-color="#ECEFF4"/><stop offset="100%" stop-color="#CFD5DF"/></linearGradient></defs><rect x="4" y="4" width="120" height="120" rx="28" fill="url(#bg)"/><rect x="5" y="5" width="118" height="118" rx="27" fill="none" stroke="url(#rim)" stroke-width="1.5"/><path d="M22 57 C24 40, 44 29, 66 33 C76 35, 83 43, 89 51 C95 43, 102 37, 109 35 C106 45, 102 51, 97 56 C102 61, 106 67, 109 77 C101 75, 95 69, 89 61 C82 73, 67 81, 49 80 C33 79, 22 70, 22 57 Z" fill="url(#fish)"/><path d="M50 57 C56 65, 68 68, 77 63" fill="none" stroke="#0F1116" stroke-width="4.5" stroke-linecap="round"/><circle cx="38" cy="52" r="3.8" fill="#0E1015"/><circle cx="36.8" cy="50.8" r="1.1" fill="#FFFFFF"/><g transform="skewX(-9)"><rect x="53.2" y="91" width="4.6" height="8" rx="2.3" fill="#77B3D4"/><circle cx="55.5" cy="103.5" r="2.2" fill="#77B3D4"/><rect x="65.2" y="89" width="4.6" height="10" rx="2.3" fill="#EC7D95"/><circle cx="67.5" cy="103.5" r="2.2" fill="#EC7D95"/><rect x="77.2" y="87" width="4.6" height="12" rx="2.3" fill="#63C77C"/><circle cx="79.5" cy="103.5" r="2.2" fill="#63C77C"/><rect x="89.2" y="89" width="4.6" height="10" rx="2.3" fill="#EBC668"/><circle cx="91.5" cy="103.5" r="2.2" fill="#EBC668"/><rect x="101.2" y="91" width="4.6" height="8" rx="2.3" fill="#7E78B8"/><circle cx="103.5" cy="103.5" r="2.2" fill="#7E78B8"/></g></svg>`

const maxRuntimeLogoBytes = 256 * 1024

// loadRuntimeLogoSVG loads an optional build-time custom SVG icon bundled at
// `<runtimeDir>/app-logo.svg` (strictly regular file). When runtimeDir is empty,
// probes standard bundled runtime locations relative to the executable.
func loadRuntimeLogoSVG(runtimeDir string) string {
	candidates := []string{}
	if trimmed := strings.TrimSpace(runtimeDir); trimmed != "" {
		candidates = append(candidates, filepath.Join(trimmed, "app-logo.svg"))
	}
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		candidates = append(candidates,
			filepath.Join(exeDir, "runtime", "app-logo.svg"),
			filepath.Join(exeDir, "..", "Resources", "runtime", "app-logo.svg"),
		)
	}
	for _, p := range candidates {
		info, err := os.Lstat(p)
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 || info.Size() > maxRuntimeLogoBytes {
			continue
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		text := strings.TrimSpace(string(raw))
		lower := strings.ToLower(text)
		if !strings.Contains(lower, "<svg") || strings.Contains(lower, "<script") {
			continue
		}
		return text
	}
	return ""
}

// renderSetupHTML produces a completely self-contained, zero-external-resource
// HTML/CSS/JS onboarding page with adaptive light/dark theme and CSRF token.
func renderSetupHTML(appName, csrfToken, customLogoSVG string) string {
	escapedName := html.EscapeString(appName)
	escapedCSRF := html.EscapeString(csrfToken)
	logo := defaultSetupLogoSVG
	if strings.TrimSpace(customLogoSVG) != "" {
		logo = customLogoSVG
	}
	faviconURI := "data:image/svg+xml;charset=utf-8," + url.PathEscape(logo)
	return fmt.Sprintf(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="dsh-sora-csrf" content="%s" />
  <meta name="theme-color" content="#f8fafc" media="(prefers-color-scheme: light)" />
  <meta name="theme-color" content="#0f172a" media="(prefers-color-scheme: dark)" />
  <link rel="icon" type="image/svg+xml" href="%s" />
  <title>%s — 首次网关配置</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f8fafc;
      --card: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #64748b;
      --accent: #2563eb;
      --accent-hover: #1d4ed8;
      --ok: #16a34a;
      --warn: #d97706;
      --err: #dc2626;
      --input-bg: #f8fafc;
      --shadow: 0 12px 32px rgba(15, 23, 42, 0.08);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f172a;
        --card: #1e293b;
        --border: #334155;
        --text: #f1f5f9;
        --muted: #94a3b8;
        --accent: #3b82f6;
        --accent-hover: #60a5fa;
        --ok: #22c55e;
        --warn: #f59e0b;
        --err: #f87171;
        --input-bg: #0f172a;
        --shadow: 0 12px 36px rgba(0, 0, 0, 0.42);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: var(--bg);
      color: var(--text);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      line-height: 1.5;
    }
    .shell {
      width: 100%%;
      max-width: 720px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      box-shadow: var(--shadow);
      padding: 28px 32px;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 18px;
    }
    .brand-title {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .brand-icon {
      width: 34px;
      height: 34px;
      border-radius: 8px;
      display: block;
      flex-shrink: 0;
    }
    h1 {
      margin: 0;
      font-size: 22px;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .badge {
      font-size: 12px;
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 2px 10px;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .subtitle {
      margin: 0 0 20px;
      color: var(--muted);
      font-size: 14px;
    }
    .banner {
      display: none;
      margin-bottom: 16px;
      padding: 12px 14px;
      border-radius: 10px;
      font-size: 13px;
      border: 1px solid var(--warn);
      background: rgba(245, 158, 11, 0.12);
    }
    .grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 14px 16px;
    }
    .full { grid-column: 1 / -1; }
    label {
      display: block;
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 6px;
    }
    .hint {
      font-weight: 400;
      color: var(--muted);
      font-size: 12px;
      margin-left: 6px;
    }
    input, select {
      width: 100%%;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: var(--input-bg);
      color: var(--text);
      font-size: 14px;
      outline: none;
    }
    input:focus, select:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.18);
    }
    .preset-desc {
      margin-top: 6px;
      font-size: 12px;
      color: var(--muted);
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin-top: 22px;
      align-items: center;
    }
    button {
      border: none;
      border-radius: 10px;
      padding: 10px 16px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      transition: opacity 0.15s ease, background 0.15s ease;
    }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn-primary { background: var(--accent); color: #fff; }
    .btn-primary:hover:not(:disabled) { background: var(--accent-hover); }
    .btn-secondary {
      background: transparent;
      color: var(--text);
      border: 1px solid var(--border);
    }
    .btn-secondary:hover:not(:disabled) { border-color: var(--accent); }
    .btn-link {
      margin-left: auto;
      background: transparent;
      color: var(--muted);
      font-weight: 500;
      padding: 8px 10px;
    }
    .panel {
      margin-top: 18px;
      padding: 14px 16px;
      border-radius: 12px;
      border: 1px solid var(--border);
      background: var(--input-bg);
      display: none;
      font-size: 13px;
    }
    .checks {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 8px;
      margin: 10px 0;
    }
    .check-item {
      min-width: 0;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--card);
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    .check-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      min-width: 0;
    }
    .check-title {
      min-width: 0;
      overflow-wrap: anywhere;
    }
    .check-badge {
      white-space: nowrap;
      flex-shrink: 0;
    }
    .status-ok { color: var(--ok); font-weight: 600; }
    .status-no { color: var(--warn); font-weight: 600; }
    .status-err { color: var(--err); font-weight: 600; }
    .diag-list { margin: 8px 0 0; padding-left: 18px; color: var(--muted); overflow-wrap: anywhere; word-break: break-word; }
    .msg { margin-top: 12px; font-size: 13px; min-height: 20px; }
    .titlebar-drag {
      display: none;
    }
    html[data-sora-win-titlebar="true"] .titlebar-drag,
    html[data-sora-mac-titlebar="true"] .titlebar-drag {
      display: block;
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      height: var(--mygo-titlebar-height, 48px);
      z-index: 20;
      background: transparent;
      --app-region: drag;
      -webkit-app-region: drag;
    }
    html[data-sora-mac-titlebar="true"] .titlebar-drag {
      height: max(44px, var(--mygo-titlebar-height, 44px));
    }
    html[data-sora-win-titlebar="true"] body {
      padding-top: calc(var(--mygo-titlebar-height, 48px) + 24px);
    }
    html[data-sora-mac-titlebar="true"] body {
      padding-top: calc(max(44px, var(--mygo-titlebar-height, 44px)) + 24px);
    }
    html[data-sora-win-titlebar="true"] .shell,
    html[data-sora-mac-titlebar="true"] .shell {
      --app-region: no-drag;
      -webkit-app-region: no-drag;
    }
    html[data-sora-win-titlebar="true"][data-fullscreen] .titlebar-drag,
    html[data-sora-mac-titlebar="true"][data-fullscreen] .titlebar-drag {
      display: none;
    }
    html[data-sora-win-titlebar="true"][data-fullscreen] body,
    html[data-sora-mac-titlebar="true"][data-fullscreen] body {
      padding-top: 24px;
    }
    @media (max-width: 640px) {
      .grid { grid-template-columns: 1fr; }
      .shell { padding: 20px; }
    }
  </style>
</head>
<body>
  <div class="titlebar-drag" data-window-drag="true" aria-hidden="true"></div>
  <main class="shell">
    <header>
      <div class="brand-title">
        <img class="brand-icon" src="%s" alt="%s" width="34" height="34" />
        <h1>%s</h1>
      </div>
      <span class="badge">本地环回安全引导</span>
    </header>
    <p class="subtitle">选择开源网关兼容预设并填写模型接口，密钥将以 0600 权限原子写入本地 <code>.credentials.yaml</code>（<code>version: 1</code>）。</p>

    <div id="legacyBanner" class="banner"></div>

    <form id="setupForm" autocomplete="off">
      <div class="grid">
        <div class="full">
          <label for="preset">网关兼容预设</label>
          <select id="preset" name="preset"></select>
          <div id="presetDesc" class="preset-desc"></div>
        </div>

        <div class="full">
          <label for="baseURL">Base URL <span class="hint">OpenAI Compatible 接口地址</span></label>
          <input id="baseURL" name="baseURL" type="url" required placeholder="http://127.0.0.1:8000/v1" />
        </div>

        <div>
          <label for="model">模型 ID</label>
          <input id="model" name="model" type="text" required placeholder="qwen4-35b" />
        </div>

        <div>
          <label for="providerId">Provider 标识 <span class="hint">路由键名</span></label>
          <input id="providerId" name="providerId" type="text" required placeholder="vllm-qwen4" />
        </div>

        <div>
          <label for="apiKey">API Key <span class="hint">仅保存于本机</span></label>
          <input id="apiKey" name="apiKey" type="password" required placeholder="输入网关访问密钥" />
        </div>

        <div>
          <label for="apiKeyEnv">凭据引用名 <span class="hint">POSIX 环境变量名</span></label>
          <input id="apiKeyEnv" name="apiKeyEnv" type="text" required pattern="[A-Za-z_][A-Za-z0-9_]*" placeholder="VLLM_API_KEY" />
        </div>
      </div>

      <div class="actions">
        <button type="button" id="probeBtn" class="btn-secondary">探测网关兼容性</button>
        <button type="submit" id="saveBtn" class="btn-primary">保存并进入工作台</button>
        <button type="button" id="skipBtn" class="btn-link" style="display:none;">直接进入主界面 →</button>
      </div>
    </form>

    <section id="probePanel" class="panel" aria-live="polite"></section>
    <div id="statusMsg" class="msg"></div>
  </main>

  <script>
    (function () {
      const csrf = document.querySelector('meta[name="dsh-sora-csrf"]').content;
      const presetEl = document.getElementById('preset');
      const presetDescEl = document.getElementById('presetDesc');
      const baseURLEl = document.getElementById('baseURL');
      const modelEl = document.getElementById('model');
      const providerIdEl = document.getElementById('providerId');
      const apiKeyEl = document.getElementById('apiKey');
      const apiKeyEnvEl = document.getElementById('apiKeyEnv');
      const probeBtn = document.getElementById('probeBtn');
      const saveBtn = document.getElementById('saveBtn');
      const skipBtn = document.getElementById('skipBtn');
      const probePanel = document.getElementById('probePanel');
      const statusMsg = document.getElementById('statusMsg');
      const legacyBanner = document.getElementById('legacyBanner');

      let presets = [];

      function setStatus(text, isError) {
        statusMsg.textContent = text || '';
        statusMsg.className = 'msg ' + (isError ? 'status-err' : 'status-ok');
      }

      function applyPreset(id, keepOverrides) {
        const p = presets.find(item => item.id === id) || presets[0];
        if (!p) return;
        presetEl.value = p.id;
        presetDescEl.textContent = p.description || '';
        if (!keepOverrides) {
          baseURLEl.value = p.defaultBaseURL || '';
          modelEl.value = p.defaultModel || '';
          providerIdEl.value = p.id;
          apiKeyEnvEl.value = p.defaultApiKeyEnv || 'DSH_SORA_API_KEY';
        }
      }

      async function init() {
        try {
          const resp = await fetch('/__dsh_sora/api/state');
          const data = await resp.json();
          presets = data.presets || [];
          presetEl.innerHTML = '';
          for (const p of presets) {
            const opt = document.createElement('option');
            opt.value = p.id;
            opt.textContent = p.name + ' (' + p.id + ')';
            presetEl.appendChild(opt);
          }
          const defPreset = (data.defaults && data.defaults.defaultPreset) || (presets[0] && presets[0].id);
          applyPreset(defPreset, false);
          if (data.defaults) {
            if (data.defaults.defaultBaseURL) baseURLEl.value = data.defaults.defaultBaseURL;
            if (data.defaults.defaultModel) modelEl.value = data.defaults.defaultModel;
            if (data.defaults.defaultProvider) providerIdEl.value = data.defaults.defaultProvider;
            if (data.defaults.defaultApiKeyEnv) apiKeyEnvEl.value = data.defaults.defaultApiKeyEnv;
          }
          if (data.hasCredentials) {
            skipBtn.style.display = 'inline-block';
          }
          if (data.legacyFlatDetected && data.legacyWarning) {
            legacyBanner.textContent = data.legacyWarning;
            legacyBanner.style.display = 'block';
          }
        } catch (err) {
          setStatus('初始化配置状态失败: ' + err.message, true);
        }
      }

      presetEl.addEventListener('change', () => applyPreset(presetEl.value, false));
      skipBtn.addEventListener('click', () => { window.location.assign('/'); });

      function localizeProbeText(text) {
        if (!text) return '';
        const raw = String(text);
        const lower = raw.toLowerCase();
        if (lower.includes('skipped because baseline')) {
          return '因基础连通或鉴权未通过，已跳过此项检测';
        }
        if (lower.includes('proxyconnect')) {
          return '无法通过当前代理连接网关，请检查系统代理或 Base URL 配置';
        }
        if (lower.includes('connection refused')) {
          return '目标端口拒绝连接，请确认网关服务已启动且地址端口正确';
        }
        if (lower.includes('no such host') || lower.includes('lookup ')) {
          return '域名无法解析，请检查内网 DNS 或改用网关 IP 地址';
        }
        if (lower.includes('context deadline exceeded') || lower.includes('client.timeout') || lower.includes('i/o timeout')) {
          return '连接网关超时，请检查网络连通性或防火墙策略';
        }
        if (lower.includes('x509:') || lower.includes('tls:')) {
          return 'TLS/HTTPS 证书校验失败，请检查内网根证书或协议地址';
        }
        if (lower.includes('eof')) {
          return '连接被网关提前断开，请检查协议（HTTP/HTTPS）与路径';
        }
        if (lower.includes('unable to reach gateway endpoint')) {
          return '无法连接到网关接口，请核对 Base URL、代理设置及目标服务状态。';
        }
        if (lower.includes('rejected the api key')) {
          return '网关可连通但拒绝了当前 API Key（HTTP 401/403），请核对密钥。';
        }
        if (lower.includes('all compatibility checks passed')) {
          return '全部兼容性探测项均已通过。';
        }
        if (lower.includes('accepts developer role')) return '支持 developer 角色消息';
        if (lower.includes('accepts max_completion_tokens')) return '支持 max_completion_tokens 参数';
        if (lower.includes('accepts chat_template_kwargs')) return '支持 chat_template_kwargs 思考开关';
        if (lower.includes('accepts reasoning_effort')) return '支持 medium 档思考强度';
        return raw;
      }

      function renderCheck(title, check) {
        if (!check) return '';
        const cls = check.skipped ? 'hint' : (check.supported ? 'status-ok' : 'status-no');
        const label = check.skipped ? '跳过' : (check.supported ? '支持' : '不支持');
        return '<div class="check-item"><div class="check-head"><strong class="check-title">' + title + '</strong><span class="check-badge ' + cls + '">' + label + '</span></div><div class="preset-desc"></div></div>';
      }

      probeBtn.addEventListener('click', async () => {
        setStatus('', false);
        probeBtn.disabled = true;
        probeBtn.textContent = '探测中…';
        try {
          const resp = await fetch('/__dsh_sora/api/probe', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-DSH-Sora-CSRF': csrf,
            },
            body: JSON.stringify({
              presetId: presetEl.value,
              baseURL: baseURLEl.value.trim(),
              model: modelEl.value.trim(),
              apiKey: apiKeyEl.value,
            }),
          });
          const data = await resp.json();
          if (!resp.ok) {
            throw new Error(data.error || ('HTTP ' + resp.status));
          }
          probePanel.style.display = 'block';
          probePanel.innerHTML = '';

          const header = document.createElement('div');
          const okBadge = document.createElement('strong');
          okBadge.className = data.authOk ? 'status-ok' : 'status-err';
          okBadge.textContent = data.authOk
            ? ('连通成功 (' + data.latencyMs + 'ms)')
            : (data.reachable ? '鉴权或模型校验失败' : '无法连接到网关');
          header.appendChild(okBadge);

          if (data.recommendedPreset && data.recommendedPreset !== presetEl.value) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn-secondary';
            btn.style.marginLeft = '12px';
            btn.style.padding = '4px 10px';
            btn.style.fontSize = '12px';
            btn.textContent = '切换为推荐预设: ' + data.recommendedPreset;
            btn.addEventListener('click', () => applyPreset(data.recommendedPreset, true));
            header.appendChild(btn);
          }
          probePanel.appendChild(header);

          const grid = document.createElement('div');
          grid.className = 'checks';
          const items = [
            ['基础连通', data.connectivity],
            ['developer role', data.developerRole],
            ['max_completion_tokens', data.maxCompletionTokens],
            ['chat_template_kwargs', data.chatTemplateKwargs],
            ['medium 档思考', data.mediumEffort],
          ];
          for (const [label, c] of items) {
            const card = document.createElement('div');
            card.className = 'check-item';
            const top = document.createElement('div');
            top.className = 'check-head';
            const titleEl = document.createElement('strong');
            titleEl.className = 'check-title';
            titleEl.textContent = label;
            const st = document.createElement('span');
            st.className = 'check-badge ' + (c && c.skipped ? 'hint' : (c && c.supported ? 'status-ok' : 'status-no'));
            st.textContent = c && c.skipped ? '跳过' : (c && c.supported ? '支持' : '不支持');
            top.appendChild(titleEl);
            top.appendChild(st);
            const detail = document.createElement('div');
            detail.className = 'preset-desc';
            detail.textContent = localizeProbeText((c && c.detail) || '');
            card.appendChild(top);
            card.appendChild(detail);
            grid.appendChild(card);
          }
          probePanel.appendChild(grid);

          if (Array.isArray(data.diagnostics) && data.diagnostics.length > 0) {
            const ul = document.createElement('ul');
            ul.className = 'diag-list';
            for (const d of data.diagnostics) {
              const li = document.createElement('li');
              li.textContent = localizeProbeText(d);
              ul.appendChild(li);
            }
            probePanel.appendChild(ul);
          }
        } catch (err) {
          setStatus('探测失败: ' + err.message, true);
        } finally {
          probeBtn.disabled = false;
          probeBtn.textContent = '探测网关兼容性';
        }
      });

      document.getElementById('setupForm').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        setStatus('', false);
        saveBtn.disabled = true;
        saveBtn.textContent = '保存中…';
        try {
          const resp = await fetch('/__dsh_sora/api/save', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-DSH-Sora-CSRF': csrf,
            },
            body: JSON.stringify({
              presetId: presetEl.value,
              providerId: providerIdEl.value.trim(),
              baseURL: baseURLEl.value.trim(),
              model: modelEl.value.trim(),
              apiKeyEnv: apiKeyEnvEl.value.trim(),
              apiKey: apiKeyEl.value,
            }),
          });
          const data = await resp.json();
          if (!resp.ok || !data.ok) {
            throw new Error(data.error || ('HTTP ' + resp.status));
          }
          setStatus('配置已保存，正在进入主界面…', false);
          window.location.assign(data.redirectUrl || '/');
        } catch (err) {
          setStatus('保存失败: ' + err.message, true);
          saveBtn.disabled = false;
          saveBtn.textContent = '保存并进入工作台';
        }
      });

      init();
    })();
  </script>
</body>
</html>`, escapedCSRF, faviconURI, escapedName, faviconURI, escapedName, escapedName)
}
