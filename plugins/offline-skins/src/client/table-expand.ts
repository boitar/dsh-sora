/**
 * Lightweight, idempotent Markdown table expand-to-modal enhancer for
 * `@dsh-sora/dsh-offline-skins`.
 *
 * - Observes conversation Markdown tables (`[class*="tableScroll"] > table`)
 *   via a coalesced `MutationObserver`, tagging each wired wrapper with
 *   `data-dsh-table-expand-wired="true"` and cleanly disconnecting on teardown.
 * - Appends a borderless `⤢` expand trigger button (zero Windows focus/border
 *   artifacts) without re-parenting or mutating React-owned `<table>` nodes.
 * - Opens a centered modal (`width: min(94vw, 1480px); max-height: 88vh;`)
 *   displaying a strictly sanitized read-only clone of the table (scripts,
 *   unsafe protocols, and event attributes stripped), sticky `thead th`,
 *   row × col dimensions, one-click TSV copy, selectable cell text, `Esc` /
 *   backdrop close with focus restoration, and zero animations under
 *   `html[data-motion="off"]`.
 *
 * @module @dsh-sora/dsh-offline-skins/client/table-expand
 */

import { t, type SupportedLocale } from './locales.ts'

export const TABLE_EXPAND_STYLE_ID = 'dsh-sora-table-expand-css'
export const TABLE_EXPAND_WIRED_ATTR = 'data-dsh-table-expand-wired'

const SAFE_TABLE_TAGS = new Set([
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'colgroup',
  'col',
  'caption',
  'code',
  'pre',
  'strong',
  'b',
  'em',
  'i',
  'del',
  's',
  'u',
  'sub',
  'sup',
  'mark',
  'br',
  'wbr',
  'span',
  'p',
  'ul',
  'ol',
  'li',
  'blockquote',
  'a',
  'kbd',
  'small',
  'hr',
])

const DROP_SUBTREE_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'form',
  'input',
  'textarea',
  'select',
  'button',
  'link',
  'meta',
  'base',
  'svg',
  'noscript',
  'template',
])

const SAFE_TEXT_ALIGNS = new Set(['left', 'center', 'right', 'start', 'end'])

