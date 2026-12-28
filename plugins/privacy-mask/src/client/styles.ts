/**
 * Plan B (T3 x Kettu) VDI-safe stylesheet for `@dsh-sora/dsh-privacy-mask`.
 *
 * Hard constraints enforced:
 * - ZERO `backdrop-filter`
 * - ZERO continuous frame animations
 * - Native white light-mode popovers/bubbles/glance cards with hairline border & soft shadow,
 *   and deep-gray dark-mode surfaces (`body[data-ds-dark-theme]`)
 * - All integer pixel font sizes
 * - Respects `html[data-motion="off"]` and `@media (prefers-reduced-motion: reduce)`
 * - Never touches `html[data-platform]`
 *
 * @module @dsh-sora/dsh-privacy-mask/client/styles
 */

export const PRIVACY_MASK_STYLE_ID = '@dsh-sora/dsh-privacy-mask/styles'

export const PRIVACY_MASK_CSS = `
/* ── Composer Shield Pill & Popovers ───────────────────────────────────────── */
.dsh-pm-wrap{position:relative;display:inline-flex;align-items:center;margin-left:6px}
.dsh-pm-pill{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 9px;border-radius:8px;border:1px solid transparent;background:transparent;color:var(--dsh-fg-2,var(--dsw-alias-label-secondary,#5c5a54));font-family:inherit;font-size:12px;line-height:18px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color var(--dsh-dur-fast,100ms) ease,border-color var(--dsh-dur-fast,100ms) ease,color var(--dsh-dur-fast,100ms) ease}
.dsh-pm-pill:hover:not(:disabled){background:var(--dsh-hover,var(--dsw-alias-interactive-bg-hover,#eae9e5));color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19))}
.dsh-pm-pill[data-state="active"]{color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19))}
.dsh-pm-pill[data-state="active"][data-has-hits="true"]{border-color:color-mix(in srgb,var(--dsh-accent,#2563eb) 32%,transparent)}
.dsh-pm-pill[data-state="paused"],.dsh-pm-pill[data-state="off"]{color:var(--dsh-fg-3,var(--dsw-alias-label-tertiary,#8c8a83))}
.dsh-pm-pill-dot{width:6px;height:6px;border-radius:999px;flex-shrink:0;background:var(--dsh-accent,#2563eb)}
.dsh-pm-pill-dot[data-tone="warn"]{background:var(--dsh-warn,#b45309)}
.dsh-pm-pill-dot[data-tone="block"]{background:var(--dsh-danger,#c0392f)}
.dsh-pm-pill-dot[data-tone="muted"]{background:var(--dsh-fg-3,#8c8a83)}
.dsh-pm-pill-count{font-variant-numeric:tabular-nums;font-size:11px;line-height:16px;padding:0 5px;border-radius:999px;background:var(--dsh-sunken,var(--dsw-alias-bg-layer-1,#f5f4f1));color:var(--dsh-fg-2,var(--dsw-alias-label-secondary,#5c5a54))}

/* Portaled fixed surfaces: light-mode native white, dark-mode deep gray (strictly below Modal z-index:1000) */
.dsh-pm-popover,.dsh-pm-glance,.dsh-pm-onboard{position:fixed;z-index:300;box-sizing:border-box;border-radius:12px;border:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));background:var(--dsh-raised,var(--dsw-alias-bg-overlay,#ffffff));color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));box-shadow:var(--dsh-shadow-popover,0 0 0 1px rgba(24,24,20,0.04),0 8px 22px -6px rgba(24,24,20,0.16))}
body[data-ds-dark-theme] .dsh-pm-popover,body[data-ds-dark-theme] .dsh-pm-glance,body[data-ds-dark-theme] .dsh-pm-onboard{background:var(--dsh-raised,var(--dsw-alias-bg-overlay,#242529));border-color:var(--dsh-line,var(--dsw-alias-border-l1,#363840));box-shadow:0 8px 24px -6px rgba(0,0,0,0.45)}

.dsh-pm-glance{z-index:120;width:248px;padding:10px 12px;pointer-events:none}
.dsh-pm-glance-title{font-size:12px;font-weight:600;line-height:18px;margin:0}
.dsh-pm-glance-sub{font-size:11px;line-height:16px;color:var(--dsh-fg-3,var(--dsw-alias-label-tertiary,#8c8a83));margin:3px 0 0}

.dsh-pm-onboard{width:296px;max-width:calc(100vw - 24px);padding:12px 14px;overflow:visible}
.dsh-pm-onboard-arrow{position:absolute;bottom:-6px;width:10px;height:10px;transform:translateX(-50%) rotate(45deg);background:var(--dsh-raised,var(--dsw-alias-bg-overlay,#ffffff));border-right:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));border-bottom:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));pointer-events:none}
body[data-ds-dark-theme] .dsh-pm-onboard-arrow{background:var(--dsh-raised,var(--dsw-alias-bg-overlay,#242529));border-right-color:var(--dsh-line,var(--dsw-alias-border-l1,#363840));border-bottom-color:var(--dsh-line,var(--dsw-alias-border-l1,#363840))}
.dsh-pm-onboard[data-placement="bottom"] .dsh-pm-onboard-arrow{top:-6px;bottom:auto;border-right:0;border-bottom:0;border-top:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));border-left:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df))}
body[data-ds-dark-theme] .dsh-pm-onboard[data-placement="bottom"] .dsh-pm-onboard-arrow{border-top-color:var(--dsh-line,var(--dsw-alias-border-l1,#363840));border-left-color:var(--dsh-line,var(--dsw-alias-border-l1,#363840))}
.dsh-pm-onboard-head{display:flex;align-items:center;gap:7px;font-size:13px;font-weight:600;line-height:18px}
.dsh-pm-onboard-desc{font-size:12px;line-height:18px;color:var(--dsh-fg-2,var(--dsw-alias-label-secondary,#5c5a54));margin:6px 0 10px}
.dsh-pm-onboard-actions{display:flex;align-items:center;gap:8px;justify-content:flex-end}

.dsh-pm-popover{width:320px;max-width:min(320px,calc(100vw - 24px));overflow:hidden;display:flex;flex-direction:column}
.dsh-pm-pop-head{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border-bottom:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df))}
.dsh-pm-pop-title{display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:600;line-height:18px}
.dsh-pm-pop-body{padding:12px;display:flex;flex-direction:column;gap:12px}
.dsh-pm-pop-label{font-size:11px;font-weight:500;line-height:16px;color:var(--dsh-fg-3,var(--dsw-alias-label-tertiary,#8c8a83));margin-bottom:6px}
.dsh-pm-stats-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
.dsh-pm-stat-card{padding:8px 8px;border-radius:8px;border:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));background:var(--dsh-sunken,var(--dsw-alias-bg-layer-1,#f5f4f1));display:flex;flex-direction:column;gap:2px}
.dsh-pm-stat-val{font-size:16px;font-weight:600;line-height:20px;font-variant-numeric:tabular-nums;color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19))}
.dsh-pm-stat-lbl{font-size:11px;line-height:15px;color:var(--dsh-fg-3,var(--dsw-alias-label-tertiary,#8c8a83))}
.dsh-pm-pop-links{display:flex;gap:8px;padding:10px 12px;border-top:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df))}

/* ── Shared Controls & Buttons ─────────────────────────────────────────────── */
.dsh-pm-seg{display:inline-flex;padding:2px;border-radius:8px;border:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));background:var(--dsh-sunken,var(--dsw-alias-bg-layer-1,#f5f4f1));gap:2px;width:100%;box-sizing:border-box}
.dsh-pm-seg-btn{flex:1;appearance:none;-webkit-appearance:none;border:0;background:transparent;color:var(--dsh-fg-2,var(--dsw-alias-label-secondary,#5c5a54));font-family:inherit;font-size:11px;line-height:16px;font-weight:500;padding:4px 8px;border-radius:6px;cursor:pointer;white-space:nowrap;text-align:center}
.dsh-pm-seg-btn[data-active="true"]{background:var(--dsh-raised,var(--dsw-alias-bg-overlay,#ffffff));color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));box-shadow:0 1px 2px rgba(0,0,0,0.06)}
body[data-ds-dark-theme] .dsh-pm-seg-btn[data-active="true"]{background:var(--dsh-raised,#2d2f36)}

.dsh-pm-btn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:5px;height:28px;padding:0 10px;border-radius:7px;border:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));background:var(--dsh-raised,transparent);color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));font-family:inherit;font-size:12px;line-height:18px;font-weight:500;cursor:pointer;white-space:nowrap}
.dsh-pm-btn:hover:not(:disabled){background:var(--dsh-hover,var(--dsw-alias-interactive-bg-hover,#eae9e5))}
.dsh-pm-btn:disabled{opacity:0.5;cursor:default}
.dsh-pm-btn-primary{background:var(--dsh-accent,#2563eb);border-color:transparent;color:#ffffff}
.dsh-pm-btn-primary:hover:not(:disabled){background:var(--dsh-accent,#1d4ed8);opacity:0.92}
.dsh-pm-btn-sm{height:24px;padding:0 8px;font-size:11px;line-height:16px;border-radius:6px}
.dsh-pm-btn-danger:hover:not(:disabled){color:var(--dsh-danger,#c0392f);border-color:color-mix(in srgb,var(--dsh-danger,#c0392f) 40%,transparent)}
.dsh-pm-icon-btn{appearance:none;-webkit-appearance:none;border:0;background:transparent;color:var(--dsh-fg-3,var(--dsw-alias-label-tertiary,#8c8a83));width:24px;height:24px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0}
.dsh-pm-icon-btn:hover{background:var(--dsh-hover,var(--dsw-alias-interactive-bg-hover,#eae9e5));color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19))}

.dsh-pm-switch{position:relative;display:inline-flex;align-items:center;width:34px;height:20px;border-radius:999px;border:1px solid var(--dsh-line,#d4d2cc);background:var(--dsh-sunken,#e5e4df);cursor:pointer;padding:2px;box-sizing:border-box;flex-shrink:0}
.dsh-pm-switch[data-checked="true"]{background:var(--dsh-accent,#2563eb);border-color:transparent}
.dsh-pm-switch-knob{width:14px;height:14px;border-radius:999px;background:#ffffff;transform:translateX(0);transition:transform var(--dsh-dur-fast,100ms) ease}
.dsh-pm-switch[data-checked="true"] .dsh-pm-switch-knob{transform:translateX(14px)}

.dsh-pm-input,.dsh-pm-select,.dsh-pm-textarea{box-sizing:border-box;border-radius:7px;border:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));background:var(--dsh-raised,var(--dsw-alias-bg-overlay,#ffffff));color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));font-family:inherit;font-size:12px;line-height:18px;padding:5px 9px;outline:none}
.dsh-pm-input:focus,.dsh-pm-select:focus,.dsh-pm-textarea:focus{border-color:var(--dsh-accent,#2563eb)}
.dsh-pm-textarea{width:100%;min-height:84px;resize:vertical;font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:12px;line-height:18px}

/* ── Settings Section ──────────────────────────────────────────────────────── */
.dsh-pm-settings{display:flex;flex-direction:column;gap:14px;color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));font-size:13px;line-height:19px}
.dsh-pm-topbar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px}
.dsh-pm-fp{display:inline-flex;align-items:center;gap:6px;padding:3px 8px;border-radius:999px;border:1px solid var(--dsh-line,#e6e4df);background:var(--dsh-sunken,#f5f4f1);font-size:11px;line-height:16px;color:var(--dsh-fg-2,#5c5a54)}
.dsh-pm-fp code{font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;font-weight:600;color:var(--dsh-fg,#1c1b19)}
.dsh-pm-toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.dsh-pm-card{border-radius:10px;border:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));background:var(--dsh-surface,var(--dsw-alias-bg-layer-1,#fafaf8));padding:14px 16px;display:flex;flex-direction:column;gap:12px}
body[data-ds-dark-theme] .dsh-pm-card{background:var(--dsh-surface,#1d1e22)}
.dsh-pm-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}
.dsh-pm-row-text{flex:1 1 auto;min-width:0;max-width:560px}
.dsh-pm-card-title{font-size:13px;font-weight:600;line-height:19px;margin:0}
.dsh-pm-card-desc{font-size:12px;line-height:19px;color:var(--dsh-fg-3,var(--dsw-alias-label-tertiary,#8c8a83));margin:3px 0 0}
.dsh-pm-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:10px 0;border-top:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df))}
.dsh-pm-row:first-child{border-top:0;padding-top:0}
.dsh-pm-kind-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(175px,1fr));gap:6px}
.dsh-pm-kind-item{display:flex;align-items:center;gap:7px;padding:6px 9px;border-radius:7px;border:1px solid var(--dsh-line,#e6e4df);background:var(--dsh-raised,#ffffff);font-size:12px;line-height:16px;cursor:pointer;user-select:none}
body[data-ds-dark-theme] .dsh-pm-kind-item{background:var(--dsh-raised,#242529)}
.dsh-pm-badge-ext{font-size:10px;line-height:14px;padding:1px 5px;border-radius:999px;background:color-mix(in srgb,var(--dsh-accent,#2563eb) 14%,transparent);color:var(--dsh-accent,#2563eb);font-weight:600;margin-left:auto}
.dsh-pm-chips{display:flex;flex-wrap:wrap;gap:6px}
.dsh-pm-chip{display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border-radius:999px;border:1px solid var(--dsh-line,#e6e4df);background:var(--dsh-raised,#ffffff);font-size:12px;line-height:16px}
body[data-ds-dark-theme] .dsh-pm-chip{background:var(--dsh-raised,#242529)}
.dsh-pm-veiled{-webkit-text-security:disc;letter-spacing:1px}
.dsh-pm-inline-form{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.dsh-pm-error{font-size:12px;line-height:17px;color:var(--dsh-danger,#c0392f);padding:7px 10px;border-radius:7px;border:1px solid color-mix(in srgb,var(--dsh-danger,#c0392f) 35%,transparent);background:color-mix(in srgb,var(--dsh-danger,#c0392f) 8%,transparent)}
.dsh-pm-notice{font-size:12px;line-height:17px;color:var(--dsh-fg-2,#5c5a54)}
.dsh-pm-action-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:7px 0;border-top:1px solid var(--dsh-line,#e6e4df)}
.dsh-pm-action-row:first-child{border-top:0}
.dsh-pm-action-label{flex:1 1 auto;min-width:0;font-size:12px;line-height:18px}
.dsh-pm-action-seg{width:180px;flex-shrink:0}
.dsh-pm-providers-block{border-top:1px solid var(--dsh-line,#e6e4df);padding-top:10px;display:flex;flex-direction:column;gap:6px}
.dsh-pm-providers-block[data-single="true"]{flex-direction:row;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.dsh-pm-provider-chip{cursor:pointer;flex-shrink:0}
.dsh-pm-provider-chip[data-exempt="true"]{border-color:color-mix(in srgb,var(--dsh-warn,#b45309) 45%,transparent);background:color-mix(in srgb,var(--dsh-warn,#b45309) 10%,transparent)}

/* ── Placeholder Highlight Tokens (Blue=mask, Amber=warn, Red=block) ───────── */
.dsh-pm-preview-box{padding:10px 12px;border-radius:8px;border:1px solid var(--dsh-line,#e6e4df);background:var(--dsh-raised,#ffffff);font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:12px;line-height:19px;white-space:pre-wrap;word-break:break-word;max-height:220px;overflow-y:auto}
body[data-ds-dark-theme] .dsh-pm-preview-box{background:var(--dsh-raised,#242529)}
.dsh-pm-tok{display:inline;padding:1px 5px;border-radius:5px;font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;font-weight:600;line-height:16px}
.dsh-pm-tok-mask{background:rgba(37,99,235,0.13);color:#1d4ed8;border:1px solid rgba(37,99,235,0.28)}
.dsh-pm-tok-warn{background:rgba(180,83,9,0.14);color:#b45309;border:1px solid rgba(180,83,9,0.32)}
.dsh-pm-tok-block{background:rgba(192,57,47,0.14);color:#b91c1c;border:1px solid rgba(192,57,47,0.34)}
body[data-ds-dark-theme] .dsh-pm-tok-mask{background:rgba(96,165,250,0.18);color:#93c5fd;border-color:rgba(96,165,250,0.34)}
body[data-ds-dark-theme] .dsh-pm-tok-warn{background:rgba(245,158,11,0.18);color:#fcd34d;border-color:rgba(245,158,11,0.34)}
body[data-ds-dark-theme] .dsh-pm-tok-block{background:rgba(248,113,113,0.18);color:#fca5a5;border-color:rgba(248,113,113,0.34)}

/* ── Right Sidebar Audit Pane ──────────────────────────────────────────────── */
.dsh-pm-audit{height:100%;display:flex;flex-direction:column;gap:10px;padding:12px;box-sizing:border-box;overflow-y:auto;color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));font-size:12px;line-height:18px}
.dsh-pm-audit-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dsh-pm-audit-list{display:flex;flex-direction:column;gap:6px}
.dsh-pm-audit-row{padding:9px 10px;border-radius:8px;border:1px solid var(--dsh-line,#e6e4df);background:var(--dsh-raised,#ffffff);cursor:pointer;display:flex;flex-direction:column;gap:4px;text-align:left;width:100%;font-family:inherit;color:inherit}
body[data-ds-dark-theme] .dsh-pm-audit-row{background:var(--dsh-raised,#242529)}
.dsh-pm-audit-row:hover{border-color:var(--dsh-accent,#2563eb)}
.dsh-pm-audit-meta{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;line-height:15px;color:var(--dsh-fg-3,#8c8a83)}
.dsh-pm-hit-card{padding:8px 10px;border-radius:8px;border:1px solid var(--dsh-line,#e6e4df);background:var(--dsh-sunken,#f5f4f1);display:flex;flex-direction:column;gap:5px}
body[data-ds-dark-theme] .dsh-pm-hit-card{background:var(--dsh-sunken,#1a1b1f)}
.dsh-pm-hit-top{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap}
.dsh-pm-raw-reveal{padding:5px 8px;border-radius:6px;background:var(--dsh-raised,#ffffff);border:1px dashed var(--dsh-line,#d4d2cc);font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;line-height:16px;word-break:break-all}
body[data-ds-dark-theme] .dsh-pm-raw-reveal{background:var(--dsh-raised,#242529)}

/* ── Local Model (AstrLink Guard) Sub-section ──────────────────────────────── */
.dsh-pm-subrow{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsh-line,#e6e4df);background:var(--dsh-raised,#ffffff)}
body[data-ds-dark-theme] .dsh-pm-subrow{background:var(--dsh-raised,#242529)}
.dsh-pm-model-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px}
.dsh-pm-model-card{border-radius:8px;border:1px solid var(--dsh-line,#e6e4df);background:var(--dsh-raised,#ffffff);padding:12px;display:flex;flex-direction:column;gap:8px}
body[data-ds-dark-theme] .dsh-pm-model-card{background:var(--dsh-raised,#242529)}
.dsh-pm-model-ready{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;padding:10px 12px;border-radius:8px;border:1px solid color-mix(in srgb,var(--dsh-accent,#2563eb) 32%,var(--dsh-line,#e6e4df));background:color-mix(in srgb,var(--dsh-accent,#2563eb) 6%,var(--dsh-raised,#ffffff))}
body[data-ds-dark-theme] .dsh-pm-model-ready{background:color-mix(in srgb,var(--dsh-accent,#2563eb) 10%,var(--dsh-raised,#242529))}
.dsh-pm-progress-track{width:100%;height:6px;border-radius:999px;background:var(--dsh-sunken,#e5e4df);overflow:hidden}
body[data-ds-dark-theme] .dsh-pm-progress-track{background:var(--dsh-sunken,#2c2e35)}
.dsh-pm-progress-fill{height:100%;border-radius:999px;background:var(--dsh-accent,#2563eb)}
.dsh-pm-rules-only-badge{display:inline-flex;align-items:center;gap:5px;padding:4px 8px;border-radius:6px;font-size:11px;line-height:16px;border:1px solid color-mix(in srgb,var(--dsh-warn,#b45309) 35%,transparent);background:color-mix(in srgb,var(--dsh-warn,#b45309) 8%,transparent);color:var(--dsh-warn,#b45309)}
body[data-ds-dark-theme] .dsh-pm-rules-only-badge{color:#fcd34d;border-color:rgba(245,158,11,0.34);background:rgba(245,158,11,0.12)}

html[data-motion="off"] .dsh-pm-pill,html[data-motion="off"] .dsh-pm-switch-knob,html[data-motion="off"] .dsh-pm-btn{transition:none!important;animation:none!important}
@media (prefers-reduced-motion:reduce){.dsh-pm-pill,.dsh-pm-switch-knob,.dsh-pm-btn{transition:none!important;animation:none!important}}
`

export function ensurePrivacyMaskStylesInjected(): () => void {
  if (typeof document === 'undefined' || !document.head) return () => {}
  const existing = document.querySelector(`style[data-plugin-css=${JSON.stringify(PRIVACY_MASK_STYLE_ID)}]`)
  if (existing) return () => {}
  const tag = document.createElement('style')
  tag.dataset.plugin = '@dsh-sora/dsh-privacy-mask'
  tag.dataset.pluginCss = PRIVACY_MASK_STYLE_ID
  tag.textContent = PRIVACY_MASK_CSS
  document.head.appendChild(tag)
  return () => {
    try { tag.remove() } catch { /* ignore */ }
  }
}
