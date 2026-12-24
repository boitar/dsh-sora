<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/banner-light.svg" />
  <img src="docs/assets/banner-light.svg" alt="DSH Sora — 轻量原生系统 WebView 桌面端" width="100%" />
</picture>

<br />
<br />

基于纯 Go 与系统原生 WebView 打造的 **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)** 轻量桌面端——零 Electron 负担、零遥测、面向本地与离线 AI 编程工作流。

<br />

[![Release](https://img.shields.io/badge/release-v0.2.8-2f5bd8?style=flat-square)](https://github.com/boitar/dsh-sora/releases/tag/v0.2.8)
[![License](https://img.shields.io/badge/license-MIT-52525b?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-macOS%20arm64%20%7C%20Windows%20x64-52525b?style=flat-square)](#下载与使用)
[![Upstream](https://img.shields.io/badge/based%20on-%40deepseek--ai%2Fdsh%20v0.2.2--rc.5-52525b?style=flat-square)](runtime/upstream.lock.json)

</div>

---

## 简介与亮点

**DSH Sora（空）** 采用纯 Go（`CGO_ENABLED=0`）桌面壳结合 [egoist/mygo](https://github.com/egoist/mygo) 调用操作系统内置 WebView（macOS 使用 `WKWebView`，Windows 使用 `WebView2`），并内嵌独立裁剪的 **Node 24** 运行时，以远低于传统 Electron 壳的体积与内存占用运行完整的 DeepSeek Harness 工作台。

| 维度 | DSH Sora 方案 | 体验收益 |
| :--- | :--- | :--- |
| **原生轻量壳** | 纯 Go + 系统 WebView（`WKWebView` / `WebView2`） | 无需重复打包 Chromium，冷启快、常驻内存低、分发包更小 |
| **云桌面与 VDI 友好** | 全局关闭毛玻璃模糊、自动识别 RDP/软件渲染并支持低动效模式 | 在远程桌面、无独显办公机与高分屏下均保持跟手与清晰 |
| **零遥测与离线优先** | 顶层锁死 `127.0.0.1` 回环监听，禁用全部云端遥测、账号与外联探测 | 无需登录云账号，断网环境开箱即用，凭据以 `0600` 本地加密权限保存 |
| **自带模型网关（BYOK）** | 内置 8 套开源 OpenAI 兼容网关预设与声明式请求体适配 | 一键对接 vLLM、SGLang、Ollama、DashScope、DeepSeek/Kimi、One-API 等端点 |

---

## 内置增强特性

DSH Sora 围绕高频本地研发场景内建了 7 个模块化自研插件，全部在打包期本地编译随包分发：

### 1. 任务流状态侧栏
- **双视图一键切换**：默认提供按任务状态归类的流畅视图（置顶 / 活跃 / 运行中 / 稍后处理 / 已沉淀），亦可随时切回经典工作区目录树（支持排序、置顶与多工作区管理）。
- **克制导航定制**：支持一键折叠/展开顶部导航，可在「设置 › 侧栏导航」自由固定、排序或恢复面板入口。

### 2. 统一模型、思考刻度尺与狂暴模式
- **直观推理强度调控**：在输入栏内聚合模型选择与思考深度刻度尺，随手切换推理档位，无需反复跳转设置页。
- **可控并行加速（狂暴模式）**：内置纯 Go 并发引擎，提供受权限护栏约束的并行文件操作、结果缓存与网页摘要（默认关闭，可在输入栏闪电按钮或「设置 › 狂暴模式」按需开启）。

### 3. 提示词暂存箱
- **草稿随手暂存与回填**：通过输入框快捷按钮与右侧抽屉管理多条待发提示词，完整保留正文文本、`@引用`、粘贴图片与文件附件，避免切换思路时丢失草稿。

### 4. 离线多主题、阅读宽度与 VDI 动效开关
- **10 套纯 CSS 离线主题**：内置手调旗舰主题「纸墨白 / 石墨黑」及 8 套经 WCAG 对比度校验的经典明暗配色，附带实时 OKLab 四色调色盘与本地背景图支持。
- **舒适阅读体验**：提供三档阅读宽度（标准 `760px` / 宽屏 `1040px` / 全宽）与隐形边缘拖拽调宽、宽 Markdown 表格展开弹窗，以及面向云桌面的「动效关闭」开关。

### 5. 多工具历史会话、Skills 与 MCP 导入
- **7 种来源只读导入**：自动扫描并无损导入来自 `Claude Code`、`Codex`、`OpenCode`、`Pi`、`OMP`、`Pi Desktop` 与 `DSH` 的历史会话，支持后台多线程扫描与实时进度取消。
- **Skills 与 MCP 一键迁移**：本地发现并规范化常见目录中的 Skills；导入 MCP 服务时自动剥离密钥写入 `.credentials.yaml`，默认禁用未审阅的 `stdio` 服务并支持连通性检测与热重载。

### 6. 会话级权限授权
- **三态细粒度审批**：在「单次允许 / 拒绝」之外提供纯内存作用域的「本次会话允许」，严格按目录路径与只读命令白名单收口，并在输入栏底部提供当前会话授权列表，随时一键撤销。

### 7. 品牌视觉与本地数据目录管理
- **清晰窗口识别与安全迁移**：自动同步会话标题至系统原生窗口栏；内置「关于」页与本地 `$DSH_HOME` 数据目录迁移向导，在确认安全停机与自动备份后完成迁移。

---

## 下载与使用

前往 **[GitHub Releases](https://github.com/boitar/dsh-sora/releases)** 下载对应平台的最新版本，并可使用随附的 `SHA256SUMS.txt` 校验文件完整性。

### 平台支持与开箱方式

- **macOS（Apple Silicon / `arm64`，macOS 13.0+）**
  - 下载 `.dmg` 镜像并拖入「应用程序」文件夹，直接复用系统自带 `WKWebView`，无需安装额外运行时。
  - 若首次打开遇到未公证应用提示，可在「系统设置 › 隐私与安全性」中选择「仍要打开」。
- **Windows（64 位 / `x64`，Windows 10 / 11）**
  - 下载绿色便携包（`.zip` 或 `.7z`），解压至任意本地非同步目录后直接双击 `DSH-Sora.exe` 启动（免管理员权限）。
  - 依赖系统 **Microsoft Edge WebView2 Runtime**（Windows 11 默认内置）；若当前机器未安装 WebView2，启动时会自动降级并在系统默认浏览器中打开本地工作台。

首次启动若尚未配置模型密钥，应用会自动进入离线引导页，支持选择内置网关预设并实时测试接口连通性。

### 构建预设对比

| 预设 | 包含内容 | 适用场景 |
| :--- | :--- | :--- |
| **`standard`**（推荐 / Release 默认） | 完整核心 + 7 个内置自研插件 + 10 项离线 Skills + 12 个精选离线社区插件（本地 SQLite 长期记忆、会话/文件同步回退、Artifact 预览、`Sandboxed Auto` 审批、输入预测等） | 日常开箱即用的完整本地 AI 编程工作台 |
| **`minimal`** | 完整核心 + 7 个内置自研插件 + 10 项离线 Skills（不含社区插件） | 追求极致体积、或计划完全自定义插件组合的进阶用户 |

---

## 本地开发与构建

### 环境要求

- **Go** `1.24+`（锁仓目标参考 `runtime/upstream.lock.json`）
- **Node.js** `>= 24.9.0`（用于运行内置插件类型剥离与 `node --test` 单测）
- **Python** `3.10+`（运行构建、审计与打包脚本）
- **7-Zip (`7zz`)**（可选，用于生成 Windows `.7z` 高压缩归档）

### 校验与测试

```bash
# 1. Go 单元测试与竞态检测
go test -race ./...

# 2. 内置 @dsh-sora/* 插件严格 TypeScript 类型检查
python3 scripts/typecheck_plugins.py

# 3. Node 24 运行时补丁、内置 Skill 与自研插件单测
node --test \
  runtime/patches/request_body_patch.test.mjs \
  runtime/skills/ui-ux-pro-max-node/search.test.mjs \
  plugins/*/test/*.test.mjs

# 4. 构建与审计脚本单元测试
python3 -m unittest discover -s scripts -p "test_*.py" -v

# 5. 开源合规与脱敏安全自检
python3 scripts/audit_repo.py
```

### 双端打包

构建脚本会自动下载并校验锁定的 Node 24 与上游依赖，编译内置插件，并执行打包红线审计：

```bash
# 构建 macOS Apple Silicon (.app + .dmg)
python3 scripts/build_macos_dmg.py \
  --preset standard \
  --out-dir .build/darwin-arm64

# 交叉构建 Windows x64 绿色便携包（目录 + .zip + .7z）
python3 scripts/build_windows.py \
  --preset standard \
  --out-dir .build/win32-x64
```

<details>
<summary>展开查看进阶构建参数、单独编译与外部 Overlay 定制</summary>

- **精简版打包**：将上述命令中的 `--preset standard` 改为 `--preset minimal`。
- **仅编译 Go 桌面壳二进制**：
  ```bash
  CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -ldflags="-s -w" -o .build/dsh-sora-darwin ./cmd/dsh-sora
  CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -ldflags="-H=windowsgui -s -w" -o .build/dsh-sora-win.exe ./cmd/dsh-sora
  ```
- **仅组装离线运行时**：
  ```bash
  python3 scripts/build_runtime.py --platform darwin-arm64 --preset standard --out-dir .build/runtime-darwin
  python3 scripts/build_runtime.py --platform win32-x64 --preset standard --out-dir .build/runtime-win
  ```
- **产物安全与架构红线审计**：
  ```bash
  python3 scripts/audit_package.py --target .build/darwin-arm64/DSH-Sora-darwin-arm64-standard.dmg --platform darwin-arm64
  python3 scripts/audit_package.py --target .build/win32-x64/DSH-Sora-win32-x64-standard.zip --platform win32-x64
  ```
- **仓库外 Overlay 定制**：支持通过 `--overlay <dir>` 在打包期注入自定义品牌、默认模型预设与附加 Cordis 配置，无需改动仓库内任何跟踪文件，详见 [overlay.example/README.md](overlay.example/README.md)。

</details>

---

## 项目结构

| 路径 | 说明 |
| :--- | :--- |
| `cmd/dsh-sora/` | 纯 Go 桌面端入口程序 |
| `internal/` | 桌面壳核心模块（系统 WebView 托管、单实例唤醒、回环鉴权代理、子进程监管、配置迁移、Turbo 与受限文件辅助引擎） |
| `plugins/` | 7 个自研内置 `@dsh-sora/*` 插件源码与单测 |
| `runtime/` | 上游版本锁定、两层 Cordis 配置基线、8 套开源网关预设、`llm-pi-ai` 补丁与离线 Skills 清单 |
| `scripts/` | 跨平台构建、运行时裁剪、打包审计、类型检查与 Overlay 合成脚本 |
| `assets/` · `docs/assets/` | 应用图标源码与文档双主题矢量视觉资产 |
| `overlay.example/` | 外部 Overlay 定制结构示例 |

---

## 开源致谢与协议

- 感谢 [DeepSeek Harness (`@deepseek-ai/dsh`)](https://github.com/deepseek-ai/deepseek-harness) 提供强大的本地 AI 编程工作台核心。
- 感谢 [egoist/mygo](https://github.com/egoist/mygo) 提供零 CGO 的轻量原生系统 WebView 绑定。
- 感谢各内置离线 Skills 与精选社区插件的开源作者，完整版权与许可声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

本项目基于 **[MIT License](LICENSE)** 开源发布。