export const TABLE_EXPAND_CSS = `
/* dsh-sora-table-expand.css — borderless table expand button & full-table modal */
[data-dsh-table-expand-wired="true"] {
  display: flex;
  flex-direction: column;
}

.dsh-te-bar {
  order: -1;
  position: sticky;
  left: 0;
  width: 100%;
  display: flex;
  justify-content: flex-end;
  align-items: center;
  padding: 0 0 4px 0;
  box-sizing: border-box;
  pointer-events: none;
  flex: none;
  z-index: 2;
}

.dsh-te-btn {
  appearance: none;
  -webkit-appearance: none;
  border: 0;
  margin: 0;
  padding: 0;
  width: 26px;
  height: 26px;
  border-radius: 6px;
  background: transparent;
  box-shadow: none;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #71717a));
  cursor: pointer;
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  -webkit-user-select: none;
  user-select: none;
}

.dsh-te-btn:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12)));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, inherit));
}

.dsh-te-btn:focus-visible {
  outline: 2px solid var(--dsh-accent, var(--dsw-focus-ring-color, #2f5bd8));
  outline-offset: 1px;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, inherit));
}

.dsh-te-backdrop {
  position: fixed;
  inset: 0;
  z-index: 10300;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  box-sizing: border-box;
  background: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.52));
}

.dsh-te-modal {
  width: min(94vw, 1480px);
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  border-radius: 12px;
  border: 1px solid var(--dsh-line-2, var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.3)));
  background: var(--dsh-bg, var(--dsw-alias-bg-base, #161618));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #ececee));
  box-shadow: var(--dsw-elevation-prominent, 0 10px 20px rgba(0, 0, 0, 0.4));
  overflow: hidden;
  box-sizing: border-box;
}

.dsh-te-modal-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.22)));
  background: var(--dsh-side, var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.06)));
}

.dsh-te-modal-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.dsh-te-modal-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, inherit));
  white-space: nowrap;
}

.dsh-te-modal-dims {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--dsh-sunken, var(--dsw-alias-bg-skeleton, rgba(128, 128, 128, 0.14)));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #71717a));
  white-space: nowrap;
}

.dsh-te-modal-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.dsh-te-action-btn {
  appearance: none;
  -webkit-appearance: none;
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--dsh-line-2, var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28)));
  background: var(--dsh-raised, var(--dsw-alias-bg-base, transparent));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, inherit));
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  -webkit-user-select: none;
  user-select: none;
}

.dsh-te-action-btn:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12)));
}

.dsh-te-action-btn[data-copied="true"] {
  border-color: var(--dsh-ok, var(--dsw-alias-state-success-primary, #2f7d4f));
  color: var(--dsh-ok, var(--dsw-alias-state-success-primary, #2f7d4f));
}

.dsh-te-close-btn {
  appearance: none;
  -webkit-appearance: none;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, inherit));
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  -webkit-user-select: none;
  user-select: none;
}

.dsh-te-close-btn:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14)));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, inherit));
}

.dsh-te-close-btn:focus-visible,
.dsh-te-action-btn:focus-visible {
  outline: 2px solid var(--dsh-accent, var(--dsw-focus-ring-color, #2f5bd8));
  outline-offset: 1px;
}

.dsh-te-modal-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 0 20px 20px;
  box-sizing: border-box;
}

.dsh-te-modal-body table {
  width: max-content;
  min-width: 100%;
  border-collapse: collapse;
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, inherit));
  -webkit-user-select: text;
  user-select: text;
}

.dsh-te-modal-body thead th {
  position: sticky;
  top: 0;
  z-index: 2;
  text-align: start;
  padding: 10px 14px;
  font-weight: 600;
  background: var(--dsh-side, var(--dsw-alias-bg-layer-1, #1e1e22));
  border-bottom: 1px solid var(--dsh-line-2, var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.3)));
  min-width: 84px;
  white-space: normal;
  overflow-wrap: break-word;
  word-break: keep-all;
}

.dsh-te-modal-body td {
  padding: 9px 14px;
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.2)));
  vertical-align: top;
  min-width: 80px;
  max-width: 560px;
  white-space: normal;
  overflow-wrap: break-word;
  word-break: break-word;
}

.dsh-te-modal-body th:first-child,
.dsh-te-modal-body td:first-child {
  min-width: 96px;
}

.dsh-te-modal-body tbody tr:hover td {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08)));
}

.dsh-te-modal-body table code {
  display: inline;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  font-size: 0.875em;
  background: var(--dsh-sunken, var(--dsw-alias-markdown-inline-code, rgba(128, 128, 128, 0.14)));
  border: 0.5px solid var(--dsh-line, var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.2)));
  border-radius: 4px;
  padding: 1px 5px;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.dsh-te-modal-body table a {
  color: var(--dsh-accent-text, var(--dsw-alias-link, #2f5bd8));
  text-decoration: underline dotted;
}

html[data-motion="off"] .dsh-te-backdrop,
html[data-motion="off"] .dsh-te-modal,
html[data-motion="off"] .dsh-te-modal *,
html[data-motion="off"] .dsh-te-btn {
  animation: none !important;
  transition: none !important;
}
`

export interface TableDimensions {
  readonly rows: number
  readonly cols: number
}

function parseSafeSpan(raw: string | null): number | null {
  if (!raw) return null
  const n = Number.parseInt(raw, 10)
  if (!Number.isFinite(n) || n < 2 || n > 100) return null
  return n
}

function isSafeHttpUrl(raw: string | null): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed
  }
  return null
}

