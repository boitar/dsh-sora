/**
 * Restrained macOS-inspired minimalist CSS for `@dsh-mygo/dsh-task-sidebar`.
 *
 * Design principles:
 * - 90%+ pure neutral gray scale derived from DSH `--dsw-alias-*` tokens
 * - 6px flat, non-glowing semantic status dots
 * - Whisper-quiet project tags & hairline 7.5%-8% borders
 * - Hover-only 1.55px fine-stroke action icons
 * - `tabular-nums` for counts & timestamps
 *
 * @module @dsh-mygo/dsh-task-sidebar/client/styles
 */

export const TASK_SIDEBAR_STYLE_ID = 'dsh-mygo-task-sidebar-styles'

export const TASK_SIDEBAR_CSS = `
.dsh-ts-root {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  color: var(--dsw-alias-label-primary, #18181b);
  font-size: 13px;
  line-height: 1.35;
  user-select: none;
  position: relative;
}

.dsh-ts-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  height: 36px;
  padding: 0 8px 0 var(--dsh-sidebar-row-padding, 12px);
  flex-shrink: 0;
}

.dsh-ts-header-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.dsh-ts-title {
  font-size: 12px;
  font-weight: 500;
  letter-spacing: 0.01em;
  color: var(--dsw-alias-label-tertiary, #71717a);
  white-space: nowrap;
}

.dsh-ts-mode-switch {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 5.5%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 7.5%, transparent);
  gap: 1px;
}

.dsh-ts-mode-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #71717a);
  width: 22px;
  height: 20px;
  border-radius: 4.5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
  transition: background-color 120ms ease, color 120ms ease;
}

.dsh-ts-mode-btn:hover {
  color: var(--dsw-alias-label-primary, #18181b);
}

.dsh-ts-mode-btn[aria-checked="true"] {
  background: var(--dsw-alias-bg-base, #ffffff);
  color: var(--dsw-alias-label-primary, #18181b);
  box-shadow: 0 1px 2px color-mix(in srgb, #000000 8%, transparent);
}

.dsh-ts-header-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.dsh-ts-icon-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #71717a);
  width: 24px;
  height: 24px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
  transition: background-color 120ms ease, color 120ms ease, opacity 120ms ease;
}

.dsh-ts-icon-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.1));
  color: var(--dsw-alias-label-primary, #18181b);
}

.dsh-ts-icon-btn:disabled {
  opacity: 0.34;
  cursor: not-allowed;
}

.dsh-ts-icon-btn[data-active="true"] {
  color: var(--dsw-alias-label-primary, #18181b);
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 8%, transparent);
}

.dsh-ts-toolbar-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px 6px 10px;
  flex-shrink: 0;
  position: relative;
}

.dsh-ts-filter-pill {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  max-width: 100%;
  padding: 0 8px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 8%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 3.5%, transparent);
  color: var(--dsw-alias-label-secondary, #52525b);
  font-size: 11.5px;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}

.dsh-ts-filter-pill:hover {
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 6.5%, transparent);
  color: var(--dsw-alias-label-primary, #18181b);
}

.dsh-ts-filter-pill[data-filtered="true"] {
  border-color: color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 20%, transparent);
  color: var(--dsw-alias-label-primary, #18181b);
  font-weight: 500;
}

.dsh-ts-filter-pill-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-ts-filter-clear {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #71717a);
  font-size: 11px;
  cursor: pointer;
  padding: 2px 4px;
  border-radius: 4px;
}

.dsh-ts-filter-clear:hover {
  color: var(--dsw-alias-label-primary, #18181b);
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.1));
}

.dsh-ts-search-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 8px 6px 8px;
  padding: 0 8px;
  height: 30px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-base, #ffffff);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 10%, transparent);
  flex-shrink: 0;
}

.dsh-ts-search-input {
  flex: 1 1 auto;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--dsw-alias-label-primary, #18181b);
  font-size: 12.5px;
  font-family: inherit;
}

.dsh-ts-search-input::placeholder {
  color: var(--dsw-alias-label-tertiary, #71717a);
}

.dsh-ts-readonly-banner {
  margin: 0 10px 6px 10px;
  padding: 5px 8px;
  border-radius: 6px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #52525b);
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 5%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 8%, transparent);
}

.dsh-ts-sync-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin: 0 10px 6px 10px;
  padding: 5px 8px;
  border-radius: 6px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #52525b);
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 5%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 10%, transparent);
}

.dsh-ts-sync-banner[data-sync-phase="error"] {
  color: #b91c1c;
  background: color-mix(in srgb, #dc2626 9%, transparent);
  border-color: color-mix(in srgb, #dc2626 24%, transparent);
}

.dsh-ts-sync-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.dsh-ts-sync-action {
  appearance: none;
  border: 1px solid currentColor;
  border-radius: 4px;
  background: transparent;
  color: inherit;
  font-size: 10.5px;
  font-weight: 500;
  padding: 1px 6px;
  cursor: pointer;
}

.dsh-ts-sync-action:hover {
  background: color-mix(in srgb, currentColor 10%, transparent);
}

.dsh-ts-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 0 6px 12px 6px;
}

.dsh-ts-section {
  margin-bottom: 6px;
}

.dsh-ts-section + .dsh-ts-section {
  border-top: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 7.5%, transparent);
  padding-top: 6px;
}

.dsh-ts-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 3px 6px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 500;
  color: var(--dsw-alias-label-tertiary, #71717a);
  cursor: pointer;
}

.dsh-ts-section-head:hover {
  color: var(--dsw-alias-label-secondary, #52525b);
}

.dsh-ts-section-head-left {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.dsh-ts-count {
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #71717a);
  opacity: 0.85;
}

.dsh-ts-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 30px;
  padding: 4px 6px 4px 8px;
  border-radius: 7px;
  cursor: pointer;
  color: var(--dsw-alias-label-primary, #18181b);
  transition: background-color 100ms ease;
}

.dsh-ts-row:hover,
.dsh-ts-row[data-menu-open="true"] {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.09));
}

.dsh-ts-row[aria-selected="true"] {
  background: var(--dsw-specific-sidebar-nav-item-active, rgba(128, 128, 128, 0.14));
}

.dsh-ts-row[data-muted="true"] {
  color: var(--dsw-alias-label-secondary, #52525b);
}

.dsh-ts-row[data-dragging="true"] {
  opacity: 0.45;
}

.dsh-ts-row[data-drag-over="true"] {
  box-shadow: inset 0 2px 0 var(--dsw-alias-state-business-primary, #2b5ce6);
}

.dsh-ts-leading {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.dsh-ts-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  display: inline-block;
  flex-shrink: 0;
  box-shadow: none;
}

.dsh-ts-dot[data-kind="pending"] {
  background: var(--dsw-alias-state-warn-primary, #d97706);
}

.dsh-ts-dot[data-kind="error"] {
  background: var(--dsw-alias-state-error-primary, #dc2626);
}

.dsh-ts-dot[data-kind="unread"] {
  background: var(--dsw-alias-state-business-primary, #2b5ce6);
}

.dsh-ts-dot[data-kind="running"] {
  background: var(--dsw-alias-state-success-primary, #16a34a);
}

.dsh-ts-dot[data-kind="snoozed"] {
  background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #71717a) 75%, transparent);
}

.dsh-ts-dot[data-kind="idle"] {
  background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #71717a) 35%, transparent);
}

.dsh-ts-dot[data-kind="settled"] {
  background: transparent;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-tertiary, #71717a) 45%, transparent);
}

.dsh-ts-row-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.dsh-ts-row-top {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.dsh-ts-row-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.8px;
  font-weight: 450;
}

.dsh-ts-row[data-attention="true"] .dsh-ts-row-title {
  font-weight: 560;
}

.dsh-ts-row-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #71717a);
}

.dsh-ts-project-tag {
  max-width: 112px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 0 5px;
  height: 16px;
  line-height: 16px;
  border-radius: 4px;
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary, #71717a);
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 4.5%, transparent);
}

.dsh-ts-time {
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #71717a);
  white-space: nowrap;
  flex-shrink: 0;
}

.dsh-ts-snippet {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #71717a);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-ts-snippet mark {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #2b5ce6) 18%, transparent);
  color: var(--dsw-alias-label-primary, #18181b);
  border-radius: 2px;
  padding: 0 1px;
}

.dsh-ts-row-trailing {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}

.dsh-ts-row-actions {
  display: none;
  align-items: center;
  gap: 1px;
  flex-shrink: 0;
}

.dsh-ts-row:hover .dsh-ts-row-actions,
.dsh-ts-row:focus-within .dsh-ts-row-actions,
.dsh-ts-row[data-menu-open="true"] .dsh-ts-row-actions {
  display: inline-flex;
}

.dsh-ts-row:hover .dsh-ts-row-time-default,
.dsh-ts-row[data-menu-open="true"] .dsh-ts-row-time-default {
  display: none;
}

.dsh-ts-row-action-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #71717a);
  width: 22px;
  height: 22px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
}

.dsh-ts-row-action-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 10%, transparent);
  color: var(--dsw-alias-label-primary, #18181b);
}

.dsh-ts-row-action-btn:disabled {
  opacity: 0.3;
  cursor: not-allowed;
}

.dsh-ts-ws-group {
  margin-bottom: 4px;
}

.dsh-ts-ws-header {
  display: flex;
  align-items: center;
  gap: 5px;
  min-height: 28px;
  padding: 3px 6px;
  border-radius: 7px;
  cursor: pointer;
  color: var(--dsw-alias-label-secondary, #52525b);
  font-size: 12px;
  font-weight: 500;
}

.dsh-ts-ws-header:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08));
  color: var(--dsw-alias-label-primary, #18181b);
}

.dsh-ts-ws-header[data-drag-over="true"] {
  box-shadow: inset 0 2px 0 var(--dsw-alias-state-business-primary, #2b5ce6);
}

.dsh-ts-ws-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-ts-ws-actions {
  display: none;
  align-items: center;
  gap: 1px;
}

.dsh-ts-ws-header:hover .dsh-ts-ws-actions {
  display: inline-flex;
}

.dsh-ts-ws-children {
  padding-left: 10px;
}

.dsh-ts-load-more {
  appearance: none;
  width: 100%;
  margin-top: 4px;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 8%, transparent);
  background: transparent;
  color: var(--dsw-alias-label-secondary, #52525b);
  font-size: 11.5px;
  cursor: pointer;
}

.dsh-ts-load-more:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08));
  color: var(--dsw-alias-label-primary, #18181b);
}

.dsh-ts-empty {
  padding: 18px 12px;
  text-align: center;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, #71717a);
}

.dsh-ts-popover {
  position: fixed;
  z-index: 10050;
  min-width: 210px;
  max-width: 270px;
  padding: 5px;
  border-radius: 10px;
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-2, #ffffff));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 11%, transparent);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.16), 0 1px 3px rgba(0, 0, 0, 0.08);
  color: var(--dsw-alias-label-primary, #18181b);
  font-size: 12.5px;
}

.dsh-ts-popover-title {
  padding: 4px 8px 6px 8px;
  font-size: 11px;
  font-weight: 500;
  color: var(--dsw-alias-label-tertiary, #71717a);
}

.dsh-ts-popover-item {
  appearance: none;
  width: 100%;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  padding: 6px 8px;
  border-radius: 6px;
  font-size: 12.5px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  cursor: pointer;
}

.dsh-ts-popover-item:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
}

.dsh-ts-popover-sep {
  height: 1px;
  margin: 4px 4px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 8%, transparent);
}

.dsh-ts-custom-dt {
  display: flex;
  gap: 4px;
  padding: 4px 6px 6px 6px;
}

.dsh-ts-custom-dt input {
  flex: 1 1 auto;
  min-width: 0;
  height: 26px;
  border-radius: 5px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 14%, transparent);
  background: var(--dsw-alias-bg-base, #ffffff);
  color: var(--dsw-alias-label-primary, #18181b);
  font-size: 11.5px;
  padding: 0 5px;
}

.dsh-ts-custom-dt button {
  appearance: none;
  border: 0;
  border-radius: 5px;
  padding: 0 8px;
  height: 26px;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  background: var(--dsw-alias-state-business-primary, #2b5ce6);
  color: #ffffff;
}

.dsh-ts-filter-search {
  width: 100%;
  box-sizing: border-box;
  height: 28px;
  margin-bottom: 4px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 10%, transparent);
  background: var(--dsw-alias-bg-base, #ffffff);
  color: var(--dsw-alias-label-primary, #18181b);
  font-size: 12px;
  outline: none;
}

.dsh-ts-filter-list {
  max-height: 220px;
  overflow-y: auto;
}

.dsh-ts-filter-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 7px;
  border-radius: 6px;
  cursor: pointer;
}

.dsh-ts-filter-row:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.1));
}

.dsh-ts-filter-only {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #71717a);
  font-size: 11px;
  padding: 1px 5px;
  border-radius: 4px;
  cursor: pointer;
  opacity: 0;
  flex-shrink: 0;
}

.dsh-ts-filter-row:hover .dsh-ts-filter-only {
  opacity: 1;
}

.dsh-ts-filter-only:hover {
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 10%, transparent);
  color: var(--dsw-alias-label-primary, #18181b);
}

.dsh-ts-toast {
  position: fixed;
  left: 16px;
  bottom: 16px;
  z-index: 10080;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border-radius: 10px;
  background: var(--dsw-alias-toast-bg, #18181b);
  color: var(--dsw-alias-label-primary-inverted, #ffffff);
  font-size: 12.5px;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.24);
  border: 1px solid color-mix(in srgb, #ffffff 10%, transparent);
  max-width: 340px;
}

.dsh-ts-toast-undo {
  appearance: none;
  border: 0;
  background: color-mix(in srgb, #ffffff 14%, transparent);
  color: inherit;
  padding: 3px 8px;
  border-radius: 5px;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.dsh-ts-toast-undo:hover {
  background: color-mix(in srgb, #ffffff 22%, transparent);
}

.dsh-ts-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 8px 0;
  width: 100%;
  position: relative;
}

.dsh-ts-rail-btn {
  appearance: none;
  position: relative;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #52525b);
  width: 36px;
  height: 36px;
  border-radius: 9px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.dsh-ts-rail-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
  color: var(--dsw-alias-label-primary, #18181b);
}

.dsh-ts-rail-badge {
  position: absolute;
  top: 4px;
  right: 4px;
  min-width: 14px;
  height: 14px;
  padding: 0 3px;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary, #2b5ce6);
  color: #ffffff;
  font-size: 9.5px;
  font-weight: 600;
  line-height: 14px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.dsh-ts-rail-flyout {
  position: fixed;
  left: 60px;
  top: 48px;
  width: 300px;
  max-height: 70vh;
  z-index: 10060;
  display: flex;
  flex-direction: column;
  border-radius: 12px;
  padding: 8px;
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-2, #ffffff));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary, #18181b) 11%, transparent);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.22);
}

.dsh-ts-ext-slot {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

@media (prefers-reduced-motion: reduce) {
  .dsh-ts-mode-btn,
  .dsh-ts-icon-btn,
  .dsh-ts-filter-pill,
  .dsh-ts-row {
    transition: none;
  }
}
`
