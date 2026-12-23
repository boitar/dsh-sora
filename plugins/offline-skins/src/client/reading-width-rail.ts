/**
 * Invisible dual-edge conversation reading-width resize rails (Kettu style) for
 * `@dsh-sora/dsh-offline-skins`.
 *
 * - Attaches two invisible 16px `col-resize` hit-zones (`left` / `right`) inside
 *   the primary conversation body (`[data-conversation-content][data-conversation-region="chat"]:not([class*="embeddedBody"])`),
 *   strictly spanning from below the conversation header to the bottom of the
 *   composer so the header and window-drag chrome are never occluded.
 * - Completely invisible at rest (`opacity: 0`); smoothly reveals a 1px vertical
 *   guide hairline + centered 4px × 36px rounded pill handle on hover/drag
 *   (zero transition under `html[data-motion="off"]`).
 * - Supports 60fps symmetrical drag (`startWidth + (side === 'right' ? 2 : -2) * deltaX`)
 *   updating `--dsh-reading-axis-px`, live pixel badge while dragging, gentle
 *   ±8px snap to 760px / 1040px presets, full-width snap near container max,
 *   double-click reset to standard (760px), wheel scroll passthrough, and
 *   automatic hiding via `ResizeObserver` when side clearance is < 44px or when
 *   a modal/settings dialog/overlay/hero/settling phase is active.
 *
 * @module @dsh-sora/dsh-offline-skins/client/reading-width-rail
 */

import {
  READING_WIDTH_MAX_PX,
  READING_WIDTH_MIN_PX,
  READING_WIDTH_PRESET_PX,
  applyLiveReadingWidthAxisPx,
  applyReadingWidthToDocument,
  normalizeReadingWidthPx,
  type ReadingWidthDocumentLike,
  type ReadingWidthState,
} from './reading-width-pref.ts'
import { t, type SupportedLocale } from './locales.ts'

export const READING_WIDTH_RAIL_STYLE_ID = 'dsh-sora-reading-width-rail-css'
export const READING_WIDTH_RAIL_WIRED_ATTR = 'data-dsh-reading-rail-wired'
export const READING_WIDTH_MIN_SIDE_MARGIN_PX = 44
export const READING_WIDTH_PRESET_SNAP_PX = 8
export const READING_WIDTH_FULL_OVERDRAG_PX = 24
export const READING_WIDTH_RAIL_HIT_WIDTH_PX = 16
export const READING_WIDTH_RAIL_GAP_PX = 4

const CHAT_CONTAINER_SELECTOR =
  '[data-conversation-content][data-conversation-region="chat"]:not([class*="embeddedBody"])'
const BLOCKING_MODAL_SELECTOR =
  '[data-shortcut-modal="settings"], [role="dialog"][aria-modal="true"]'
const WHEEL_DELTA_LINE = 1
const WHEEL_DELTA_PAGE = 2
const FALLBACK_WHEEL_LINE_PX = 16

