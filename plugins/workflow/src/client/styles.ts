/**
 * Native paper-ink light / graphite dark CSS styles for `@dsh-sora/dsh-workflow`.
 *
 * Hard compliance rules:
 * - Zero blur overlay filters (VDI software-renderer safe).
 * - Zero root platform attribute overrides.
 * - Zero purple gradients or AI-slop visuals.
 * - Strictly zero `node:*` imports.
 *
 * @module @dsh-sora/dsh-workflow/client/styles
 */

export const WORKFLOW_STYLE_ID = 'dsh-sora-workflow-styles'

export const WORKFLOW_CSS = `
.dsh-wf-nav-icon-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.dsh-wf-nav-dot {
  position: absolute;
  top: -1px;
  right: -2px;
  width: 6px;
  height: 6px;
  border-radius: 999px;
  border: 1px solid var(--bg, #ffffff);
}
.dsh-wf-nav-dot--running {
  background: #2563eb;
}
.dsh-wf-nav-dot--approval {
  background: #d97706;
}

.dsh-wf-page {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  width: 100%;
  background: var(--bg, #f8f8f7);
  color: var(--fg, #18181b);
  font-size: 13px;
  overflow: hidden;
}

.dsh-wf-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border, rgba(24, 24, 27, 0.1));
  background: var(--surface, var(--bg, #ffffff));
  flex-wrap: wrap;
}
.dsh-wf-header-left,
.dsh-wf-header-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh-wf-select,
.dsh-wf-input,
.dsh-wf-textarea {
  font: inherit;
  color: inherit;
  background: var(--bg, #ffffff);
  border: 1px solid var(--border, rgba(24, 24, 27, 0.16));
  border-radius: 6px;
  padding: 5px 8px;
  outline: none;
}
.dsh-wf-select:focus,
.dsh-wf-input:focus,
.dsh-wf-textarea:focus {
  border-color: var(--accent, #2563eb);
}
.dsh-wf-name-input {
  width: 170px;
  font-weight: 600;
}

.dsh-wf-seg {
  display: inline-flex;
  border: 1px solid var(--border, rgba(24, 24, 27, 0.14));
  border-radius: 6px;
  overflow: hidden;
}
.dsh-wf-seg-btn {
  border: 0;
  background: transparent;
  color: inherit;
  padding: 4px 10px;
  font-size: 12px;
  cursor: pointer;
}
.dsh-wf-seg-btn--active {
  background: var(--fg, #18181b);
  color: var(--bg, #ffffff);
  font-weight: 600;
}

.dsh-wf-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid var(--border, rgba(24, 24, 27, 0.16));
  background: var(--bg, #ffffff);
  color: inherit;
  border-radius: 6px;
  padding: 5px 10px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-wf-btn:hover:not(:disabled) {
  border-color: var(--fg, #18181b);
}
.dsh-wf-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.dsh-wf-btn--primary {
  background: var(--fg, #18181b);
  color: var(--bg, #ffffff);
  border-color: var(--fg, #18181b);
}
.dsh-wf-btn--danger {
  color: #b91c1c;
  border-color: rgba(185, 28, 28, 0.35);
}
.dsh-wf-btn--amber {
  color: #b45309;
  border-color: rgba(217, 119, 6, 0.45);
}

.dsh-wf-parallel-box {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  padding: 2px 8px;
  border: 1px solid var(--border, rgba(24, 24, 27, 0.12));
  border-radius: 6px;
}
.dsh-wf-parallel-box input[type="range"] {
  width: 58px;
}

.dsh-wf-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border-bottom: 1px solid var(--border, rgba(24, 24, 27, 0.08));
  background: var(--surface, var(--bg, #ffffff));
  flex-wrap: wrap;
}

.dsh-wf-ai-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--border, rgba(24, 24, 27, 0.1));
  background: var(--surface, var(--bg, #fbfbfa));
}
.dsh-wf-ai-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dsh-wf-ai-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid var(--border, rgba(24, 24, 27, 0.2));
  white-space: nowrap;
}
.dsh-wf-ai-input {
  flex: 1;
  min-width: 180px;
}
.dsh-wf-ai-chips {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.dsh-wf-chip {
  border: 1px solid var(--border, rgba(24, 24, 27, 0.14));
  background: transparent;
  color: inherit;
  border-radius: 999px;
  padding: 2px 8px;
  font-size: 11px;
  cursor: pointer;
}
.dsh-wf-chip:hover {
  border-color: var(--fg, #18181b);
}
.dsh-wf-receipt {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid rgba(22, 163, 74, 0.35);
  background: rgba(22, 163, 74, 0.07);
  font-size: 12px;
  flex-wrap: wrap;
}

.dsh-wf-body {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.dsh-wf-canvas-pane {
  flex: 1;
  min-width: 0;
  position: relative;
  overflow: auto;
  background-color: var(--bg, #f7f7f5);
  background-image: radial-gradient(rgba(128, 128, 128, 0.24) 1px, transparent 1px);
  background-size: 18px 18px;
}
.dsh-wf-canvas-hint {
  position: sticky;
  left: 12px;
  top: 8px;
  display: inline-block;
  margin: 8px 12px 0;
  padding: 3px 8px;
  border-radius: 6px;
  font-size: 11px;
  opacity: 0.78;
  background: var(--bg, #ffffff);
  border: 1px solid var(--border, rgba(24, 24, 27, 0.1));
}
.dsh-wf-svg {
  display: block;
  user-select: none;
}

.dsh-wf-node-card {
  cursor: grab;
}
.dsh-wf-node-card:active {
  cursor: grabbing;
}
.dsh-wf-edge-hit {
  cursor: pointer;
}

.dsh-wf-inspector {
  width: 320px;
  flex-shrink: 0;
  border-left: 1px solid var(--border, rgba(24, 24, 27, 0.12));
  background: var(--surface, var(--bg, #ffffff));
  padding: 12px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dsh-wf-inspector h3 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}
.dsh-wf-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dsh-wf-field label {
  font-size: 11px;
  font-weight: 600;
  opacity: 0.78;
}
.dsh-wf-checkbox-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}
.dsh-wf-muted {
  font-size: 11px;
  opacity: 0.72;
}
.dsh-wf-error-banner {
  padding: 7px 10px;
  border-radius: 6px;
  border: 1px solid rgba(185, 28, 28, 0.35);
  background: rgba(185, 28, 28, 0.08);
  color: #b91c1c;
  font-size: 12px;
  margin: 6px 14px 0;
}
.dsh-wf-toast {
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid rgba(22, 163, 74, 0.35);
  background: rgba(22, 163, 74, 0.08);
  font-size: 12px;
  margin: 6px 14px 0;
}

/* Modal overlay (opaque tint, zero blur filter) */
.dsh-wf-modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.42);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 900;
  padding: 16px;
}
.dsh-wf-modal {
  width: min(760px, 100%);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: var(--bg, #ffffff);
  color: var(--fg, #18181b);
  border: 1px solid var(--border, rgba(24, 24, 27, 0.16));
  border-radius: 10px;
  padding: 14px;
  overflow: hidden;
}
.dsh-wf-code-area {
  width: 100%;
  min-height: 300px;
  max-height: 55vh;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.45;
  resize: vertical;
  box-sizing: border-box;
}

/* Session-inline Kettu-style Suggestion Card & Run Card */
.dsh-wf-chat-card {
  margin: 10px 0;
  border: 1px solid var(--border, rgba(24, 24, 27, 0.14));
  border-radius: 10px;
  background: var(--surface, var(--bg, #ffffff));
  color: var(--fg, #18181b);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dsh-wf-chat-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh-wf-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--border, rgba(24, 24, 27, 0.16));
}
.dsh-wf-pill--amber {
  border-color: rgba(217, 119, 6, 0.45);
  color: #b45309;
}
.dsh-wf-pill--blue {
  border-color: rgba(37, 99, 235, 0.4);
  color: #1d4ed8;
}
.dsh-wf-pill--green {
  border-color: rgba(22, 163, 74, 0.4);
  color: #15803d;
}
.dsh-wf-chat-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 4px;
}
.dsh-wf-compact-svg-box {
  overflow-x: auto;
  border: 1px solid var(--border, rgba(24, 24, 27, 0.08));
  border-radius: 8px;
  padding: 6px;
  background: var(--bg, #fafaf9);
}
.dsh-wf-pre {
  margin: 0;
  padding: 8px;
  border-radius: 6px;
  border: 1px solid var(--border, rgba(24, 24, 27, 0.1));
  background: var(--bg, #f7f7f5);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  overflow-x: auto;
  white-space: pre-wrap;
}

/* Bottom HITL Approval Card in composer overlay */
.dsh-wf-hitl-card {
  margin: 0 0 8px 0;
  border: 1px solid rgba(217, 119, 6, 0.55);
  border-radius: 10px;
  background: var(--surface, var(--bg, #fffdf7));
  color: var(--fg, #18181b);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* Settings row */
.dsh-wf-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 0;
}
`

export function ensureWorkflowStylesInjected(): () => void {
  if (typeof document === 'undefined' || !document.head) return () => {}
  let styleEl = document.getElementById(WORKFLOW_STYLE_ID) as HTMLStyleElement | null
  if (!styleEl) {
    styleEl = document.createElement('style')
    styleEl.id = WORKFLOW_STYLE_ID
    styleEl.textContent = WORKFLOW_CSS
    document.head.appendChild(styleEl)
  }
  return () => {
    const el = document.getElementById(WORKFLOW_STYLE_ID)
    if (el && el.parentNode) el.parentNode.removeChild(el)
  }
}
