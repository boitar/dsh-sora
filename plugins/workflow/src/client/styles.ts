/**
 * Native paper-ink light / graphite dark CSS styles for `@dsh-sora/dsh-workflow`.
 *
 * Hard compliance rules:
 * - Zero blur overlay filters (VDI software-renderer safe).
 * - Zero root platform attribute overrides.
 * - Zero purple gradients or AI-slop visuals.
 * - 100% opaque solid card/popover/modal surfaces in both light and dark themes
 *   using verified DSH v0.2.2-rc.5 (`--dsh-*` / `--dsw-alias-*`) design tokens
 *   with explicit light/dark fallbacks so no underlying text can bleed through.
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
  border: 1px solid var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
}
.dsh-wf-nav-dot--running {
  background: #2563eb;
}
.dsh-wf-nav-dot--approval {
  background: #d97706;
}

/* Composer Left Proactive Workflow Pill & Portaled Quick Menu */
.dsh-wf-entry-wrap {
  display: inline-flex;
  align-items: center;
  position: relative;
}
.dsh-wf-entry-pill {
  appearance: none;
  -webkit-appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-wf-entry-pill:hover:not(:disabled) {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
body[data-ds-dark-theme] .dsh-wf-entry-pill {
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #b8b8be));
}
body[data-ds-dark-theme] .dsh-wf-entry-pill:hover:not(:disabled) {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #2b2c32));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #ececee));
}
.dsh-wf-entry-pill[data-active="true"] {
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
body[data-ds-dark-theme] .dsh-wf-entry-pill[data-active="true"] {
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #ececee));
}
.dsh-wf-entry-badge {
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  height: 16px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  background: #fef3c7;
  color: #b45309;
  border: 1px solid #f59e0b;
}
.dsh-wf-entry-badge--running {
  background: #dbeafe;
  color: #1d4ed8;
  border-color: #60a5fa;
}
body[data-ds-dark-theme] .dsh-wf-entry-badge {
  background: #422006;
  color: #fbbf24;
  border-color: #b45309;
}
body[data-ds-dark-theme] .dsh-wf-entry-badge--running {
  background: #172554;
  color: #93c5fd;
  border-color: #2563eb;
}

.dsh-wf-entry-popover {
  position: fixed;
  z-index: 300;
  box-sizing: border-box;
  border-radius: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  box-shadow: 0 0 0 1px rgba(24, 24, 20, 0.04), 0 10px 26px -6px rgba(24, 24, 20, 0.18);
  display: flex;
  flex-direction: column;
  max-height: min(460px, calc(100vh - 32px));
  overflow: hidden;
  font-size: 12px;
}
body[data-ds-dark-theme] .dsh-wf-entry-popover {
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #242529));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #ececee));
  border-color: var(--dsh-line, var(--dsw-alias-border-l1, #363840));
  box-shadow: 0 10px 28px -6px rgba(0, 0, 0, 0.52);
}
.dsh-wf-pop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  font-weight: 600;
  flex-shrink: 0;
}
body[data-ds-dark-theme] .dsh-wf-pop-head {
  border-bottom-color: var(--dsh-line, var(--dsw-alias-border-l1, #363840));
}
.dsh-wf-pop-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dsh-wf-pop-section {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dsh-wf-pop-section-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #78766e));
  padding: 0 4px;
}
.dsh-wf-pop-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  min-width: 0;
}
body[data-ds-dark-theme] .dsh-wf-pop-row {
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #1c1d21));
}
.dsh-wf-pop-row-main {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  flex: 1;
}
.dsh-wf-pop-row-title {
  font-size: 12px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-wf-pop-row-desc {
  font-size: 11px;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #78766e));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-wf-pop-row-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.dsh-wf-pop-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 8px 10px;
  border-top: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f7f6f3));
  flex-wrap: wrap;
  flex-shrink: 0;
}
body[data-ds-dark-theme] .dsh-wf-pop-foot {
  border-top-color: var(--dsh-line, var(--dsw-alias-border-l1, #363840));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #1c1d21));
}
.dsh-wf-mini-btn {
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #d8d5ce));
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  border-radius: 6px;
  padding: 2px 7px;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-wf-mini-btn:hover:not(:disabled) {
  border-color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
.dsh-wf-mini-btn--primary {
  background: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  color: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  border-color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
body[data-ds-dark-theme] .dsh-wf-mini-btn {
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #242529));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #ececee));
  border-color: var(--dsh-line, var(--dsw-alias-border-l1, #3f4149));
}
body[data-ds-dark-theme] .dsh-wf-mini-btn--primary {
  background: var(--dsh-fg, var(--dsw-alias-label-primary, #ececee));
  color: #18181b;
  border-color: var(--dsh-fg, var(--dsw-alias-label-primary, #ececee));
}

/* Main Workflow Page */
.dsh-wf-page {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  width: 100%;
  background: var(--dsh-bg, var(--dsw-alias-bg-base, #f8f8f7));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 13px;
  overflow: hidden;
}
body[data-ds-dark-theme] .dsh-wf-page {
  background: var(--dsh-bg, var(--dsw-alias-bg-base, #18191d));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #ececee));
}

.dsh-wf-suggest-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 14px;
  border-bottom: 1.5px solid #2563eb;
  background: #eff6ff;
  color: #1e3a8a;
  flex-wrap: wrap;
}
body[data-ds-dark-theme] .dsh-wf-suggest-banner {
  background: #172554;
  color: #dbeafe;
  border-bottom-color: #3b82f6;
}
.dsh-wf-suggest-banner-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dsh-wf-suggest-banner-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.dsh-wf-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  flex-wrap: wrap;
}
body[data-ds-dark-theme] .dsh-wf-header {
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #202126));
  border-bottom-color: var(--dsh-line, var(--dsw-alias-border-l1, #32343c));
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
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #d8d5ce));
  border-radius: 6px;
  padding: 5px 8px;
  outline: none;
  box-sizing: border-box;
}
body[data-ds-dark-theme] .dsh-wf-select,
body[data-ds-dark-theme] .dsh-wf-input,
body[data-ds-dark-theme] .dsh-wf-textarea {
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #ececee));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #1c1d21));
  border-color: var(--dsh-line, var(--dsw-alias-border-l1, #3f4149));
}
.dsh-wf-select:focus,
.dsh-wf-input:focus,
.dsh-wf-textarea:focus {
  border-color: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2563eb));
}
.dsh-wf-name-input {
  width: 176px;
  font-weight: 600;
}

.dsh-wf-seg {
  display: inline-flex;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #d8d5ce));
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
  background: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  color: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  font-weight: 600;
}
body[data-ds-dark-theme] .dsh-wf-seg-btn--active {
  background: #ececee;
  color: #18181b;
}

.dsh-wf-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #d8d5ce));
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  border-radius: 6px;
  padding: 5px 10px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
body[data-ds-dark-theme] .dsh-wf-btn {
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #282a30));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #ececee));
  border-color: var(--dsh-line, var(--dsw-alias-border-l1, #3f4149));
}
.dsh-wf-btn:hover:not(:disabled) {
  border-color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
.dsh-wf-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.dsh-wf-btn--primary {
  background: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  color: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  border-color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
body[data-ds-dark-theme] .dsh-wf-btn--primary {
  background: #ececee;
  color: #18181b;
  border-color: #ececee;
}
.dsh-wf-btn--danger {
  color: #b91c1c;
  border-color: #dc2626;
}
body[data-ds-dark-theme] .dsh-wf-btn--danger {
  color: #fca5a5;
  border-color: #b91c1c;
}
.dsh-wf-btn--amber {
  color: #b45309;
  border-color: #d97706;
}
body[data-ds-dark-theme] .dsh-wf-btn--amber {
  color: #fbbf24;
  border-color: #d97706;
}

.dsh-wf-parallel-box {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  padding: 2px 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #d8d5ce));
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
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  flex-wrap: wrap;
}
body[data-ds-dark-theme] .dsh-wf-toolbar {
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #202126));
  border-bottom-color: var(--dsh-line, var(--dsw-alias-border-l1, #32343c));
}

.dsh-wf-ai-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f7f6f3));
}
body[data-ds-dark-theme] .dsh-wf-ai-bar {
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #1c1d21));
  border-bottom-color: var(--dsh-line, var(--dsw-alias-border-l1, #32343c));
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
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #d8d5ce));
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
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #d8d5ce));
  background: transparent;
  color: inherit;
  border-radius: 999px;
  padding: 2px 8px;
  font-size: 11px;
  cursor: pointer;
}
.dsh-wf-chip:hover {
  border-color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
.dsh-wf-receipt {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid #16a34a;
  background: #f0fdf4;
  color: #166534;
  font-size: 12px;
  flex-wrap: wrap;
}
body[data-ds-dark-theme] .dsh-wf-receipt {
  background: #052e16;
  color: #bbf7d0;
  border-color: #16a34a;
}

.dsh-wf-body {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

/* Left Template Library Sidebar */
.dsh-wf-lib-pane {
  width: 236px;
  flex-shrink: 0;
  border-right: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  padding: 10px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
body[data-ds-dark-theme] .dsh-wf-lib-pane {
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #202126));
  border-right-color: var(--dsh-line, var(--dsw-alias-border-l1, #32343c));
}
.dsh-wf-lib-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh-wf-lib-title {
  font-size: 11px;
  font-weight: 700;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #78766e));
  padding: 0 2px;
}
.dsh-wf-lib-item {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f7f6f3));
  cursor: pointer;
}
body[data-ds-dark-theme] .dsh-wf-lib-item {
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #1c1d21));
  border-color: var(--dsh-line, var(--dsw-alias-border-l1, #32343c));
}
.dsh-wf-lib-item--active {
  border-color: #2563eb;
  background: #eff6ff;
}
body[data-ds-dark-theme] .dsh-wf-lib-item--active {
  border-color: #3b82f6;
  background: #172554;
}
.dsh-wf-lib-item-name {
  font-size: 12px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-wf-lib-item-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.dsh-wf-canvas-pane {
  flex: 1;
  min-width: 0;
  position: relative;
  overflow: auto;
  background-color: var(--dsh-bg, var(--dsw-alias-bg-base, #f7f7f5));
  background-image: radial-gradient(rgba(128, 128, 128, 0.24) 1px, transparent 1px);
  background-size: 18px 18px;
}
body[data-ds-dark-theme] .dsh-wf-canvas-pane {
  background-color: var(--dsh-bg, var(--dsw-alias-bg-base, #18191d));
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
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
}
body[data-ds-dark-theme] .dsh-wf-canvas-hint {
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #242529));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #b8b8be));
  border-color: var(--dsh-line, var(--dsw-alias-border-l1, #363840));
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
  width: 300px;
  flex-shrink: 0;
  border-left: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  padding: 12px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
body[data-ds-dark-theme] .dsh-wf-inspector {
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #202126));
  border-left-color: var(--dsh-line, var(--dsw-alias-border-l1, #32343c));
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
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-wf-checkbox-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}
.dsh-wf-muted {
  font-size: 11px;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #78766e));
}
body[data-ds-dark-theme] .dsh-wf-muted {
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #9ca3af));
}
.dsh-wf-error-banner {
  padding: 7px 10px;
  border-radius: 6px;
  border: 1px solid #dc2626;
  background: #fef2f2;
  color: #b91c1c;
  font-size: 12px;
  margin: 6px 14px 0;
}
body[data-ds-dark-theme] .dsh-wf-error-banner {
  background: #450a0a;
  color: #fecaca;
  border-color: #dc2626;
}
.dsh-wf-toast {
  padding: 7px 10px;
  border-radius: 6px;
  border: 1px solid #16a34a;
  background: #f0fdf4;
  color: #166534;
  font-size: 12px;
  margin: 6px 14px 0;
}
body[data-ds-dark-theme] .dsh-wf-toast {
  background: #052e16;
  color: #bbf7d0;
  border-color: #16a34a;
}

/* Modal overlay (opaque tint, zero blur filter) */
.dsh-wf-modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.45);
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
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  border-radius: 10px;
  padding: 14px;
  overflow: hidden;
  box-shadow: 0 14px 36px -8px rgba(0, 0, 0, 0.28);
}
.dsh-wf-modal--compact {
  width: min(500px, 100%);
}
body[data-ds-dark-theme] .dsh-wf-modal {
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #242529));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #ececee));
  border-color: var(--dsh-line, var(--dsw-alias-border-l1, #363840));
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
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #dfddd7));
  border-radius: 10px;
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-sizing: border-box;
  min-width: 0;
  overflow-wrap: anywhere;
}
body[data-ds-dark-theme] .dsh-wf-chat-card {
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #242529));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #ececee));
  border-color: var(--dsh-line, var(--dsw-alias-border-l1, #363840));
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
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #d8d5ce));
}
.dsh-wf-pill--amber {
  border-color: #d97706;
  background: #fef3c7;
  color: #92400e;
}
body[data-ds-dark-theme] .dsh-wf-pill--amber {
  background: #451a03;
  color: #fbbf24;
  border-color: #d97706;
}
.dsh-wf-pill--blue {
  border-color: #2563eb;
  background: #eff6ff;
  color: #1d4ed8;
}
body[data-ds-dark-theme] .dsh-wf-pill--blue {
  background: #172554;
  color: #93c5fd;
  border-color: #3b82f6;
}
.dsh-wf-pill--green {
  border-color: #16a34a;
  background: #f0fdf4;
  color: #15803d;
}
body[data-ds-dark-theme] .dsh-wf-pill--green {
  background: #052e16;
  color: #86efac;
  border-color: #16a34a;
}
.dsh-wf-pill--red {
  border-color: #dc2626;
  background: #fef2f2;
  color: #b91c1c;
}
body[data-ds-dark-theme] .dsh-wf-pill--red {
  background: #450a0a;
  color: #fca5a5;
  border-color: #dc2626;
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
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  border-radius: 8px;
  padding: 6px;
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f7f6f3));
}
body[data-ds-dark-theme] .dsh-wf-compact-svg-box {
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #1c1d21));
  border-color: var(--dsh-line, var(--dsw-alias-border-l1, #32343c));
}
.dsh-wf-pre {
  margin: 0;
  padding: 8px;
  border-radius: 6px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f7f6f3));
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  overflow-x: auto;
  white-space: pre-wrap;
}
body[data-ds-dark-theme] .dsh-wf-pre {
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #1c1d21));
  border-color: var(--dsh-line, var(--dsw-alias-border-l1, #32343c));
}

/*
 * Flow-layout Composer Dock (conversation.input.dock) container & HITL Approval Card.
 * Positioned in normal flex-column flow DIRECTLY ABOVE InputBar inside upstream
 * composerStack — NEVER uses position: absolute over Composer, 100% opaque solid
 * light/dark background, zero blur filters, zero bleed-through.
 */
.dsh-wf-dock-stack {
  box-sizing: border-box;
  width: calc(100% - var(--dsh-composer-side-clearance, 16px) * 2);
  max-width: var(--dsh-composer-card-max-width, 820px);
  margin: 0 auto 4px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  position: relative;
  z-index: 2;
  flex: none;
}
.dsh-wf-hitl-card {
  box-sizing: border-box;
  width: 100%;
  margin: 0;
  border: 1.5px solid #d97706;
  border-radius: 12px;
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-shadow: 0 4px 16px -4px rgba(24, 24, 20, 0.14);
  min-width: 0;
  overflow-wrap: anywhere;
}
body[data-ds-dark-theme] .dsh-wf-hitl-card {
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #242529));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #ececee));
  border-color: #f59e0b;
  box-shadow: 0 6px 20px -4px rgba(0, 0, 0, 0.45);
}

/* Settings row */
.dsh-wf-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 0;
}

@media (max-width: 1120px) {
  .dsh-wf-lib-pane {
    width: 196px;
  }
  .dsh-wf-inspector {
    width: 260px;
  }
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
  } else {
    styleEl.textContent = WORKFLOW_CSS
  }
  return () => {
    const el = document.getElementById(WORKFLOW_STYLE_ID)
    if (el && el.parentNode) el.parentNode.removeChild(el)
  }
}