export const READING_WIDTH_RAIL_CSS = `
/* dsh-sora-reading-width-rail.css — Kettu-style invisible edge resize rails */
html[data-dsh-theme] ${CHAT_CONTAINER_SELECTOR} {
  position: relative;
}

.dsh-rwr-rail {
  position: absolute;
  top: 0;
  bottom: 0;
  width: ${READING_WIDTH_RAIL_HIT_WIDTH_PX}px;
  z-index: 10;
  cursor: col-resize;
  opacity: 0;
  transition: opacity 150ms ease;
  touch-action: none;
  -webkit-user-select: none;
  user-select: none;
  outline: none;
  box-sizing: border-box;
}

.dsh-rwr-rail:hover,
.dsh-rwr-rail:focus-visible,
.dsh-rwr-rail[data-dragging="true"] {
  opacity: 1;
}

.dsh-rwr-rail[data-hidden="true"] {
  opacity: 0 !important;
  visibility: hidden !important;
  pointer-events: none !important;
}

.dsh-rwr-line {
  position: absolute;
  top: 8px;
  bottom: 8px;
  left: 50%;
  width: 1px;
  transform: translateX(-50%);
  background: var(--dsh-line-2, var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.34)));
  pointer-events: none;
  transition: background-color 150ms ease;
}

.dsh-rwr-rail[data-dragging="true"] .dsh-rwr-line {
  background: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  opacity: 0.65;
}

.dsh-rwr-pill {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 4px;
  height: 36px;
  border-radius: 999px;
  transform: translate(-50%, -50%);
  background: var(--dsh-fg-3, var(--dsw-alias-scrollbar-bg-l1, rgba(128, 128, 128, 0.55)));
  box-shadow: 0 0 0 1px var(--dsh-bg, var(--dsw-alias-bg-base, transparent));
  pointer-events: none;
  transition: background-color 150ms ease, transform 150ms ease;
}

.dsh-rwr-rail[data-dragging="true"] .dsh-rwr-pill {
  background: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  transform: translate(-50%, -50%) scaleY(1.06);
}

.dsh-rwr-badge {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid var(--dsh-line-2, var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28)));
  background: var(--dsh-raised, var(--dsw-alias-bg-base, #1c1b19));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #ececee));
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.16);
  opacity: 0;
  pointer-events: none;
  transition: opacity 120ms ease;
}

.dsh-rwr-rail[data-dsh-reading-rail="right"] .dsh-rwr-badge {
  right: 20px;
}

.dsh-rwr-rail[data-dsh-reading-rail="left"] .dsh-rwr-badge {
  left: 20px;
}

.dsh-rwr-rail[data-dragging="true"][data-drag-moved="true"] .dsh-rwr-badge {
  opacity: 1;
}

html[data-reading-width-dragging="true"],
html[data-reading-width-dragging="true"] * {
  -webkit-user-select: none !important;
  user-select: none !important;
  cursor: col-resize !important;
}

html[data-motion="off"] .dsh-rwr-rail,
html[data-motion="off"] .dsh-rwr-line,
html[data-motion="off"] .dsh-rwr-pill,
html[data-motion="off"] .dsh-rwr-badge {
  transition: none !important;
}
`.trim()

export interface ReadingWidthDragResolution {
  readonly isFull: boolean
  readonly displayPx: number | null
  readonly snappedPreset: 'standard' | 'wide' | 'full' | null
}

/**
 * Pure resolution math for a symmetrical drag candidate width inside a
 * conversation container of width `containerWidth`.
 */
export function resolveDraggedReadingWidth(
  rawWidth: number,
  containerWidth: number,
): ReadingWidthDragResolution {
  const maxSafeCustom = Math.min(
    READING_WIDTH_MAX_PX,
    Math.max(READING_WIDTH_MIN_PX, Math.floor(containerWidth - 2 * READING_WIDTH_MIN_SIDE_MARGIN_PX)),
  )
  const hitContainerFull =
    containerWidth > 0 && rawWidth >= Math.max(READING_WIDTH_MIN_PX + 80, containerWidth - 2 * READING_WIDTH_MIN_SIDE_MARGIN_PX)
  const hitMaxOverdragFull = rawWidth > READING_WIDTH_MAX_PX + READING_WIDTH_FULL_OVERDRAG_PX

  if (hitContainerFull || hitMaxOverdragFull) {
    return {
      isFull: true,
      displayPx: null,
      snappedPreset: 'full',
    }
  }

  const clamped = Math.min(maxSafeCustom, Math.max(READING_WIDTH_MIN_PX, Math.round(rawWidth)))

  if (Math.abs(clamped - READING_WIDTH_PRESET_PX.standard) <= READING_WIDTH_PRESET_SNAP_PX) {
    return {
      isFull: false,
      displayPx: READING_WIDTH_PRESET_PX.standard,
      snappedPreset: 'standard',
    }
  }
  if (
    READING_WIDTH_PRESET_PX.wide <= maxSafeCustom &&
    Math.abs(clamped - READING_WIDTH_PRESET_PX.wide) <= READING_WIDTH_PRESET_SNAP_PX
  ) {
    return {
      isFull: false,
      displayPx: READING_WIDTH_PRESET_PX.wide,
      snappedPreset: 'wide',
    }
  }

  return {
    isFull: false,
    displayPx: clamped,
    snappedPreset: null,
  }
}

export interface ReadingWidthRailGeometry {
  readonly hidden: boolean
  readonly effectiveColWidth: number
  readonly sideMargin: number
  readonly leftRailX: number
  readonly rightRailX: number
}

/**
 * Pure geometry computation for left/right rail placement and smart-hiding.
 */
