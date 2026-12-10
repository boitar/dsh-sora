package proxy

import (
	"fmt"
	"html"
)

// renderSetupHTML produces a completely self-contained, zero-external-resource
// HTML/CSS/JS onboarding page with adaptive light/dark theme and CSRF token.
func renderSetupHTML(appName, csrfToken string) string {
	escapedName := html.EscapeString(appName)
	escapedCSRF := html.EscapeString(csrfToken)
	return fmt.Sprintf(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="dsh-mygo-csrf" content="%s" />
  <meta name="theme-color" content="#f8fafc" media="(prefers-color-scheme: light)" />
  <meta name="theme-color" content="#0f172a" media="(prefers-color-scheme: dark)" />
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
      align-items: baseline;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 18px;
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
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--card);
    }
    .status-ok { color: var(--ok); font-weight: 600; }
    .status-no { color: var(--warn); font-weight: 600; }
    .status-err { color: var(--err); font-weight: 600; }
    .diag-list { margin: 8px 0 0; padding-left: 18px; color: var(--muted); }
    .msg { margin-top: 12px; font-size: 13px; min-height: 20px; }
    @media (max-width: 640px) {
      .grid { grid-template-columns: 1fr; }
      .shell { padding: 20px; }
    }
  </style>
</head>
<body>
  <main class="shell">
    <header>
      <h1>%s</h1>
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
      const csrf = document.querySelector('meta[name="dsh-mygo-csrf"]').content;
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
          apiKeyEnvEl.value = p.defaultApiKeyEnv || 'DSH_MYGO_API_KEY';
        }
      }

      async function init() {
        try {
          const resp = await fetch('/__dsh_mygo/api/state');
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

      function renderCheck(title, check) {
        if (!check) return '';
        const cls = check.skipped ? 'hint' : (check.supported ? 'status-ok' : 'status-no');
        const label = check.skipped ? '跳过' : (check.supported ? '支持' : '不支持');
        return '<div class="check-item"><div><strong>' + title + '</strong> · <span class="' + cls + '">' + label + '</span></div><div class="preset-desc"></div></div>';
      }

      probeBtn.addEventListener('click', async () => {
        setStatus('', false);
        probeBtn.disabled = true;
        probeBtn.textContent = '探测中…';
        try {
          const resp = await fetch('/__dsh_mygo/api/probe', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-DSH-MyGo-CSRF': csrf,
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
            const st = document.createElement('span');
            st.className = c && c.skipped ? 'hint' : (c && c.supported ? 'status-ok' : 'status-no');
            st.textContent = c && c.skipped ? '跳过' : (c && c.supported ? '支持' : '不支持');
            top.innerHTML = '<strong>' + label + '</strong> · ';
            top.appendChild(st);
            const detail = document.createElement('div');
            detail.className = 'preset-desc';
            detail.textContent = (c && c.detail) || '';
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
              li.textContent = d;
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
          const resp = await fetch('/__dsh_mygo/api/save', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-DSH-MyGo-CSRF': csrf,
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
</html>`, escapedCSRF, escapedName, escapedName)
}
