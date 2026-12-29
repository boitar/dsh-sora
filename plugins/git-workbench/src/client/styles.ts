/**
 * VDI-safe stylesheet for `@dsh-sora/dsh-git-workbench`.
 *
 * Hard constraints enforced:
 * - ZERO `backdrop-filter`
 * - ZERO continuous animations
 * - ZERO `html[data-platform]` mutations
 * - Reuses Paper-Ink Light & Graphite Dark `--dsh-*` / `--dsw-*` tokens
 * - Honors Windows 2A frameless rightbar header clearance & `html[data-motion="off"]`
 *
 * @module @dsh-sora/dsh-git-workbench/client/styles
 */

export const GIT_WORKBENCH_STYLE_ID = '@dsh-sora/dsh-git-workbench/styles'

export const GIT_WORKBENCH_CSS = `
/* ── Right Sidebar Git Workbench Pane ──────────────────────────────────────── */
.dsh-gw-pane{width:100%;height:100%;min-width:0;min-height:0;display:flex;flex-direction:column;box-sizing:border-box;overflow:hidden;background:var(--dsh-bg,var(--dsw-alias-bg-base,#fbfbf9));color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));font-size:12px;line-height:18px}
.dsh-gw-pane *,.dsh-gw-pane *::before,.dsh-gw-pane *::after{box-sizing:border-box}
.dsh-gw-header{display:flex;align-items:center;justify-content:space-between;gap:8px;height:38px;padding:0 12px;border-bottom:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));flex-shrink:0;min-width:0}
html[data-sora-win-titlebar="true"]:not([data-fullscreen]) .dsh-gw-header{padding-top:10px;padding-bottom:2px}
.dsh-gw-branch-wrap{display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 auto}
.dsh-gw-branch-select{max-width:170px;height:24px;padding:0 6px;border-radius:6px;border:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));background:var(--dsh-raised,var(--dsw-alias-bg-layer-2,#ffffff));color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;font-weight:600;outline:none}
body[data-ds-dark-theme] .dsh-gw-branch-select{background:var(--dsh-raised,#242529)}
.dsh-gw-meta-pill{font-size:10px;line-height:14px;padding:2px 6px;border-radius:999px;border:1px solid var(--dsh-line,#e6e4df);background:var(--dsh-sunken,#f5f4f1);color:var(--dsh-fg-2,#5c5a54);white-space:nowrap;flex-shrink:0}
body[data-ds-dark-theme] .dsh-gw-meta-pill{background:var(--dsh-sunken,#1a1b1f);border-color:var(--dsh-line,#363840)}
.dsh-gw-subtabs{display:flex;padding:8px 12px 6px;gap:4px;border-bottom:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));flex-shrink:0}
.dsh-gw-seg{display:inline-flex;padding:2px;border-radius:8px;border:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));background:var(--dsh-sunken,var(--dsw-alias-bg-layer-1,#f5f4f1));gap:2px;width:100%}
body[data-ds-dark-theme] .dsh-gw-seg{background:var(--dsh-sunken,#1a1b1f);border-color:var(--dsh-line,#363840)}
.dsh-gw-seg-btn{flex:1;appearance:none;-webkit-appearance:none;border:0;background:transparent;color:var(--dsh-fg-2,var(--dsw-alias-label-secondary,#5c5a54));font-family:inherit;font-size:11px;line-height:16px;font-weight:500;padding:4px 6px;border-radius:6px;cursor:pointer;white-space:nowrap;text-align:center}
.dsh-gw-seg-btn[data-active="true"]{background:var(--dsh-raised,var(--dsw-alias-bg-overlay,#ffffff));color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));box-shadow:0 1px 2px rgba(0,0,0,0.06)}
body[data-ds-dark-theme] .dsh-gw-seg-btn[data-active="true"]{background:var(--dsh-raised,#2d2f36)}

.dsh-gw-body{flex:1 1 auto;min-height:0;overflow-y:auto;padding:10px 12px;display:flex;flex-direction:column;gap:10px}
.dsh-gw-card{border-radius:10px;border:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));background:var(--dsh-surface,var(--dsw-alias-bg-layer-1,#fafaf8));padding:10px 12px;display:flex;flex-direction:column;gap:8px}
body[data-ds-dark-theme] .dsh-gw-card{background:var(--dsh-surface,#1d1e22);border-color:var(--dsh-line,#363840)}
.dsh-gw-card-title{font-size:12px;font-weight:600;line-height:18px;margin:0;color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19))}
.dsh-gw-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dsh-gw-muted{font-size:11px;line-height:16px;color:var(--dsh-fg-3,var(--dsw-alias-label-tertiary,#8c8a83))}

/* Buttons & Form Controls */
.dsh-gw-btn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:26px;padding:0 9px;border-radius:7px;border:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));background:var(--dsh-raised,var(--dsw-alias-bg-overlay,#ffffff));color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));font-family:inherit;font-size:11px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;flex-shrink:0}
body[data-ds-dark-theme] .dsh-gw-btn{background:var(--dsh-raised,#242529);border-color:var(--dsh-line,#363840)}
.dsh-gw-btn:hover:not(:disabled){background:var(--dsh-hover,var(--dsw-alias-interactive-bg-hover,#eae9e5))}
.dsh-gw-btn:disabled{opacity:0.48;cursor:not-allowed}
.dsh-gw-btn-sm{height:22px;padding:0 7px;font-size:11px;border-radius:6px}
.dsh-gw-btn-primary{background:var(--dsh-accent,var(--dsw-alias-state-business-primary,#2f5bd8));border-color:transparent;color:var(--dsh-accent-fg,#ffffff)}
.dsh-gw-btn-primary:hover:not(:disabled){opacity:0.92;background:var(--dsh-accent,#2f5bd8)}
.dsh-gw-btn-danger{color:var(--dsh-danger,#c0392f);border-color:color-mix(in srgb,var(--dsh-danger,#c0392f) 40%,transparent)}
.dsh-gw-icon-btn{appearance:none;border:0;background:transparent;color:var(--dsh-fg-2,#5c5a54);width:24px;height:24px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0;flex-shrink:0}
.dsh-gw-icon-btn:hover{background:var(--dsh-hover,#eae9e5);color:var(--dsh-fg,#1c1b19)}

.dsh-gw-input,.dsh-gw-textarea,.dsh-gw-select{width:100%;border-radius:7px;border:1px solid var(--dsh-line,#e6e4df);background:var(--dsh-raised,#ffffff);color:var(--dsh-fg,#1c1b19);font-family:inherit;font-size:12px;line-height:18px;padding:5px 8px;outline:none}
body[data-ds-dark-theme] .dsh-gw-input,body[data-ds-dark-theme] .dsh-gw-textarea,body[data-ds-dark-theme] .dsh-gw-select{background:var(--dsh-raised,#242529);border-color:var(--dsh-line,#363840)}
.dsh-gw-input:focus,.dsh-gw-textarea:focus,.dsh-gw-select:focus{border-color:var(--dsh-accent,#2f5bd8)}
.dsh-gw-textarea{min-height:58px;resize:vertical}

/* File Changes & Inline Unified Diff */
.dsh-gw-file-list{display:flex;flex-direction:column;gap:4px}
.dsh-gw-file-item{border-radius:7px;border:1px solid var(--dsh-line,#e6e4df);background:var(--dsh-raised,#ffffff);overflow:hidden}
body[data-ds-dark-theme] .dsh-gw-file-item{background:var(--dsh-raised,#242529);border-color:var(--dsh-line,#363840)}
.dsh-gw-file-row{display:flex;align-items:center;gap:6px;padding:5px 8px;min-width:0}
.dsh-gw-file-toggle{flex:1 1 auto;min-width:0;appearance:none;border:0;background:transparent;color:inherit;display:flex;align-items:center;gap:5px;text-align:left;cursor:pointer;padding:0;font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;line-height:16px}
.dsh-gw-file-path{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-gw-status-tag{font-size:10px;font-weight:700;padding:0 4px;border-radius:4px;background:var(--dsh-sunken,#f5f4f1);color:var(--dsh-fg-2,#5c5a54);flex-shrink:0}
.dsh-gw-diff-box{border-top:1px solid var(--dsh-line,#e6e4df);background:var(--dsh-sunken,#f5f4f1);padding:6px 8px;max-height:220px;overflow:auto;font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;line-height:16px;white-space:pre;tab-size:2}
body[data-ds-dark-theme] .dsh-gw-diff-box{background:var(--dsh-sunken,#16171a);border-top-color:var(--dsh-line,#363840)}
.dsh-gw-diff-add{color:var(--dsh-ok,#1f7a44);background:rgba(31,122,68,0.09);display:block}
.dsh-gw-diff-del{color:var(--dsh-danger,#b91c1c);background:rgba(185,28,28,0.09);display:block}
.dsh-gw-diff-hunk{color:var(--dsh-accent,#2563eb);display:block}

/* Commit Box */
.dsh-gw-commit-box{border-top:1px solid var(--dsh-line,#e6e4df);padding:10px 12px;display:flex;flex-direction:column;gap:7px;background:var(--dsh-surface,#fafaf8);flex-shrink:0}
body[data-ds-dark-theme] .dsh-gw-commit-box{background:var(--dsh-surface,#1d1e22);border-top-color:var(--dsh-line,#363840)}
.dsh-gw-check-row{display:flex;align-items:flex-start;gap:6px;cursor:pointer;font-size:11px;line-height:16px}
.dsh-gw-check-row input{margin-top:2px;flex-shrink:0}

/* Strategy Selector (Chinese primary + English sub + plain explanation below) */
.dsh-gw-strategy-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
.dsh-gw-strategy-btn{appearance:none;border:1px solid var(--dsh-line,#e6e4df);background:var(--dsh-raised,#ffffff);color:var(--dsh-fg,#1c1b19);border-radius:8px;padding:7px 6px;display:flex;flex-direction:column;align-items:center;gap:2px;cursor:pointer;text-align:center}
body[data-ds-dark-theme] .dsh-gw-strategy-btn{background:var(--dsh-raised,#242529);border-color:var(--dsh-line,#363840)}
.dsh-gw-strategy-btn[data-active="true"]{border-color:var(--dsh-accent,#2f5bd8);background:color-mix(in srgb,var(--dsh-accent,#2f5bd8) 8%,var(--dsh-raised,#ffffff))}
body[data-ds-dark-theme] .dsh-gw-strategy-btn[data-active="true"]{background:color-mix(in srgb,var(--dsh-accent,#4f82f7) 14%,var(--dsh-raised,#242529))}
.dsh-gw-strategy-title{font-size:12px;font-weight:600;line-height:16px}
.dsh-gw-strategy-sub{font-size:10px;line-height:14px;color:var(--dsh-fg-3,#8c8a83)}
.dsh-gw-strategy-explain{padding:7px 9px;border-radius:7px;background:var(--dsh-sunken,#f5f4f1);color:var(--dsh-fg-2,#5c5a54);font-size:11px;line-height:16px}
body[data-ds-dark-theme] .dsh-gw-strategy-explain{background:var(--dsh-sunken,#16171a)}

/* Conflict Takeover Card & Alerts */
.dsh-gw-conflict-card{border-radius:10px;border:1px solid color-mix(in srgb,var(--dsh-danger,#c0392f) 45%,transparent);background:color-mix(in srgb,var(--dsh-danger,#c0392f) 7%,var(--dsh-raised,#ffffff));padding:10px 12px;display:flex;flex-direction:column;gap:8px}
body[data-ds-dark-theme] .dsh-gw-conflict-card{background:color-mix(in srgb,var(--dsh-danger,#e05246) 12%,var(--dsh-raised,#242529))}
.dsh-gw-error{padding:7px 9px;border-radius:7px;border:1px solid color-mix(in srgb,var(--dsh-danger,#c0392f) 40%,transparent);background:color-mix(in srgb,var(--dsh-danger,#c0392f) 8%,transparent);color:var(--dsh-danger,#c0392f);font-size:11px;line-height:16px;white-space:pre-wrap;word-break:break-word}
.dsh-gw-toast{padding:7px 9px;border-radius:7px;border:1px solid color-mix(in srgb,var(--dsh-ok,#1f7a44) 35%,transparent);background:color-mix(in srgb,var(--dsh-ok,#1f7a44) 8%,transparent);color:var(--dsh-ok,#1f7a44);font-size:11px;line-height:16px}

/* Worktree Cards & Badges */
.dsh-gw-badge{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:10px;line-height:15px;font-weight:600;border:1px solid var(--dsh-line,#e6e4df);background:var(--dsh-sunken,#f5f4f1);color:var(--dsh-fg-2,#5c5a54)}
.dsh-gw-badge[data-tone="ok"]{color:var(--dsh-ok,#1f7a44);border-color:color-mix(in srgb,var(--dsh-ok,#1f7a44) 35%,transparent);background:color-mix(in srgb,var(--dsh-ok,#1f7a44) 10%,transparent)}
.dsh-gw-badge[data-tone="warn"]{color:var(--dsh-warn,#9a5b07);border-color:color-mix(in srgb,var(--dsh-warn,#9a5b07) 35%,transparent);background:color-mix(in srgb,var(--dsh-warn,#9a5b07) 10%,transparent)}
.dsh-gw-badge[data-tone="danger"]{color:var(--dsh-danger,#c0392f);border-color:color-mix(in srgb,var(--dsh-danger,#c0392f) 35%,transparent);background:color-mix(in srgb,var(--dsh-danger,#c0392f) 10%,transparent)}
.dsh-gw-path-mono{font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;color:var(--dsh-fg-2,#5c5a54);word-break:break-all}
.dsh-gw-empty{padding:28px 16px;text-align:center;display:flex;flex-direction:column;align-items:center;gap:6px;color:var(--dsh-fg-2,#5c5a54)}

/* Compact Session Header Branch Pill */
.dsh-gw-header-pill{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;gap:5px;height:26px;max-width:220px;padding:0 8px;border-radius:7px;border:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));background:transparent;color:var(--dsh-fg-2,var(--dsw-alias-label-secondary,#5c5a54));font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;overflow:hidden;flex-shrink:0}
.dsh-gw-header-pill:hover{background:var(--dsh-hover,var(--dsw-alias-interactive-bg-hover,#eae9e5));color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19))}
.dsh-gw-header-pill[data-active="true"]{border-color:var(--dsh-accent,#2f5bd8);color:var(--dsh-fg,#1c1b19)}
.dsh-gw-header-pill-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dsh-gw-header-pill-wt{font-family:inherit;font-size:10px;line-height:14px;padding:0 4px;border-radius:4px;border:1px solid var(--dsh-line,#e6e4df);background:var(--dsh-sunken,#f5f4f1);color:var(--dsh-fg-2,#5c5a54);flex-shrink:0}
body[data-ds-dark-theme] .dsh-gw-header-pill-wt{background:var(--dsh-sunken,#1a1b1f);border-color:var(--dsh-line,#363840)}
.dsh-gw-header-pill-count{font-size:10px;line-height:14px;font-weight:600;color:var(--dsh-warn,#b45309);flex-shrink:0}
.dsh-gw-header-pill-dot{width:6px;height:6px;border-radius:999px;background:var(--dsh-warn,#b45309);flex-shrink:0}
.dsh-gw-header-pill-dot[data-conflict="true"]{background:var(--dsh-danger,#c0392f)}

/* T3 Code-style Persistent Composer Environment & Branch Pill + Portaled Popover */
.dsh-gw-composer-wrap{display:inline-flex;align-items:center;position:relative;min-width:0;max-width:196px;flex-shrink:1}
.dsh-gw-composer-pill{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;gap:5px;height:28px;max-width:100%;min-width:0;padding:0 8px;border-radius:8px;border:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));background:var(--dsh-raised,var(--dsw-alias-bg-overlay,#ffffff));color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));font-family:inherit;font-size:12px;line-height:18px;font-weight:500;cursor:pointer;white-space:nowrap;overflow:hidden}
body[data-ds-dark-theme] .dsh-gw-composer-pill{background:var(--dsh-raised,var(--dsw-alias-bg-overlay,#242529));color:var(--dsh-fg,var(--dsw-alias-label-primary,#ececee));border-color:var(--dsh-line,var(--dsw-alias-border-l1,#363840))}
.dsh-gw-composer-pill:hover{background:var(--dsh-hover,var(--dsw-alias-interactive-bg-hover,#eae9e5));border-color:var(--dsh-fg-3,#8c8a83)}
body[data-ds-dark-theme] .dsh-gw-composer-pill:hover{background:var(--dsh-hover,var(--dsw-alias-interactive-bg-hover,#2d2f36))}
.dsh-gw-composer-pill[data-worktree="true"]{border-color:#0d9488;background:#f0fdfa}
body[data-ds-dark-theme] .dsh-gw-composer-pill[data-worktree="true"]{border-color:#14b8a6;background:#042f2e}
.dsh-gw-env-tag{display:inline-flex;align-items:center;height:17px;padding:0 5px;border-radius:999px;font-size:10px;line-height:14px;font-weight:600;flex-shrink:0}
.dsh-gw-env-tag--local{background:var(--dsh-sunken,var(--dsw-alias-bg-layer-1,#f2f1ed));color:var(--dsh-fg-2,var(--dsw-alias-label-secondary,#5c5a54));border:1px solid var(--dsh-line,#e0ded8)}
body[data-ds-dark-theme] .dsh-gw-env-tag--local{background:#1c1d21;color:#b8b8be;border-color:#363840}
.dsh-gw-env-tag--worktree{background:#ccfbf1;color:#0f766e;border:1px solid #5eead4}
body[data-ds-dark-theme] .dsh-gw-env-tag--worktree{background:#115e59;color:#99f6e4;border-color:#14b8a6}
.dsh-gw-composer-branch{font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dsh-gw-composer-count{font-size:10px;line-height:14px;font-weight:700;font-variant-numeric:tabular-nums;color:#b45309;flex-shrink:0}
body[data-ds-dark-theme] .dsh-gw-composer-count{color:#fbbf24}
.dsh-gw-composer-dot{width:6px;height:6px;border-radius:999px;background:#d97706;flex-shrink:0}
.dsh-gw-composer-dot[data-conflict="true"]{background:#dc2626}

/* Portaled Quick Branch & Worktree Popover (100% opaque solid surface, zero blur filter) */
.dsh-gw-popover{position:fixed;z-index:300;box-sizing:border-box;border-radius:12px;border:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));background:var(--dsh-raised,var(--dsw-alias-bg-overlay,#ffffff));color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));box-shadow:0 0 0 1px rgba(24,24,20,0.04),0 10px 26px -6px rgba(24,24,20,0.18);display:flex;flex-direction:column;max-height:min(480px,calc(100vh - 32px));overflow:hidden;font-size:12px;line-height:18px}
body[data-ds-dark-theme] .dsh-gw-popover{background:var(--dsh-raised,var(--dsw-alias-bg-overlay,#242529));color:var(--dsh-fg,var(--dsw-alias-label-primary,#ececee));border-color:var(--dsh-line,var(--dsw-alias-border-l1,#363840));box-shadow:0 10px 28px -6px rgba(0,0,0,0.52)}
.dsh-gw-popover *,.dsh-gw-popover *::before,.dsh-gw-popover *::after{box-sizing:border-box}
.dsh-gw-pop-head{display:flex;flex-direction:column;gap:5px;padding:10px 12px;border-bottom:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));background:var(--dsh-sunken,var(--dsw-alias-bg-layer-1,#f7f6f3));flex-shrink:0}
body[data-ds-dark-theme] .dsh-gw-pop-head{background:#1c1d21;border-bottom-color:#363840}
.dsh-gw-pop-head-row{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.dsh-gw-pop-path-row{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0;max-width:100%}
.dsh-gw-pop-path-text{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace);font-size:11px;line-height:16px;color:var(--dsh-fg-3,var(--dsw-alias-label-tertiary,#78766e))}
.dsh-gw-pop-body{flex:1 1 auto;min-height:0;overflow-y:auto;padding:10px 12px;display:flex;flex-direction:column;gap:10px}
.dsh-gw-pop-section{display:flex;flex-direction:column;gap:6px}
.dsh-gw-pop-label{font-size:11px;font-weight:600;color:var(--dsh-fg-3,var(--dsw-alias-label-tertiary,#78766e))}
.dsh-gw-pop-branch-list{display:flex;flex-direction:column;gap:3px;max-height:132px;overflow-y:auto}
.dsh-gw-pop-branch-item{appearance:none;-webkit-appearance:none;width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 8px;border-radius:7px;border:1px solid transparent;background:transparent;color:inherit;font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;text-align:left;cursor:pointer}
.dsh-gw-pop-branch-item:hover:not(:disabled){background:var(--dsh-hover,var(--dsw-alias-interactive-bg-hover,#eae9e5))}
body[data-ds-dark-theme] .dsh-gw-pop-branch-item:hover:not(:disabled){background:#2d2f36}
.dsh-gw-pop-branch-item[data-current="true"]{background:var(--dsh-sunken,var(--dsw-alias-bg-layer-1,#f2f1ed));border-color:var(--dsh-line,#e0ded8);font-weight:600}
body[data-ds-dark-theme] .dsh-gw-pop-branch-item[data-current="true"]{background:#1c1d21;border-color:#363840}
.dsh-gw-pop-wt-row{display:flex;align-items:center;gap:6px}
.dsh-gw-pop-actions{display:flex;flex-direction:column;gap:6px;padding:9px 12px;border-top:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));background:var(--dsh-sunken,var(--dsw-alias-bg-layer-1,#f7f6f3));flex-shrink:0}
body[data-ds-dark-theme] .dsh-gw-pop-actions{background:#1c1d21;border-top-color:#363840}
.dsh-gw-pop-actions-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}

html[data-motion="off"] .dsh-gw-pane,html[data-motion="off"] .dsh-gw-pane *{transition:none!important;animation:none!important}
@media (prefers-reduced-motion:reduce){.dsh-gw-pane,.dsh-gw-pane *{transition:none!important;animation:none!important}}
`

export function ensureGitWorkbenchStylesInjected(): () => void {
  if (typeof document === 'undefined' || !document.head) return () => {}
  let el = document.getElementById(GIT_WORKBENCH_STYLE_ID)
  if (!el) {
    el = document.createElement('style')
    el.id = GIT_WORKBENCH_STYLE_ID
    document.head.appendChild(el)
  }
  if (el.textContent !== GIT_WORKBENCH_CSS) {
    el.textContent = GIT_WORKBENCH_CSS
  }
  return () => {
    const node = document.getElementById(GIT_WORKBENCH_STYLE_ID)
    if (node) node.remove()
  }
}