export function computeReadingWidthRailGeometry(params: {
  readonly containerWidth: number
  readonly state: ReadingWidthState
  readonly dragging: boolean
  readonly liveDrag?: ReadingWidthDragResolution | null
  readonly blockedByContext?: boolean
}): ReadingWidthRailGeometry {
  const { containerWidth, state, dragging, liveDrag, blockedByContext } = params
  if (containerWidth <= 0 || blockedByContext) {
    return { hidden: true, effectiveColWidth: 0, sideMargin: 0, leftRailX: 0, rightRailX: 0 }
  }

  let effectiveColWidth: number
  if (dragging && liveDrag) {
    effectiveColWidth = liveDrag.isFull
      ? Math.max(0, containerWidth - 48)
      : Math.min(liveDrag.displayPx ?? READING_WIDTH_PRESET_PX.standard, Math.max(0, containerWidth - 56))
  } else if (state.readingWidthPx !== null) {
    effectiveColWidth = Math.min(state.readingWidthPx, Math.max(0, containerWidth - 56))
  } else if (state.readingWidth === 'full') {
    effectiveColWidth = Math.max(0, containerWidth - 48)
  } else if (state.readingWidth === 'wide') {
    effectiveColWidth = Math.min(READING_WIDTH_PRESET_PX.wide, Math.max(0, containerWidth - 56))
  } else {
    effectiveColWidth = Math.min(READING_WIDTH_PRESET_PX.standard, Math.max(0, containerWidth - 56))
  }

  const sideMargin = (containerWidth - effectiveColWidth) / 2
  const hidden = !dragging && sideMargin < READING_WIDTH_MIN_SIDE_MARGIN_PX

  const colLeft = (containerWidth - effectiveColWidth) / 2
  const colRight = (containerWidth + effectiveColWidth) / 2

  const minRailLeft = 12
  const maxRailRight = Math.max(minRailLeft, containerWidth - READING_WIDTH_RAIL_HIT_WIDTH_PX - 12)
  const leftRailX = Math.max(
    minRailLeft,
    Math.round(colLeft - READING_WIDTH_RAIL_GAP_PX - READING_WIDTH_RAIL_HIT_WIDTH_PX),
  )
  const rightRailX = Math.min(maxRailRight, Math.round(colRight + READING_WIDTH_RAIL_GAP_PX))

  return {
    hidden,
    effectiveColWidth,
    sideMargin,
    leftRailX,
    rightRailX,
  }
}

export interface ReadingWidthRailController {
  readonly scanNow: () => void
  readonly syncState: (state: ReadingWidthState) => void
  readonly dispose: () => void
}

export interface MountReadingWidthRailOptions {
  readonly getLocale?: () => SupportedLocale
  readonly getState: () => ReadingWidthState
  readonly subscribeState?: (listener: (state: ReadingWidthState) => void) => () => void
  readonly onCommit: (next: ReadingWidthState) => void
}

function ensureRailStyle(doc: Document): void {
  const head = doc.head ?? doc.documentElement
  if (!head) return
  let el = doc.getElementById(READING_WIDTH_RAIL_STYLE_ID)
  if (!el) {
    el = doc.createElement('style')
    el.id = READING_WIDTH_RAIL_STYLE_ID
    el.textContent = READING_WIDTH_RAIL_CSS
    head.appendChild(el)
  } else if (el.textContent !== READING_WIDTH_RAIL_CSS) {
    el.textContent = READING_WIDTH_RAIL_CSS
  }
}

function isBlockingModalOpen(doc: Document): boolean {
  if (!doc.body || typeof doc.body.querySelector !== 'function') return false
  const modal = doc.body.querySelector(BLOCKING_MODAL_SELECTOR)
  if (!modal) return false
  if (modal.hasAttribute('hidden')) return false
  if (modal.getAttribute('aria-hidden') === 'true') return false
  return true
}

function isContainerBlockedByPhaseOrOverlay(container: HTMLElement): boolean {
  const contentPhase = container.getAttribute('data-content-phase')
  if (contentPhase === 'hero' || contentPhase === 'settling') return true
  const root = container.closest?.('[data-phase]')
  const rootPhase = root?.getAttribute('data-phase')
  if (rootPhase === 'hero' || rootPhase === 'settling') return true
  if (container.querySelector('[data-conversation-composer-overlay]') !== null) return true
  return false
}

