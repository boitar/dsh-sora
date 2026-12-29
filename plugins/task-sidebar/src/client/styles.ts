/**
 * Restrained macOS-inspired minimalist CSS for `@dsh-sora/dsh-task-sidebar`.
 *
 * Wave 3 + Option B (T3 × Kettu) upgrades:
 * - Dual alignment lines (left 12px / text 20px), fixed 44px Mode B & dock cards,
 *   solid pre-mixed `--dsh-side-hair` dividers, integer typography, and 3-step
 *   weights (`400/500/600`) across all states.
 * - T3 two-tier attention hierarchy: quiet/idle/working rows recede softly to
 *   `--dsh-fg-2` / `400`, selected rows lift to `--dsh-fg` / `500`, and
 *   pending/error/unread/woke rows lift to `--dsh-fg` / `600`.
 * - Single right-side status/time slot reused cleanly in-place for hover/focus-visible
 *   actions and `Alt` 1–9 jump keycaps — title width never jumps on hover.
 * - Transparent expanded sink dock triggers, borderless project tags & filter chips,
 *   and Kettu restrained solid-border + soft-shadow overlays (zero backdrop-filter).
 *
 * @module @dsh-sora/dsh-task-sidebar/client/styles
 */

export const TASK_SIDEBAR_STYLE_ID = 'dsh-sora-task-sidebar-styles'