function sanitizeTableSubtree(source: Node, targetDoc: Document): Node | null {
  if (source.nodeType === 3) {
    // Text node
    return targetDoc.createTextNode(source.textContent ?? '')
  }
  if (source.nodeType !== 1) {
    return null
  }
  const el = source as Element
  const tag = el.tagName.toLowerCase()
  if (DROP_SUBTREE_TAGS.has(tag)) {
    return null
  }
  if (!SAFE_TABLE_TAGS.has(tag)) {
    // Flatten unknown wrapper elements safely into a DocumentFragment of sanitized children
    const frag = targetDoc.createDocumentFragment()
    for (const child of Array.from(el.childNodes)) {
      const cleaned = sanitizeTableSubtree(child, targetDoc)
      if (cleaned) frag.appendChild(cleaned)
    }
    return frag
  }

  const clone = targetDoc.createElement(tag)
  if (tag === 'th' || tag === 'td') {
    const colspan = parseSafeSpan(el.getAttribute('colspan'))
    if (colspan !== null) clone.setAttribute('colspan', String(colspan))
    const rowspan = parseSafeSpan(el.getAttribute('rowspan'))
    if (rowspan !== null) clone.setAttribute('rowspan', String(rowspan))
    const rawAlign =
      (el as HTMLElement).style?.textAlign?.toLowerCase?.() ||
      el.getAttribute('align')?.toLowerCase() ||
      ''
    if (SAFE_TEXT_ALIGNS.has(rawAlign)) {
      clone.style.textAlign = rawAlign
    }
  } else if (tag === 'a') {
    const safeHref = isSafeHttpUrl(el.getAttribute('href'))
    if (safeHref) {
      clone.setAttribute('href', safeHref)
      clone.setAttribute('target', '_blank')
      clone.setAttribute('rel', 'noopener noreferrer')
    }
  }

  for (const child of Array.from(el.childNodes)) {
    const cleaned = sanitizeTableSubtree(child, targetDoc)
    if (cleaned) clone.appendChild(cleaned)
  }
  return clone
}

/**
 * Create a strictly sanitized read-only clone of a source HTML `<table>`.
 * Strips scripts, embedded frames, forms, inline event handlers, unsafe URLs,
 * and arbitrary inline styles while preserving table structure and alignment.
 */
export function sanitizeTableClone(sourceTable: HTMLTableElement, targetDoc: Document): HTMLTableElement {
  const cleaned = sanitizeTableSubtree(sourceTable, targetDoc)
  if (cleaned && cleaned.nodeType === 1 && (cleaned as Element).tagName.toLowerCase() === 'table') {
    return cleaned as HTMLTableElement
  }
  return targetDoc.createElement('table')
}

function collectTableRows(table: HTMLTableElement): {
  readonly headRows: HTMLTableRowElement[]
  readonly bodyRows: HTMLTableRowElement[]
  readonly allRows: HTMLTableRowElement[]
} {
  const headRows: HTMLTableRowElement[] = []
  const bodyRows: HTMLTableRowElement[] = []
  const allRows: HTMLTableRowElement[] = []

  const pushRows = (parent: Element, target: HTMLTableRowElement[]) => {
    for (const child of Array.from(parent.children)) {
      if (child.tagName.toLowerCase() === 'tr') {
        target.push(child as HTMLTableRowElement)
        allRows.push(child as HTMLTableRowElement)
      }
    }
  }

  for (const child of Array.from(table.children)) {
    const tag = child.tagName.toLowerCase()
    if (tag === 'thead') {
      pushRows(child, headRows)
    } else if (tag === 'tbody' || tag === 'tfoot') {
      pushRows(child, bodyRows)
    } else if (tag === 'tr') {
      bodyRows.push(child as HTMLTableRowElement)
      allRows.push(child as HTMLTableRowElement)
    }
  }

  return { headRows, bodyRows, allRows }
}

export function measureTableDimensions(table: HTMLTableElement): TableDimensions {
  const { bodyRows, allRows } = collectTableRows(table)
  let cols = 0
  for (const tr of allRows) {
    let rowCols = 0
    for (const cell of Array.from(tr.children)) {
      const tag = cell.tagName.toLowerCase()
      if (tag === 'th' || tag === 'td') {
        const span = parseSafeSpan(cell.getAttribute('colspan')) ?? 1
        rowCols += span
      }
    }
    if (rowCols > cols) cols = rowCols
  }
  const rows = bodyRows.length > 0 ? bodyRows.length : allRows.length
  return { rows, cols }
}

/**
 * Serialize a table's visible cell contents into clean Tab-Separated Values
 * (TSV) suitable for pasting directly into spreadsheets or editors.
 */