function resolveStartWidth(containerWidth: number, state: ReadingWidthState): number {
  const maxContent = Math.max(READING_WIDTH_MIN_PX, Math.min(READING_WIDTH_MAX_PX, containerWidth - 56))
  if (state.readingWidthPx !== null) {
    return Math.min(normalizeReadingWidthPx(state.readingWidthPx) ?? READING_WIDTH_PRESET_PX.standard, maxContent)
  }
  if (state.readingWidth === 'wide') {
    return Math.min(READING_WIDTH_PRESET_PX.wide, maxContent)
  }
  if (state.readingWidth === 'full') {
    return Math.max(READING_WIDTH_MIN_PX, Math.min(READING_WIDTH_MAX_PX, containerWidth - 48))
  }
  return Math.min(READING_WIDTH_PRESET_PX.standard, maxContent)
}

function wheelDeltaY(ev: WheelEvent, scrollport: HTMLElement): number {
  if (ev.deltaMode === WHEEL_DELTA_LINE) {
    const lh = Number.parseFloat(getComputedStyle(scrollport).lineHeight)
    return ev.deltaY * (Number.isFinite(lh) ? lh : FALLBACK_WHEEL_LINE_PX)
  }
  if (ev.deltaMode === WHEEL_DELTA_PAGE) {
    return ev.deltaY * scrollport.clientHeight
  }
  return ev.deltaY
}