export const TASK_SIDEBAR_CSS = `
.dsh-ts-root {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  box-sizing: border-box;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 13px;
  line-height: 1.35;
  user-select: none;
  position: relative;
}

.dsh-ts-root *,
.dsh-ts-root *::before,
.dsh-ts-root *::after {
  box-sizing: border-box;
}

.dsh-ts-tabular {
  font-variant-numeric: tabular-nums;
}

.dsh-ts-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  height: 32px;
  padding: 0 4px 0 var(--dsh-sidebar-row-padding, 12px);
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
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  white-space: nowrap;
}

.dsh-ts-mode-switch {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 8px;
  background: var(--dsh-seg-track, var(--dsh-pill-bg, #edece8));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  gap: 1px;
}

.dsh-ts-mode-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  width: 22px;
  height: 20px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, color var(--dsh-dur-fast, 100ms) ease;
}

.dsh-ts-mode-btn:hover {
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-ts-mode-btn[aria-checked="true"] {
  background: var(--dsh-seg-thumb, var(--dsh-raised, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  box-shadow: var(--dsh-shadow-control, 0 1px 2px rgba(24, 24, 20, 0.06));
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
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  width: 24px;
  height: 24px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, color var(--dsh-dur-fast, 100ms) ease, opacity var(--dsh-dur-fast, 100ms) ease;
}

.dsh-ts-icon-btn:hover:not(:disabled) {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-ts-icon-btn:disabled {
  opacity: 0.34;
  cursor: not-allowed;
}

.dsh-ts-icon-btn[data-active="true"] {
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  background: var(--dsh-active, var(--dsw-alias-interactive-bg-active, #e2e1dc));
}

.dsh-ts-toolbar-sub {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 0 8px 4px 8px;
  flex-shrink: 0;
  position: relative;
}

.dsh-ts-toolbar-sub-left {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex: 1 1 auto;
}

.dsh-ts-filter-pill {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  max-width: 100%;
  padding: 0 8px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: var(--dsh-chip-bg, var(--dsh-sunken, #e7e6e2));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-size: 12px;
  font-weight: 400;
  cursor: pointer;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, border-color var(--dsh-dur-fast, 100ms) ease, color var(--dsh-dur-fast, 100ms) ease;
}

.dsh-ts-filter-pill:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-ts-filter-pill[data-filtered="true"] {
  background: var(--dsh-active, var(--dsw-alias-interactive-bg-active, #e2e1dc));
  border-color: transparent;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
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
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  font-size: 11px;
  font-weight: 400;
  cursor: pointer;
  padding: 2px 4px;
  border-radius: 4px;
  flex-shrink: 0;
}

.dsh-ts-filter-clear:hover {
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
}

.dsh-ts-sort-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  height: 24px;
  padding: 0 7px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 12px;
  font-weight: 400;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, color var(--dsh-dur-fast, 100ms) ease;
}

.dsh-ts-sort-btn:hover:not(:disabled) {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-ts-sort-btn:disabled {
  opacity: 0.36;
  cursor: not-allowed;
}

.dsh-ts-sort-btn[data-sort-direction="asc"],
.dsh-ts-sort-btn[data-ws-sort-direction="asc"] {
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
}

.dsh-ts-toolbar-sub-right {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.dsh-ts-search-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 8px 6px 8px;
  padding: 0 8px;
  height: 30px;
  border-radius: 8px;
  background: var(--dsh-raised, var(--dsw-alias-bg-base, #ffffff));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  flex-shrink: 0;
}

.dsh-ts-search-input {
  flex: 1 1 auto;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 13px;
  font-family: inherit;
}

.dsh-ts-search-input::placeholder {
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}

.dsh-ts-readonly-banner {
  margin: 0 8px 6px 8px;
  padding: 5px 8px;
  border-radius: 6px;
  font-size: 11px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
}

.dsh-ts-sync-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin: 0 8px 6px 8px;
  padding: 5px 8px;
  border-radius: 6px;
  font-size: 11px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
}

.dsh-ts-sync-banner[data-sync-phase="error"] {
  color: var(--dsh-danger, var(--dsw-alias-state-error-primary, #c0392f));
  background: var(--dsh-danger-soft, #f9e6e4);
  border-color: color-mix(in srgb, var(--dsh-danger, #c0392f) 28%, transparent);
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
  font-size: 11px;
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
  padding: 4px 4px 8px 4px;
}

/* T3 bottom fixed 3-row sink dock (Working / Snoozed / Settled) */
.dsh-ts-dock {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 5px 4px 6px 4px;
  border-top: 1px solid var(--dsh-side-hair, var(--dsh-line, #e3e2df));
  background: var(--dsh-side, var(--dsw-specific-sidebar-fill, transparent));
}

.dsh-ts-dock-group {
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.dsh-ts-dock-trigger {
  appearance: none;
  width: 100%;
  min-height: 30px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 4px 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, color var(--dsh-dur-fast, 100ms) ease;
}

.dsh-ts-dock-trigger:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-ts-dock-trigger:focus-visible {
  outline: 1.5px solid var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  outline-offset: -1.5px;
}

.dsh-ts-dock-trigger[aria-expanded="true"] {
  background: transparent;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-ts-dock-trigger[aria-expanded="true"]:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
}

.dsh-ts-dock-trigger[data-empty="true"] {
  opacity: 1;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}

.dsh-ts-dock-trigger[data-empty="true"]:hover {
  opacity: 1;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}

.dsh-ts-dock-trigger-left {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.dsh-ts-dock-list {
  max-height: 232px;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  padding: 2px 0 4px 0;
}

.dsh-ts-section {
  margin-bottom: 6px;
}

.dsh-ts-section + .dsh-ts-section {
  border-top: 1px solid var(--dsh-side-hair, var(--dsh-line, #e3e2df));
  padding-top: 6px;
}

.dsh-ts-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  height: 20px;
  padding: 3px 8px;
  margin-bottom: 2px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 500;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  cursor: pointer;
}

.dsh-ts-section-head:hover {
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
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
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  opacity: 1;
}

.dsh-ts-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 4px 8px;
  border-radius: 8px;
  cursor: pointer;
  --dsh-ts-row-bg: var(--dsh-side, var(--dsw-specific-sidebar-fill, #f3f2ef));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  transition: background-color var(--dsh-dur-fast, 100ms) ease, opacity var(--dsh-dur-base, 140ms) ease;
}

.dsh-ts-root[data-view-mode="status"] .dsh-ts-list .dsh-ts-row,
.dsh-ts-dock-list .dsh-ts-row {
  height: 44px;
  min-height: 44px;
}

.dsh-ts-row:hover,
.dsh-ts-row[data-menu-open="true"] {
  --dsh-ts-row-bg: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover-solid, #eae9e5));
  background: var(--dsh-ts-row-bg);
}

.dsh-ts-row:focus-visible {
  outline: 1.5px solid var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  outline-offset: -1.5px;
}

.dsh-ts-row[aria-selected="true"],
.dsh-ts-row[aria-selected="true"]:hover,
.dsh-ts-row[aria-selected="true"][data-menu-open="true"] {
  --dsh-ts-row-bg: var(--dsh-active, var(--dsw-specific-sidebar-nav-item-active, #e2e1dc));
  background: var(--dsh-ts-row-bg);
}

.dsh-ts-row-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.dsh-ts-row-top {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

/* T3 two-tier attention hierarchy: quiet rows softly recede; selected / attention lift naturally */
.dsh-ts-row-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  line-height: 18px;
  font-weight: 400;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}

.dsh-ts-row:hover .dsh-ts-row-title {
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-ts-row[data-recede="true"] .dsh-ts-row-title {
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-weight: 400;
}

.dsh-ts-row[data-recede="true"]:hover .dsh-ts-row-title {
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-ts-row[data-working="true"] {
  opacity: 1;
}

.dsh-ts-row[data-working="true"] .dsh-ts-row-title {
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-weight: 400;
}

.dsh-ts-row[data-working="true"]:hover .dsh-ts-row-title,
.dsh-ts-row[data-working="true"][aria-selected="true"] .dsh-ts-row-title {
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-ts-row[data-muted="true"] .dsh-ts-row-title {
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  font-weight: 400;
}

.dsh-ts-row[aria-selected="true"] .dsh-ts-row-title {
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-weight: 500;
}

.dsh-ts-row[data-attention="true"] .dsh-ts-row-title {
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-weight: 600;
}

.dsh-ts-row[data-sweep-selected="true"] {
  background: var(--dsh-accent-soft, #e9eefb);
  box-shadow: inset 2px 0 0 var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
}

.dsh-ts-row[data-dragging="true"] {
  opacity: 0.45;
}

.dsh-ts-row[data-drag-over="true"] {
  box-shadow: inset 0 2px 0 var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
}

.dsh-ts-pin-micro {
  appearance: none;
  border: 0;
  background: transparent;
  padding: 0;
  width: 14px;
  height: 14px;
  border-radius: 4px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  opacity: 0.72;
  cursor: pointer;
}

.dsh-ts-pin-micro:hover {
  opacity: 1;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  background: var(--dsh-active, var(--dsw-alias-interactive-bg-active, #e2e1dc));
}

.dsh-ts-rename-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 22px;
  padding: 0 6px;
  border-radius: 4px;
  border: 1px solid var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  background: var(--dsh-raised, var(--dsw-alias-bg-base, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 13px;
  font-family: inherit;
  outline: none;
}

.dsh-ts-row-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  font-size: 11px;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}

.dsh-ts-project-tag {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 110px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 0;
  height: 16px;
  line-height: 16px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 400;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  background: transparent;
}

.dsh-ts-git-meta {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  white-space: nowrap;
}

.dsh-ts-wt-badge {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  height: 15px;
  line-height: 13px;
  padding: 0 4px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
  background: #ccfbf1;
  color: #0f766e;
  border: 1px solid #5eead4;
  box-sizing: border-box;
}

body[data-ds-dark-theme] .dsh-ts-wt-badge {
  background: #115e59;
  color: #99f6e4;
  border-color: #14b8a6;
}

.dsh-ts-branch-tag {
  display: inline-block;
  flex: 0 1 auto;
  min-width: 0;
  max-width: 108px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  height: 15px;
  line-height: 13px;
  padding: 0 4px;
  border-radius: 4px;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  font-size: 10px;
  font-weight: 500;
  background: var(--dsh-sunken, #ebeae6);
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  border: 1px solid var(--dsh-line, #e0ded8);
  box-sizing: border-box;
}

body[data-ds-dark-theme] .dsh-ts-branch-tag {
  background: #1f2025;
  color: #b8b8be;
  border-color: #363840;
}

.dsh-ts-branch-tag[data-worktree="true"] {
  background: #f0fdfa;
  color: #0f766e;
  border-color: #99f6e4;
}

body[data-ds-dark-theme] .dsh-ts-branch-tag[data-worktree="true"] {
  background: #042f2e;
  color: #99f6e4;
  border-color: #14b8a6;
}

.dsh-ts-snippet {
  font-size: 11px;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-ts-snippet mark {
  background: var(--dsh-accent-soft, #e9eefb);
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  border-radius: 4px;
  padding: 0 2px;
}

/* Right-side single-slot container: actions overlay in-place so title NEVER jitters */
.dsh-ts-row-trailing {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  flex-shrink: 0;
  min-height: 22px;
}

.dsh-ts-row-slot-default {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  transition: opacity var(--dsh-dur-fast, 100ms) ease;
}

.dsh-ts-time {
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  white-space: nowrap;
  flex-shrink: 0;
}

.dsh-ts-status-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.dsh-ts-status-chip[data-tone="warn"] {
  color: var(--dsh-warn, var(--dsw-alias-state-warn-primary, #9a5b07));
}

.dsh-ts-status-chip[data-tone="error"] {
  color: var(--dsh-danger, var(--dsw-alias-state-error-primary, #c0392f));
}

.dsh-ts-status-chip[data-tone="accent"] {
  color: var(--dsh-accent-text, var(--dsh-accent, #2f5bd8));
}

.dsh-ts-status-chip[data-tone="running"] {
  color: var(--dsh-ok, var(--dsw-alias-state-success-primary, #2f7d4f));
  font-weight: 500;
}

.dsh-ts-row-actions-overlay {
  position: absolute;
  right: 0;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  gap: 1px;
  padding-left: 14px;
  border-radius: 6px;
  background: linear-gradient(
    90deg,
    transparent 0%,
    var(--dsh-ts-row-bg) 24%
  );
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--dsh-dur-fast, 100ms) ease;
}

.dsh-ts-row:hover .dsh-ts-row-actions-overlay,
.dsh-ts-row:focus-visible .dsh-ts-row-actions-overlay,
.dsh-ts-row[data-menu-open="true"] .dsh-ts-row-actions-overlay,
.dsh-ts-row:has(.dsh-ts-row-action-btn:focus-visible) .dsh-ts-row-actions-overlay {
  opacity: 1;
  pointer-events: auto;
}

.dsh-ts-row:hover .dsh-ts-row-slot-default,
.dsh-ts-row:focus-visible .dsh-ts-row-slot-default,
.dsh-ts-row[data-menu-open="true"] .dsh-ts-row-slot-default,
.dsh-ts-row:has(.dsh-ts-row-action-btn:focus-visible) .dsh-ts-row-slot-default {
  opacity: 0;
}

.dsh-ts-row[data-alt-keycap="true"] .dsh-ts-row-slot-default,
.dsh-ts-row[data-alt-keycap="true"] .dsh-ts-row-actions-overlay {
  opacity: 0;
  pointer-events: none;
}

.dsh-ts-keycap {
  position: absolute;
  right: 2px;
  top: 50%;
  transform: translateY(-50%);
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid var(--dsh-line-2, var(--dsw-alias-border-l3, #d4d2cc));
  background: var(--dsh-raised, var(--dsw-alias-bg-base, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  box-shadow: var(--dsh-shadow-control, 0 1px 2px rgba(24, 24, 20, 0.05));
  font-size: 11px;
  font-weight: 600;
  line-height: 16px;
  text-align: center;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
}

.dsh-ts-row-action-btn,
.dsh-ts-row-actions-overlay button[data-context-menu-trigger],
.dsh-ts-ws-actions button[data-context-menu-trigger] {
  appearance: none;
  -webkit-appearance: none;
  border: 0;
  background: transparent;
  box-shadow: none;
  outline: none;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  width: 22px;
  height: 22px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
  touch-action: none;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, color var(--dsh-dur-fast, 100ms) ease;
}

.dsh-ts-row-action-btn:hover:not(:disabled),
.dsh-ts-row-actions-overlay button[data-context-menu-trigger]:hover:not(:disabled),
.dsh-ts-ws-actions button[data-context-menu-trigger]:hover:not(:disabled) {
  border: 0;
  box-shadow: none;
  background: var(--dsh-active, var(--dsw-alias-interactive-bg-active, #e2e1dc));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-ts-row-action-btn:focus-visible,
.dsh-ts-row-actions-overlay button[data-context-menu-trigger]:focus-visible,
.dsh-ts-ws-actions button[data-context-menu-trigger]:focus-visible {
  outline: 2px solid var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  outline-offset: -1px;
}

.dsh-ts-row-action-btn[data-pinned="true"] {
  color: var(--dsh-accent-text, var(--dsh-accent, #2f5bd8));
}

.dsh-ts-row-action-btn:disabled,
.dsh-ts-row-actions-overlay button[data-context-menu-trigger]:disabled,
.dsh-ts-ws-actions button[data-context-menu-trigger]:disabled {
  opacity: 0.3;
  cursor: not-allowed;
}

.dsh-ts-ws-group {
  margin-bottom: 4px;
}

.dsh-ts-ws-header {
  position: relative;
  display: flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  min-height: 30px;
  padding: 0 8px;
  border-radius: 8px;
  cursor: pointer;
  --dsh-ts-ws-bg: var(--dsh-side, var(--dsw-specific-sidebar-fill, #f3f2ef));
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  font-size: 12px;
  font-weight: 500;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, color var(--dsh-dur-fast, 100ms) ease;
}

.dsh-ts-ws-header:hover,
.dsh-ts-ws-header[data-menu-open="true"],
.dsh-ts-ws-header:focus-within {
  --dsh-ts-ws-bg: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover-solid, #eae9e5));
  background: var(--dsh-ts-ws-bg);
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-ts-ws-header > .dsh-ts-count {
  flex-shrink: 0;
  transition: opacity var(--dsh-dur-fast, 100ms) ease;
}

.dsh-ts-ws-header:hover > .dsh-ts-count,
.dsh-ts-ws-header[data-menu-open="true"] > .dsh-ts-count,
.dsh-ts-ws-header:focus-within > .dsh-ts-count,
.dsh-ts-ws-header:has(button:focus-visible) > .dsh-ts-count {
  opacity: 0;
  pointer-events: none;
}

.dsh-ts-ws-header[data-drag-over="true"] {
  box-shadow: inset 0 2px 0 var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
}

.dsh-ts-ws-title-group {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 1 1 auto;
  min-width: 0;
}

.dsh-ts-ws-name {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-ts-ws-extra-badge {
  appearance: none;
  -webkit-appearance: none;
  flex-shrink: 0;
  height: 16px;
  padding: 0 5px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--dsh-accent, #2f5bd8) 28%, transparent);
  background: var(--dsh-accent-soft, #e9eefb);
  color: var(--dsh-accent-text, var(--dsh-accent, #2f5bd8));
  font-size: 11px;
  font-weight: 600;
  line-height: 14px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, border-color var(--dsh-dur-fast, 100ms) ease;
}

.dsh-ts-ws-extra-badge:hover {
  border-color: color-mix(in srgb, var(--dsh-accent, #2f5bd8) 48%, transparent);
}

.dsh-ts-ws-extra-badge:focus-visible {
  outline: 2px solid var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  outline-offset: 1px;
}

.dsh-ts-ws-actions {
  position: absolute;
  right: 4px;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  gap: 1px;
  height: 24px;
  padding-left: 16px;
  border-radius: 6px;
  background: linear-gradient(
    90deg,
    transparent 0%,
    var(--dsh-ts-ws-bg) 24%
  );
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--dsh-dur-fast, 100ms) ease;
}

.dsh-ts-ws-actions > button,
.dsh-ts-ws-actions .dsh-ts-row-action-btn,
.dsh-ts-ws-actions button[data-context-menu-trigger] {
  width: 22px;
  height: 22px;
  max-height: 24px;
  flex-shrink: 0;
}

.dsh-ts-ws-header:hover .dsh-ts-ws-actions,
.dsh-ts-ws-header[data-menu-open="true"] .dsh-ts-ws-actions,
.dsh-ts-ws-header:focus-within .dsh-ts-ws-actions,
.dsh-ts-ws-header:has(button:focus-visible) .dsh-ts-ws-actions {
  opacity: 1;
  pointer-events: auto;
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
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: transparent;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-size: 12px;
  font-weight: 400;
  cursor: pointer;
}

.dsh-ts-load-more:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-ts-empty {
  padding: 18px 12px;
  text-align: center;
  font-size: 12px;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}

.dsh-ts-popover {
  position: fixed;
  z-index: 10050;
  min-width: 210px;
  max-width: 270px;
  padding: 6px;
  border-radius: 12px;
  background: var(--dsh-raised, var(--dsw-specific-menu, #ffffff));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  box-shadow: var(--dsh-shadow-popover, 0 0 0 1px #e6e4df, 0 6px 16px -6px rgba(24, 24, 20, 0.2));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 13px;
}

.dsh-ts-popover-title {
  padding: 4px 8px 6px 8px;
  font-size: 11px;
  font-weight: 500;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}

.dsh-ts-popover-item {
  appearance: none;
  width: 100%;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  padding: 6px 8px;
  border-radius: 8px;
  font-size: 13px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  cursor: pointer;
}

.dsh-ts-popover-item:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
}

.dsh-ts-popover-sep {
  height: 1px;
  margin: 4px 4px;
  background: var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
}

.dsh-ts-custom-dt {
  display: flex;
  gap: 4px;
  padding: 4px 6px 6px 6px;
}

.dsh-ts-custom-dt input {
  flex: 1 1 auto;
  min-width: 0;
  height: 28px;
  border-radius: 6px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-base, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 12px;
  padding: 0 6px;
}

.dsh-ts-custom-dt button {
  appearance: none;
  border: 0;
  border-radius: 6px;
  padding: 0 8px;
  height: 28px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  background: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  color: var(--dsh-accent-fg, var(--dsw-alias-label-on-color, #ffffff));
}

.dsh-ts-filter-search {
  width: 100%;
  box-sizing: border-box;
  height: 28px;
  margin-bottom: 4px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-base, #f5f4f1));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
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
  padding: 5px 8px;
  border-radius: 8px;
  cursor: pointer;
}

.dsh-ts-filter-row:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
}

.dsh-ts-filter-only {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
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
  background: var(--dsh-active, var(--dsw-alias-interactive-bg-active, #e2e1dc));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

/* Inline footer slot (sweep hint / aggregated 5s undo bar — never occludes list rows) */
.dsh-ts-footer-bar {
  position: relative;
  flex-shrink: 0;
  margin: 4px 8px 6px 8px;
  padding: 6px 9px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  overflow: hidden;
}

.dsh-ts-footer-bar[data-kind="sweep"] {
  color: var(--dsh-accent-text, var(--dsh-accent, #2f5bd8));
  background: var(--dsh-accent-soft, #e9eefb);
  border-color: color-mix(in srgb, var(--dsh-accent, #2f5bd8) 28%, transparent);
}

.dsh-ts-footer-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-ts-footer-undo-btn {
  appearance: none;
  border: 1px solid var(--dsh-line-2, var(--dsw-alias-border-l3, #d4d2cc));
  background: var(--dsh-raised, var(--dsw-alias-bg-base, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}

.dsh-ts-footer-undo-btn:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
}

.dsh-ts-footer-progress {
  position: absolute;
  left: 0;
  bottom: 0;
  height: 2px;
  width: 100%;
  background: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  transform-origin: left center;
  animation: dsh-ts-undo-countdown 5s linear forwards;
}

@keyframes dsh-ts-undo-countdown {
  from { transform: scaleX(1); }
  to { transform: scaleX(0); }
}

/* 350ms delayed portaled hover detail card */
.dsh-ts-hover-card {
  position: fixed;
  z-index: 10075;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--dsh-raised, var(--dsw-specific-menu, #ffffff));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  box-shadow: var(--dsh-shadow-popover, 0 0 0 1px #e6e4df, 0 6px 16px -6px rgba(24, 24, 20, 0.2));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 12px;
  line-height: 1.4;
  pointer-events: none;
  box-sizing: border-box;
}

.dsh-ts-hover-card-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  margin-bottom: 8px;
  word-break: break-word;
}

.dsh-ts-hover-card-grid {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dsh-ts-hover-card-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
}

.dsh-ts-hover-card-label {
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  flex-shrink: 0;
}

.dsh-ts-hover-card-value {
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  text-align: right;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-ts-hover-card-value[data-error="true"] {
  color: var(--dsh-danger, var(--dsw-alias-state-error-primary, #c0392f));
  font-weight: 500;
}

.dsh-ts-hover-card-path {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
}

.dsh-ts-hover-card-branch {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  font-size: 11px;
}

.dsh-ts-hover-card-branch[data-worktree="true"] {
  color: #0f766e;
  font-weight: 600;
}

body[data-ds-dark-theme] .dsh-ts-hover-card-branch[data-worktree="true"] {
  color: #5eead4;
}

.dsh-ts-hover-card-error {
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px solid color-mix(in srgb, var(--dsh-danger, #c0392f) 24%, transparent);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.dsh-ts-hover-card-error-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--dsh-danger, var(--dsw-alias-state-error-primary, #c0392f));
}

.dsh-ts-hover-card-error-text {
  font-size: 11px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  word-break: break-word;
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
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  width: 36px;
  height: 36px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.dsh-ts-rail-btn:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-ts-rail-badge {
  position: absolute;
  top: 4px;
  right: 4px;
  min-width: 14px;
  height: 14px;
  padding: 0 3px;
  border-radius: 999px;
  background: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  color: var(--dsh-accent-fg, var(--dsw-alias-label-on-color, #ffffff));
  font-size: 11px;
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
  background: var(--dsh-raised, var(--dsw-specific-menu, #ffffff));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  box-shadow: var(--dsh-shadow-popover, 0 0 0 1px #e6e4df, 0 6px 16px -6px rgba(24, 24, 20, 0.2));
}

.dsh-ts-ext-slot {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

/* Kettu + T3 centered Cmd/Ctrl+K Command Search overlay */
.dsh-cmd-scrim {
  position: fixed;
  inset: 0;
  z-index: 10090;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: min(12vh, 92px) 16px 24px 16px;
  background: var(--dsw-alias-bg-mask-1, rgba(24, 24, 20, 0.28));
  box-sizing: border-box;
}

.dsh-cmd-dialog {
  width: min(620px, 92vw);
  max-height: min(74vh, 620px);
  display: flex;
  flex-direction: column;
  border-radius: 16px;
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  border: 1px solid var(--dsh-line-2, var(--dsw-alias-border-l3, #d4d2cc));
  box-shadow: var(--dsh-shadow-modal, var(--dsw-elevation-prominent, 0 0 0 1px #d4d2cc, 0 10px 20px rgba(24, 24, 20, 0.12)));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  overflow: hidden;
  box-sizing: border-box;
  font-size: 13px;
  line-height: 1.4;
}

.dsh-cmd-dialog *,
.dsh-cmd-dialog *::before,
.dsh-cmd-dialog *::after {
  box-sizing: border-box;
}

.dsh-cmd-input-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 48px;
  padding: 0 14px;
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  flex-shrink: 0;
}

.dsh-cmd-input-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  flex-shrink: 0;
}

.dsh-cmd-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 44px;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 14px;
  font-family: inherit;
}

.dsh-cmd-input::placeholder {
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}

.dsh-cmd-clear-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  width: 24px;
  height: 24px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, color var(--dsh-dur-fast, 100ms) ease;
}

.dsh-cmd-clear-btn:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-cmd-scopes {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  overflow-x: auto;
  flex-shrink: 0;
}

.dsh-cmd-scope-pill {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: transparent;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, border-color var(--dsh-dur-fast, 100ms) ease, color var(--dsh-dur-fast, 100ms) ease;
}

.dsh-cmd-scope-pill:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-cmd-scope-pill[data-active="true"] {
  background: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  border-color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  color: var(--dsh-bg, var(--dsw-alias-bg-base, #fbfbf9));
}

.dsh-cmd-scope-count {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  opacity: 0.85;
}

.dsh-cmd-body {
  flex: 1 1 auto;
  min-height: 120px;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  padding: 8px 8px 10px 8px;
}

.dsh-cmd-group {
  margin-bottom: 8px;
}

.dsh-cmd-group:last-child {
  margin-bottom: 0;
}

.dsh-cmd-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 10px;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}

.dsh-cmd-group-count {
  font-variant-numeric: tabular-nums;
}

.dsh-cmd-item {
  appearance: none;
  width: 100%;
  border: 0;
  background: transparent;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  text-align: left;
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 44px;
  padding: 7px 10px;
  border-radius: 8px;
  cursor: pointer;
  transition: background-color var(--dsh-dur-fast, 100ms) ease;
}

.dsh-cmd-item:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
}

.dsh-cmd-item[data-cmd-selected="true"] {
  background: var(--dsh-active, var(--dsw-alias-interactive-bg-active, #e2e1dc));
}

.dsh-cmd-item--viewall {
  min-height: 32px;
  justify-content: space-between;
  padding: 5px 12px;
  font-size: 12px;
  font-weight: 500;
  color: var(--dsh-accent-text, var(--dsh-accent, #2f5bd8));
}

.dsh-cmd-item-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 6px;
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  flex-shrink: 0;
}

.dsh-cmd-item[data-cmd-selected="true"] .dsh-cmd-item-icon {
  color: var(--dsh-accent-text, var(--dsh-accent, #2f5bd8));
}

.dsh-cmd-item-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.dsh-cmd-item-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.dsh-cmd-item-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-cmd-item-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-cmd-mono {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  font-size: 11px;
}

.dsh-cmd-snippet {
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  word-break: break-word;
}

.dsh-cmd-tag {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  height: 18px;
  border-radius: 4px;
  font-size: 11px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  flex-shrink: 0;
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-cmd-status {
  font-size: 11px;
  font-weight: 500;
  flex-shrink: 0;
}

.dsh-cmd-status[data-tone="warn"] {
  color: var(--dsh-warn, var(--dsw-alias-state-warn-primary, #9a5b07));
}

.dsh-cmd-status[data-tone="error"] {
  color: var(--dsh-danger, var(--dsw-alias-state-error-primary, #c0392f));
}

.dsh-cmd-status[data-tone="running"] {
  color: var(--dsh-ok, var(--dsw-alias-state-success-primary, #2f7d4f));
}

.dsh-cmd-status[data-tone="accent"] {
  color: var(--dsh-accent-text, var(--dsh-accent, #2f5bd8));
}

.dsh-cmd-status[data-tone="muted"] {
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}

.dsh-cmd-item-trailing {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.dsh-cmd-time {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  white-space: nowrap;
}

.dsh-cmd-mark {
  background: var(--dsh-accent-soft, #e9eefb);
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  border-radius: 4px;
  padding: 0 2px;
  font-weight: 600;
}

.dsh-cmd-kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid var(--dsh-line-2, var(--dsw-alias-border-l3, #d4d2cc));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  font-size: 11px;
  line-height: 1;
  flex-shrink: 0;
}

.dsh-cmd-status-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin: 6px 8px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-size: 12px;
}

.dsh-cmd-status-box--error {
  color: var(--dsh-danger, var(--dsw-alias-state-error-primary, #c0392f));
  border-color: color-mix(in srgb, var(--dsh-danger, #c0392f) 30%, transparent);
  background: var(--dsh-danger-soft, #f9e6e4);
}

.dsh-cmd-retry-btn {
  appearance: none;
  border: 1px solid currentColor;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  padding: 3px 10px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  flex-shrink: 0;
}

.dsh-cmd-retry-btn:hover {
  background: color-mix(in srgb, currentColor 10%, transparent);
}

.dsh-cmd-empty {
  padding: 28px 16px;
  text-align: center;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  font-size: 13px;
}

.dsh-cmd-footer {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
  padding: 8px 14px;
  border-top: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-side, var(--dsw-alias-bg-layer-1, #f3f2ef));
  font-size: 11px;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  flex-shrink: 0;
}

.dsh-cmd-footer-hint {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

/* Additional Folders Modal (themed across all 10 light/dark skins & motion=off) */
.dsh-ad-scrim {
  position: fixed;
  inset: 0;
  z-index: 10095;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px 16px;
  background: var(--dsw-alias-bg-mask-1, rgba(24, 24, 20, 0.28));
  box-sizing: border-box;
}

.dsh-ad-dialog {
  width: min(520px, 92vw);
  max-height: min(76vh, 560px);
  display: flex;
  flex-direction: column;
  border-radius: 16px;
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff));
  border: 1px solid var(--dsh-line-2, var(--dsw-alias-border-l3, #d4d2cc));
  box-shadow: var(--dsh-shadow-modal, var(--dsw-elevation-prominent, 0 0 0 1px #d4d2cc, 0 10px 20px rgba(24, 24, 20, 0.12)));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  overflow: hidden;
  box-sizing: border-box;
  font-size: 13px;
  line-height: 1.45;
}

.dsh-ad-dialog *,
.dsh-ad-dialog *::before,
.dsh-ad-dialog *::after {
  box-sizing: border-box;
}

.dsh-ad-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px 12px 16px;
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
}

.dsh-ad-header-titles {
  min-width: 0;
  flex: 1 1 auto;
}

.dsh-ad-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-ad-subtitle {
  margin-top: 2px;
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-ad-close-btn {
  appearance: none;
  -webkit-appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, color var(--dsh-dur-fast, 100ms) ease;
}

.dsh-ad-close-btn:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-ad-body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.dsh-ad-primary-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
}

.dsh-ad-primary-tag {
  flex-shrink: 0;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  background: var(--dsh-accent-soft, #e9eefb);
  color: var(--dsh-accent-text, var(--dsh-accent, #2f5bd8));
}

.dsh-ad-path {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  font-size: 12px;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}

.dsh-ad-section-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}

.dsh-ad-empty {
  padding: 14px 12px;
  text-align: center;
  border-radius: 8px;
  border: 1px dashed var(--dsh-line-2, var(--dsw-alias-border-l3, #d4d2cc));
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  font-size: 12px;
}

.dsh-ad-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dsh-ad-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-bg, var(--dsw-alias-bg-base, transparent));
}

.dsh-ad-remove-btn {
  appearance: none;
  -webkit-appearance: none;
  flex-shrink: 0;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, transparent);
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-size: 12px;
  font-weight: 500;
  padding: 3px 9px;
  border-radius: 6px;
  cursor: pointer;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, color var(--dsh-dur-fast, 100ms) ease, border-color var(--dsh-dur-fast, 100ms) ease;
}

.dsh-ad-remove-btn:hover:not(:disabled) {
  color: var(--dsh-danger, var(--dsw-alias-state-error-primary, #c0392f));
  border-color: color-mix(in srgb, var(--dsh-danger, #c0392f) 40%, transparent);
  background: var(--dsh-danger-soft, #f9e6e4);
}

.dsh-ad-remove-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.dsh-ad-controls {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 2px;
}

.dsh-ad-pick-btn {
  appearance: none;
  -webkit-appearance: none;
  align-self: flex-start;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, border-color var(--dsh-dur-fast, 100ms) ease;
}

.dsh-ad-pick-btn:hover:not(:disabled) {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
}

.dsh-ad-pick-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.dsh-ad-form {
  display: flex;
  align-items: center;
  gap: 6px;
}

.dsh-ad-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 30px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-bg, var(--dsw-alias-bg-base, #fbfbf9));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 12px;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  outline: none;
}

.dsh-ad-input:focus {
  border-color: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
}

.dsh-ad-add-btn {
  appearance: none;
  -webkit-appearance: none;
  flex-shrink: 0;
  height: 30px;
  padding: 0 14px;
  border-radius: 8px;
  border: 0;
  background: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  color: var(--dsh-accent-fg, var(--dsw-alias-label-on-color, #ffffff));
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: opacity var(--dsh-dur-fast, 100ms) ease;
}

.dsh-ad-add-btn:hover:not(:disabled) {
  opacity: 0.92;
}

.dsh-ad-add-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.dsh-ad-error {
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  color: var(--dsh-danger, var(--dsw-alias-state-error-primary, #c0392f));
  background: var(--dsh-danger-soft, #f9e6e4);
  border: 1px solid color-mix(in srgb, var(--dsh-danger, #c0392f) 28%, transparent);
}

.dsh-ad-footer {
  padding: 10px 16px;
  border-top: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-side, var(--dsw-alias-bg-layer-1, #f3f2ef));
}

.dsh-ad-note {
  font-size: 12px;
  line-height: 1.45;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}

html[data-motion="off"] .dsh-ts-root,
html[data-motion="off"] .dsh-ts-root *,
html[data-motion="off"] .dsh-ts-popover,
html[data-motion="off"] .dsh-ts-popover *,
html[data-motion="off"] .dsh-ts-hover-card,
html[data-motion="off"] .dsh-ts-rail,
html[data-motion="off"] .dsh-ts-rail *,
html[data-motion="off"] .dsh-cmd-scrim,
html[data-motion="off"] .dsh-cmd-dialog,
html[data-motion="off"] .dsh-cmd-dialog *,
html[data-motion="off"] .dsh-ad-scrim,
html[data-motion="off"] .dsh-ad-dialog,
html[data-motion="off"] .dsh-ad-dialog * {
  transition: none !important;
  animation: none !important;
}

@media (prefers-reduced-motion: reduce) {
  .dsh-ts-mode-btn,
  .dsh-ts-icon-btn,
  .dsh-ts-filter-pill,
  .dsh-ts-sort-btn,
  .dsh-ts-row-action-btn,
  .dsh-ts-row-actions-overlay button[data-context-menu-trigger],
  .dsh-ts-ws-actions button[data-context-menu-trigger],
  .dsh-ts-ws-extra-badge,
  .dsh-ts-dock-trigger,
  .dsh-ts-row,
  .dsh-ts-row-slot-default,
  .dsh-ts-row-actions-overlay,
  .dsh-ts-ws-header,
  .dsh-ts-ws-header > .dsh-ts-count,
  .dsh-ts-ws-actions,
  .dsh-cmd-scope-pill,
  .dsh-cmd-item,
  .dsh-cmd-clear-btn,
  .dsh-ad-close-btn,
  .dsh-ad-remove-btn,
  .dsh-ad-pick-btn,
  .dsh-ad-add-btn {
    transition: none;
  }
  .dsh-ts-footer-progress {
    animation: none;
  }
}
`