export function serializeTableToTsv(table: HTMLTableElement): string {
  const { allRows } = collectTableRows(table)
  const lines: string[] = []
  for (const tr of allRows) {
    const cells: string[] = []
    for (const child of Array.from(tr.children)) {
      const tag = child.tagName.toLowerCase()
      if (tag !== 'th' && tag !== 'td') continue
      const normalized = (child.textContent ?? '').replace(/[\t\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
      cells.push(normalized)
    }
    if (cells.length > 0) {
      lines.push(cells.join('\t'))
    }
  }
  return lines.join('\n')
}

async function copyTextSafe(doc: Document, text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fallback below
  }
  if (!doc.body || typeof doc.execCommand !== 'function') return false
  const ta = doc.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.position = 'fixed'
  ta.style.top = '-9999px'
  ta.style.left = '-9999px'
  ta.style.opacity = '0'
  doc.body.appendChild(ta)
  try {
    ta.focus()
    ta.select()
    ta.setSelectionRange(0, text.length)
    return Boolean(doc.execCommand('copy'))
  } catch {
    return false
  } finally {
    try {
      ta.remove()
    } catch {
      // ignore
    }
  }
}

function ensureTableExpandStyles(doc: Document): void {
  if (!doc.head) return
  let el = doc.getElementById(TABLE_EXPAND_STYLE_ID)
  if (!el) {
    el = doc.createElement('style')
    el.id = TABLE_EXPAND_STYLE_ID
    doc.head.appendChild(el)
  }
  if (el.textContent !== TABLE_EXPAND_CSS) {
    el.textContent = TABLE_EXPAND_CSS
  }
}

function buildExpandSvgIcon(doc: Document): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = doc.createElementNS(ns, 'svg')
  svg.setAttribute('width', '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.6')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')

  const p1 = doc.createElementNS(ns, 'path')
  p1.setAttribute('d', 'M10 2.5H13.5V6')
  const p2 = doc.createElementNS(ns, 'path')
  p2.setAttribute('d', 'M13.5 2.5L9.25 6.75')
  const p3 = doc.createElementNS(ns, 'path')
  p3.setAttribute('d', 'M6 13.5H2.5V10')
  const p4 = doc.createElementNS(ns, 'path')
  p4.setAttribute('d', 'M2.5 13.5L6.75 9.25')

  svg.appendChild(p1)
  svg.appendChild(p2)
  svg.appendChild(p3)
  svg.appendChild(p4)
  return svg
}

export interface TableExpandObserverOptions {
  readonly getLocale?: () => SupportedLocale
}

export interface TableExpandController {
  readonly scanNow: () => void
  readonly closeModal: () => void
  readonly dispose: () => void
}

function isEligibleConversationTable(table: HTMLTableElement): boolean {
  if (!table.parentElement) return false
  if (table.closest('[data-dsh-table-modal="true"]')) return false
  if (table.closest('[class*="compact"]')) return false
  if (table.closest('[data-shortcut-modal="settings"]')) return false
  // Must live inside a Markdown table wrapper inside a chat flow or markdown surface
  const wrapper = table.parentElement
  const wrapperClass = typeof wrapper.className === 'string' ? wrapper.className : ''
  const isMarkdownTableWrapper =
    wrapperClass.includes('tableScroll') ||
    wrapperClass.includes('md-table-wide') ||
    Boolean(wrapper.closest('[data-chat-flow]'))
  if (!isMarkdownTableWrapper) return false
  if (!table.querySelector('tr')) return false
  return true
}

/**
 * Mount the idempotent Markdown table expand-to-modal observer on `doc`.
 * Safe to invoke in headless / minimal-DOM tests (gracefully returns no-op).
 */