export function mountReadingWidthRailObserver(
  doc: Document,
  options: MountReadingWidthRailOptions,
): ReadingWidthRailController {
  const getLocale = options.getLocale ?? (() => 'zh' as SupportedLocale)
  const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
  ensureRailStyle(doc)

  let disposed = false
  let currentState: ReadingWidthState = options.getState()
  let scanRaf: number | null = null
  let scanTimer: ReturnType<typeof setTimeout> | null = null

  interface ContainerBinding {
    readonly container: HTMLElement
    readonly leftRail: HTMLDivElement
    readonly rightRail: HTMLDivElement
    readonly leftBadge: HTMLSpanElement
    readonly rightBadge: HTMLSpanElement
    readonly resizeObserver: ResizeObserver | null
    dragging: boolean
    dragSide: 'left' | 'right' | null
    dragPointerId: number | null
    startX: number
    latestX: number
    startWidth: number
    hasMoved: boolean
    liveDrag: ReadingWidthDragResolution | null
    dragRaf: number | null
    windowCleanup: (() => void) | null
    updateLayout: () => void
    cleanup: () => void
  }

  const bindings = new Map<HTMLElement, ContainerBinding>()

  const updateAllLayouts = (): void => {
    if (disposed) return
    for (const [container, binding] of [...bindings.entries()]) {
      if (!container.isConnected) {
        binding.cleanup()
        bindings.delete(container)
        continue
      }
      binding.updateLayout()
    }
  }

  const createRailElement = (side: 'left' | 'right'): { rail: HTMLDivElement; badge: HTMLSpanElement } => {
    const rail = doc.createElement('div')
    rail.className = 'dsh-rwr-rail'
    rail.setAttribute('data-dsh-reading-rail', side)
    rail.setAttribute('role', 'separator')
    rail.setAttribute('aria-orientation', 'vertical')
    const tip = t(getLocale(), 'readingWidth.railTitle')
    rail.title = tip
    rail.setAttribute('aria-label', tip)

    const line = doc.createElement('span')
    line.className = 'dsh-rwr-line'
    line.setAttribute('aria-hidden', 'true')

    const pill = doc.createElement('span')
    pill.className = 'dsh-rwr-pill'
    pill.setAttribute('aria-hidden', 'true')

    const badge = doc.createElement('span')
    badge.className = 'dsh-rwr-badge'
    badge.setAttribute('data-dsh-reading-rail-badge', side)
    badge.setAttribute('aria-hidden', 'true')

    rail.appendChild(line)
    rail.appendChild(pill)
    rail.appendChild(badge)
    return { rail, badge }
  }

  const wireContainer = (container: HTMLElement): void => {
    if (bindings.has(container)) return
    if (container.getAttribute(READING_WIDTH_RAIL_WIRED_ATTR) === 'true') return

    container.setAttribute(READING_WIDTH_RAIL_WIRED_ATTR, 'true')
    const { rail: leftRail, badge: leftBadge } = createRailElement('left')
    const { rail: rightRail, badge: rightBadge } = createRailElement('right')

    const binding: ContainerBinding = {
      container,
      leftRail,
      rightRail,
      leftBadge,
      rightBadge,
      resizeObserver: null,
      dragging: false,
      dragSide: null,
      dragPointerId: null,
      startX: 0,
      latestX: 0,
      startWidth: READING_WIDTH_PRESET_PX.standard,
      hasMoved: false,
      liveDrag: null,
      dragRaf: null,
      windowCleanup: null,
      updateLayout: () => {},
      cleanup: () => {},
    }

    const getContainerWidth = (): number => {
      const cw = container.clientWidth
      if (cw > 0) return cw
      try {
        return Math.round(container.getBoundingClientRect().width)
      } catch {
        return 0
      }
    }

    const updateLayout = (): void => {
      const containerWidth = getContainerWidth()
      const blocked = !binding.dragging && (isBlockingModalOpen(doc) || isContainerBlockedByPhaseOrOverlay(container))
      const geom = computeReadingWidthRailGeometry({
        containerWidth,
        state: currentState,
        dragging: binding.dragging,
        liveDrag: binding.liveDrag,
        blockedByContext: blocked,
      })

      if (geom.hidden) {
        leftRail.setAttribute('data-hidden', 'true')
        rightRail.setAttribute('data-hidden', 'true')
        return
      }
      leftRail.removeAttribute('data-hidden')
      rightRail.removeAttribute('data-hidden')
      leftRail.style.left = `${geom.leftRailX}px`
      rightRail.style.left = `${geom.rightRailX}px`
    }
    binding.updateLayout = updateLayout

    const applyDragFrame = (): void => {
      if (!binding.dragging || !binding.dragSide) return
      const containerWidth = getContainerWidth()
      const deltaX = binding.latestX - binding.startX
      const rawWidth = binding.startWidth + (binding.dragSide === 'right' ? 2 : -2) * deltaX
      const resolved = resolveDraggedReadingWidth(rawWidth, containerWidth)
      binding.liveDrag = resolved

      const activeRail = binding.dragSide === 'right' ? rightRail : leftRail
      const activeBadge = binding.dragSide === 'right' ? rightBadge : leftBadge

      if (binding.hasMoved) {
        activeRail.setAttribute('data-drag-moved', 'true')
        if (resolved.isFull) {
          doc.documentElement.setAttribute('data-reading-width', 'full')
          applyLiveReadingWidthAxisPx(doc as unknown as ReadingWidthDocumentLike, null)
          activeBadge.textContent = t(getLocale(), 'readingWidth.railFull')
        } else {
          const px = resolved.displayPx ?? READING_WIDTH_PRESET_PX.standard
          applyLiveReadingWidthAxisPx(doc as unknown as ReadingWidthDocumentLike, px)
          activeBadge.textContent = `${px}px`
        }
      }
      updateLayout()
    }

    const finishDrag = (commit: boolean): void => {
      if (!binding.dragging) return
      const wasMoved = binding.hasMoved
      const activeRail = binding.dragSide === 'right' ? rightRail : leftRail
      const pointerId = binding.dragPointerId

      if (binding.dragRaf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(binding.dragRaf)
        binding.dragRaf = null
      }

      if (commit && wasMoved) {
        applyDragFrame()
      }
      const finalResolved = binding.liveDrag

      binding.dragging = false
      binding.dragSide = null
      binding.dragPointerId = null
      binding.hasMoved = false
      binding.liveDrag = null

      if (binding.windowCleanup) {
        binding.windowCleanup()
        binding.windowCleanup = null
      }

      activeRail.removeAttribute('data-dragging')
      activeRail.removeAttribute('data-drag-moved')
      doc.documentElement.removeAttribute('data-reading-width-dragging')

      if (pointerId !== null) {
        try {
          if (activeRail.hasPointerCapture?.(pointerId)) {
            activeRail.releasePointerCapture(pointerId)
          }
        } catch {
          // Ignore synthetic pointer capture errors
        }
      }

      if (commit && wasMoved && finalResolved) {
        let nextState: ReadingWidthState
        if (finalResolved.isFull || finalResolved.snappedPreset === 'full') {
          nextState = { readingWidth: 'full', readingWidthPx: null }
        } else if (finalResolved.snappedPreset === 'standard') {
          nextState = { readingWidth: 'standard', readingWidthPx: null }
        } else if (finalResolved.snappedPreset === 'wide') {
          nextState = { readingWidth: 'wide', readingWidthPx: null }
        } else {
          const basePreset = currentState.readingWidth === 'full' ? 'standard' : currentState.readingWidth
          nextState = {
            readingWidth: basePreset,
            readingWidthPx: normalizeReadingWidthPx(finalResolved.displayPx),
          }
        }
        currentState = nextState
        applyReadingWidthToDocument(
          doc as unknown as ReadingWidthDocumentLike,
          nextState.readingWidth,
          nextState.readingWidthPx,
        )
        options.onCommit(nextState)
      } else {
        // Restore committed DOM state on press-only or cancel
        applyReadingWidthToDocument(
          doc as unknown as ReadingWidthDocumentLike,
          currentState.readingWidth,
          currentState.readingWidthPx,
        )
      }
      updateLayout()
    }

    const bindRailEvents = (rail: HTMLDivElement, side: 'left' | 'right'): (() => void) => {
      const onPointerDown = (ev: PointerEvent): void => {
        if (ev.button !== 0 || disposed) return
        if (rail.getAttribute('data-hidden') === 'true') return
        ev.preventDefault()
        ev.stopPropagation()

        const tip = t(getLocale(), 'readingWidth.railTitle')
        rail.title = tip
        rail.setAttribute('aria-label', tip)

        try {
          rail.setPointerCapture?.(ev.pointerId)
        } catch {
          // Synthetic PointerEvent without active pointer id; window fallback handles moves
        }

        binding.dragging = true
        binding.dragSide = side
        binding.dragPointerId = ev.pointerId
        binding.startX = ev.clientX
        binding.latestX = ev.clientX
        binding.startWidth = resolveStartWidth(getContainerWidth(), currentState)
        binding.hasMoved = false
        binding.liveDrag = null

        rail.setAttribute('data-dragging', 'true')
        doc.documentElement.setAttribute('data-reading-width-dragging', 'true')

        const onWindowMove = (moveEv: PointerEvent): void => {
          if (!binding.dragging) return
          if (binding.dragPointerId !== null && moveEv.pointerId !== binding.dragPointerId) return
          binding.latestX = moveEv.clientX
          if (Math.abs(binding.latestX - binding.startX) >= 2) {
            binding.hasMoved = true
          }
          if (typeof requestAnimationFrame === 'function') {
            if (binding.dragRaf === null) {
              binding.dragRaf = requestAnimationFrame(() => {
                binding.dragRaf = null
                applyDragFrame()
              })
            }
          } else {
            applyDragFrame()
          }
        }

        const onWindowUp = (upEv: PointerEvent): void => {
          if (!binding.dragging) return
          if (binding.dragPointerId !== null && upEv.pointerId !== binding.dragPointerId) return
          binding.latestX = upEv.clientX
          if (Math.abs(binding.latestX - binding.startX) >= 2) {
            binding.hasMoved = true
          }
          finishDrag(true)
        }

        const onWindowCancel = (cancelEv: PointerEvent): void => {
          if (!binding.dragging) return
          if (binding.dragPointerId !== null && cancelEv.pointerId !== binding.dragPointerId) return
          finishDrag(false)
        }

        if (win) {
          win.addEventListener('pointermove', onWindowMove)
          win.addEventListener('pointerup', onWindowUp)
          win.addEventListener('pointercancel', onWindowCancel)
          binding.windowCleanup = () => {
            win.removeEventListener('pointermove', onWindowMove)
            win.removeEventListener('pointerup', onWindowUp)
            win.removeEventListener('pointercancel', onWindowCancel)
          }
        }
      }

      const onDblClick = (ev: MouseEvent): void => {
        if (disposed) return
        ev.preventDefault()
        ev.stopPropagation()
        if (binding.dragging) {
          finishDrag(false)
        }
        const resetState: ReadingWidthState = { readingWidth: 'standard', readingWidthPx: null }
        currentState = resetState
        applyReadingWidthToDocument(
          doc as unknown as ReadingWidthDocumentLike,
          resetState.readingWidth,
          resetState.readingWidthPx,
        )
        options.onCommit(resetState)
        updateLayout()
      }

      const onWheel = (ev: WheelEvent): void => {
        if (ev.ctrlKey || ev.deltaY === 0) return
        const scrollport = container.querySelector<HTMLElement>('[data-conversation-scroll]')
        if (!scrollport) return
        scrollport.scrollBy({ top: wheelDeltaY(ev, scrollport) })
      }

      rail.addEventListener('pointerdown', onPointerDown)
      rail.addEventListener('dblclick', onDblClick)
      rail.addEventListener('wheel', onWheel, { passive: true })

      return () => {
        rail.removeEventListener('pointerdown', onPointerDown)
        rail.removeEventListener('dblclick', onDblClick)
        rail.removeEventListener('wheel', onWheel)
      }
    }

    const unbindLeft = bindRailEvents(leftRail, 'left')
    const unbindRight = bindRailEvents(rightRail, 'right')

    container.appendChild(leftRail)
    container.appendChild(rightRail)

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(() => {
        updateLayout()
      })
      ro.observe(container)
    }
    ;(binding as { resizeObserver: ResizeObserver | null }).resizeObserver = ro

    binding.cleanup = () => {
      if (binding.dragging) {
        finishDrag(false)
      }
      if (binding.dragRaf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(binding.dragRaf)
        binding.dragRaf = null
      }
      if (binding.windowCleanup) {
        binding.windowCleanup()
        binding.windowCleanup = null
      }
      ro?.disconnect()
      unbindLeft()
      unbindRight()
      try {
        leftRail.remove()
      } catch {
        // ignore
      }
      try {
        rightRail.remove()
      } catch {
        // ignore
      }
      try {
        container.removeAttribute(READING_WIDTH_RAIL_WIRED_ATTR)
      } catch {
        // ignore
      }
    }

    bindings.set(container, binding)
    updateLayout()
  }

  const scanNow = (): void => {
    if (disposed || !doc.body || typeof doc.body.querySelectorAll !== 'function') return
    const containers = doc.body.querySelectorAll<HTMLElement>(CHAT_CONTAINER_SELECTOR)
    const activeSet = new Set(containers)
    for (const [el, binding] of [...bindings.entries()]) {
      if (!activeSet.has(el) || !el.isConnected) {
        binding.cleanup()
        bindings.delete(el)
      }
    }
    for (const container of containers) {
      wireContainer(container)
    }
    updateAllLayouts()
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

  let mutationObserver: MutationObserver | null = null
  if (typeof MutationObserver === 'function' && doc.body) {
    mutationObserver = new MutationObserver((records) => {
      if (disposed) return
      for (const rec of records) {
        if (rec.type === 'attributes') {
          scheduleScan()
          return
        }
        for (const node of [...Array.from(rec.addedNodes), ...Array.from(rec.removedNodes)]) {
          if (node.nodeType !== 1) continue
          const el = node as Element
          if (el.hasAttribute('data-dsh-reading-rail')) continue
          scheduleScan()
          return
        }
      }
    })
    mutationObserver.observe(doc.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-phase', 'data-content-phase', 'role', 'aria-modal', 'hidden', 'aria-hidden'],
    })
  }

  const onWindowResize = (): void => {
    updateAllLayouts()
  }
  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('resize', onWindowResize)
  }

  const syncState = (next: ReadingWidthState): void => {
    currentState = {
      readingWidth: next.readingWidth,
      readingWidthPx: normalizeReadingWidthPx(next.readingWidthPx),
    }
    updateAllLayouts()
  }

  const unsubState = options.subscribeState ? options.subscribeState(syncState) : () => {}

  scanNow()

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    unsubState()
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('resize', onWindowResize)
    }
    if (mutationObserver) {
      mutationObserver.disconnect()
      mutationObserver = null
    }
    if (scanRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scanRaf)
      scanRaf = null
    }
    if (scanTimer !== null) {
      clearTimeout(scanTimer)
      scanTimer = null
    }
    for (const binding of bindings.values()) {
      binding.cleanup()
    }
    bindings.clear()
    try {
      doc.documentElement?.removeAttribute?.('data-reading-width-dragging')
    } catch {
      // ignore
    }
    try {
      doc.getElementById?.(READING_WIDTH_RAIL_STYLE_ID)?.remove?.()
    } catch {
      // ignore
    }
  }

  return { scanNow, syncState, dispose }
}