export function mountTableExpandObserver(
  doc: Document | undefined,
  options?: TableExpandObserverOptions,
): TableExpandController {
  const noop: TableExpandController = {
    scanNow() {},
    closeModal() {},
    dispose() {},
  }
  if (!doc || !doc.body || typeof doc.body.querySelectorAll !== 'function') {
    return noop
  }

  ensureTableExpandStyles(doc)

  const getLocale = (): SupportedLocale => {
    try {
      return options?.getLocale ? options.getLocale() : 'zh'
    } catch {
      return 'zh'
    }
  }

  let disposed = false
  let scanRaf: number | null = null
  let scanTimer: ReturnType<typeof setTimeout> | null = null
  let activeModalClose: (() => void) | null = null

  const closeModal = (): void => {
    if (activeModalClose) {
      const fn = activeModalClose
      activeModalClose = null
      fn()
    }
  }

  const openModal = (sourceTable: HTMLTableElement, triggerBtn: HTMLButtonElement): void => {
    if (disposed || !doc.body) return
    closeModal()

    const locale = getLocale()
    const previousFocus =
      doc.activeElement && typeof (doc.activeElement as HTMLElement).focus === 'function'
        ? (doc.activeElement as HTMLElement)
        : triggerBtn

    const clonedTable = sanitizeTableClone(sourceTable, doc)
    const dims = measureTableDimensions(clonedTable)

    const backdrop = doc.createElement('div')
    backdrop.className = 'dsh-te-backdrop'
    backdrop.setAttribute('role', 'presentation')
    backdrop.setAttribute('data-dsh-table-modal-backdrop', 'true')

    const dialog = doc.createElement('div')
    dialog.className = 'dsh-te-modal'
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    dialog.setAttribute('aria-label', t(locale, 'tableExpand.modalTitle'))
    dialog.setAttribute('data-dsh-table-modal', 'true')

    const head = doc.createElement('div')
    head.className = 'dsh-te-modal-head'

    const meta = doc.createElement('div')
    meta.className = 'dsh-te-modal-meta'

    const titleEl = doc.createElement('h3')
    titleEl.className = 'dsh-te-modal-title'
    titleEl.textContent = t(locale, 'tableExpand.modalTitle')

    const dimsEl = doc.createElement('span')
    dimsEl.className = 'dsh-te-modal-dims'
    dimsEl.setAttribute('data-dsh-table-modal-dims', 'true')
    dimsEl.textContent = t(locale, 'tableExpand.dimensions', { rows: dims.rows, cols: dims.cols })

    meta.appendChild(titleEl)
    meta.appendChild(dimsEl)

    const actions = doc.createElement('div')
    actions.className = 'dsh-te-modal-actions'

    const copyBtn = doc.createElement('button')
    copyBtn.type = 'button'
    copyBtn.className = 'dsh-te-action-btn'
    copyBtn.setAttribute('data-dsh-table-copy-tsv', 'true')
    copyBtn.textContent = t(locale, 'tableExpand.copyTsv')

    let copyResetTimer: ReturnType<typeof setTimeout> | null = null
    copyBtn.addEventListener('click', () => {
      const tsv = serializeTableToTsv(clonedTable)
      void copyTextSafe(doc, tsv).then((ok) => {
        if (!ok || !copyBtn.isConnected) return
        copyBtn.setAttribute('data-copied', 'true')
        copyBtn.textContent = t(locale, 'tableExpand.copied')
        if (copyResetTimer !== null) clearTimeout(copyResetTimer)
        copyResetTimer = setTimeout(() => {
          copyResetTimer = null
          if (!copyBtn.isConnected) return
          copyBtn.removeAttribute('data-copied')
          copyBtn.textContent = t(getLocale(), 'tableExpand.copyTsv')
        }, 1800)
      })
    })

    const closeBtn = doc.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'dsh-te-close-btn'
    closeBtn.setAttribute('data-dsh-table-close', 'true')
    closeBtn.setAttribute('aria-label', t(locale, 'tableExpand.close'))
    closeBtn.title = t(locale, 'tableExpand.close')
    closeBtn.textContent = '×'

    actions.appendChild(copyBtn)
    actions.appendChild(closeBtn)

    head.appendChild(meta)
    head.appendChild(actions)

    const body = doc.createElement('div')
    body.className = 'dsh-te-modal-body'
    body.appendChild(clonedTable)

    dialog.appendChild(head)
    dialog.appendChild(body)
    backdrop.appendChild(dialog)

    let closed = false
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation()
        doClose()
      }
    }

    const doClose = () => {
      if (closed) return
      closed = true
      if (activeModalClose === doClose) {
        activeModalClose = null
      }
      if (copyResetTimer !== null) {
        clearTimeout(copyResetTimer)
        copyResetTimer = null
      }
      doc.removeEventListener('keydown', onKeyDown, true)
      try {
        backdrop.remove()
      } catch {
        // ignore
      }
      const focusTarget = triggerBtn.isConnected ? triggerBtn : previousFocus
      if (focusTarget && focusTarget.isConnected && typeof focusTarget.focus === 'function') {
        try {
          focusTarget.focus()
        } catch {
          // ignore
        }
      }
    }

    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) {
        doClose()
      }
    })
    closeBtn.addEventListener('click', () => {
      doClose()
    })

    doc.addEventListener('keydown', onKeyDown, true)
    activeModalClose = doClose
    doc.body.appendChild(backdrop)

    try {
      closeBtn.focus()
    } catch {
      // ignore
    }
  }

  const wireTable = (table: HTMLTableElement): void => {
    if (!isEligibleConversationTable(table)) return
    const wrapper = table.parentElement
    if (!wrapper) return
    if (wrapper.getAttribute(TABLE_EXPAND_WIRED_ATTR) === 'true') return

    wrapper.setAttribute(TABLE_EXPAND_WIRED_ATTR, 'true')

    const bar = doc.createElement('div')
    bar.className = 'dsh-te-bar'
    bar.setAttribute('data-dsh-table-expand-bar', 'true')

    const btn = doc.createElement('button')
    btn.type = 'button'
    btn.className = 'dsh-te-btn'
    btn.setAttribute('data-dsh-table-expand-btn', 'true')
    const tip = t(getLocale(), 'tableExpand.buttonTitle')
    btn.title = tip
    btn.setAttribute('aria-label', tip)
    btn.appendChild(buildExpandSvgIcon(doc))

    btn.addEventListener('click', (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
      const currentTip = t(getLocale(), 'tableExpand.buttonTitle')
      btn.title = currentTip
      btn.setAttribute('aria-label', currentTip)
      openModal(table, btn)
    })

    bar.appendChild(btn)
    wrapper.appendChild(bar)
  }

  const scanNow = (): void => {
    if (disposed || !doc.body) return
    const tables = doc.body.querySelectorAll('table')
    for (const node of Array.from(tables)) {
      wireTable(node as HTMLTableElement)
    }
  }

  const scheduleScan = (): void => {
    if (disposed) return
    if (typeof requestAnimationFrame === 'function') {
      if (scanRaf !== null) return
      scanRaf = requestAnimationFrame(() => {
        scanRaf = null
        scanNow()
      })
    } else {
      if (scanTimer !== null) return
      scanTimer = setTimeout(() => {
        scanTimer = null
        scanNow()
      }, 16)
    }
  }

  let observer: MutationObserver | null = null
  if (typeof MutationObserver === 'function') {
    observer = new MutationObserver((records) => {
      if (disposed) return
      for (const rec of records) {
        if (rec.addedNodes.length === 0) continue
        for (const node of Array.from(rec.addedNodes)) {
          if (node.nodeType !== 1) continue
          const el = node as Element
          if (
            el.hasAttribute('data-dsh-table-expand-bar') ||
            el.hasAttribute('data-dsh-table-modal-backdrop')
          ) {
            continue
          }
          const tag = el.tagName.toLowerCase()
          if (
            tag === 'table' ||
            tag === 'thead' ||
            tag === 'tbody' ||
            tag === 'tr' ||
            el.querySelector('table')
          ) {
            scheduleScan()
            return
          }
        }
      }
    })
    observer.observe(doc.body, { childList: true, subtree: true })
  }

  scanNow()

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    if (observer) {
      observer.disconnect()
      observer = null
    }
    if (scanRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scanRaf)
      scanRaf = null
    }
    if (scanTimer !== null) {
      clearTimeout(scanTimer)
      scanTimer = null
    }
    closeModal()
    if (doc.body && typeof doc.body.querySelectorAll === 'function') {
      for (const bar of Array.from(doc.body.querySelectorAll('[data-dsh-table-expand-bar="true"]'))) {
        try {
          bar.remove()
        } catch {
          // ignore
        }
      }
      for (const wired of Array.from(doc.body.querySelectorAll(`[${TABLE_EXPAND_WIRED_ATTR}="true"]`))) {
        try {
          wired.removeAttribute(TABLE_EXPAND_WIRED_ATTR)
        } catch {
          // ignore
        }
      }
    }
  }

  return { scanNow, closeModal, dispose }
}
