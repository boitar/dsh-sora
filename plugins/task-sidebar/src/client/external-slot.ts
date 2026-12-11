/**
 * Safe third-party DSH child slot bridge (`sidebar.session.row.leading` /
 * `.trailing` / `.hover`) with cached hook wrappers and an isolated React
 * ErrorBoundary so third-party decorations never crash `sidebar.workspaces`.
 *
 * @module @dsh-sora/dsh-task-sidebar/client/external-slot
 */

import {
  type KeyedObservableSourceLike,
  type LocaleServiceLike,
  type ObservableSourceLike,
  type ReactLike,
  type SlotPropsLike,
  type SlotRegistryLike,
  type StoredSlotEntryLike,
} from './react-bridge.ts'

function standardHookPropName(name: string): string {
  if (!name) return 'use'
  return `use${name[0]!.toUpperCase()}${name.slice(1)}`
}

function createObservableHook(React: ReactLike, source: ObservableSourceLike) {
  const subscribe = (fn: () => void): (() => void) => {
    if (typeof source?.subscribe !== 'function') return () => {}
    const off = source.subscribe(fn)
    return typeof off === 'function' ? off : () => {}
  }
  const getSnap = (): unknown =>
    typeof source?.getSnapshot === 'function' ? source.getSnapshot() : undefined
  return function useObservable(selector?: (snap: unknown) => unknown): unknown {
    const raw =
      typeof React.useSyncExternalStore === 'function'
        ? React.useSyncExternalStore(subscribe, getSnap, getSnap)
        : getSnap()
    return typeof selector === 'function' ? selector(raw) : raw
  }
}

function createKeyedObservableHook(React: ReactLike, source: KeyedObservableSourceLike) {
  return function useKeyedObservable(key: string, selector?: (snap: unknown) => unknown): unknown {
    const subscribe = React.useCallback(
      (fn: () => void): (() => void) => {
        if (typeof source?.subscribe !== 'function') return () => {}
        const off = source.subscribe(key, fn)
        return typeof off === 'function' ? off : () => {}
      },
      [key],
    )
    const getSnap = React.useCallback(
      (): unknown => (typeof source?.getSnapshot === 'function' ? source.getSnapshot(key) : undefined),
      [key],
    )
    const raw =
      typeof React.useSyncExternalStore === 'function'
        ? React.useSyncExternalStore(subscribe, getSnap, getSnap)
        : getSnap()
    return typeof selector === 'function' ? selector(raw) : raw
  }
}

const resolvedEntryPropsCache = new WeakMap<object, Record<string, unknown>>()

/**
 * Resolve and cache injected props & `hooks` / `keyedHooks` -> `use<Name>` bindings
 * for a third-party DSH child slot entry (matching `dsh-client-ui-renderer` contract).
 */
export function resolveExternalEntryProps(
  React: ReactLike,
  entry: StoredSlotEntryLike,
  localeSvc?: LocaleServiceLike,
): Record<string, unknown> {
  const cached = resolvedEntryPropsCache.get(entry as unknown as object)
  if (cached) return cached

  const rawInject = entry.inject ?? entry.options?.inject
  const face =
    typeof rawInject === 'function'
      ? rawInject()
      : rawInject && typeof rawInject === 'object'
        ? rawInject
        : {}

  const bound: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(face)) {
    if (k === 'hooks' || k === 'keyedHooks') continue
    bound[k] = v
  }
  const hooksMap = face.hooks as Record<string, ObservableSourceLike> | undefined
  if (hooksMap && typeof hooksMap === 'object') {
    for (const [hookKey, source] of Object.entries(hooksMap)) {
      if (source && typeof source === 'object') {
        bound[standardHookPropName(hookKey)] = createObservableHook(React, source)
      }
    }
  }
  const keyedHooksMap = face.keyedHooks as Record<string, KeyedObservableSourceLike> | undefined
  if (keyedHooksMap && typeof keyedHooksMap === 'object') {
    for (const [hookKey, source] of Object.entries(keyedHooksMap)) {
      if (source && typeof source === 'object') {
        bound[standardHookPropName(hookKey)] = createKeyedObservableHook(React, source)
      }
    }
  }

  const localeNs = entry.locale ?? entry.options?.locale
  if (typeof localeNs === 'string' && localeNs && typeof localeSvc?.bind === 'function') {
    bound.t = localeSvc.bind(localeNs)
  }
  resolvedEntryPropsCache.set(entry as unknown as object, bound)
  return bound
}

const boundaryClassCache = new WeakMap<object, unknown>()

function getExternalSlotBoundary(React: ReactLike): unknown {
  const cached = boundaryClassCache.get(React as unknown as object)
  if (cached) return cached
  const BaseComponent = React.Component
  if (typeof BaseComponent !== 'function') {
    const Passthrough = (props: { readonly children?: unknown }) => props.children ?? null
    boundaryClassCache.set(React as unknown as object, Passthrough)
    return Passthrough
  }
  class ExternalSlotBoundary extends BaseComponent {
    static getDerivedStateFromError(): Record<string, unknown> {
      return { hasError: true }
    }
    constructor(props: Record<string, unknown>) {
      super(props)
      this.state = { hasError: false }
    }
    componentDidCatch(): void {
      // Strictly isolate third-party row decoration render errors so they never
      // crash or abdicate `sidebar.workspaces`.
    }
    render(): unknown {
      if (this.state?.hasError) return null
      return this.props.children ?? null
    }
  }
  boundaryClassCache.set(React as unknown as object, ExternalSlotBoundary)
  return ExternalSlotBoundary
}

/**
 * Safely render third-party entries registered on already-declared DSH child slots
 * without re-declaring those slots on our `sidebar.workspaces` override.
 */
export function ExternalRowSlot(props: {
  readonly React: ReactLike
  readonly slots: SlotRegistryLike
  readonly localeSvc?: LocaleServiceLike
  readonly parentSlotProps?: SlotPropsLike
  readonly slotName: string
  readonly sessionId: string
}): unknown {
  const { React, slots, localeSvc, parentSlotProps, slotName, sessionId } = props
  const [, setTick] = React.useState(0)

  React.useEffect(() => {
    if (typeof slots.subscribe !== 'function') return
    return slots.subscribe(slotName, () => {
      setTick((n) => n + 1)
    })
  }, [slots, slotName])

  const rawEntries =
    typeof slots.entriesOfSlot === 'function'
      ? slots.entriesOfSlot(slotName)
      : typeof slots.entries === 'function'
        ? slots.entries(slotName)
        : []

  if (!rawEntries || rawEntries.length === 0) return null

  const sorted = [...rawEntries].sort(
    (a, b) => (a.options?.order ?? 0) - (b.options?.order ?? 0),
  )

  const inherited: Record<string, unknown> = {}
  if (parentSlotProps) {
    if (typeof parentSlotProps.useSessions === 'function') inherited.useSessions = parentSlotProps.useSessions
    if (typeof parentSlotProps.useSessionStatus === 'function') inherited.useSessionStatus = parentSlotProps.useSessionStatus
    if (typeof parentSlotProps.useWorkspaces === 'function') inherited.useWorkspaces = parentSlotProps.useWorkspaces
    if (typeof parentSlotProps.usePanelInfo === 'function') inherited.usePanelInfo = parentSlotProps.usePanelInfo
    if (typeof parentSlotProps.useContextMenu === 'function') inherited.useContextMenu = parentSlotProps.useContextMenu
    if (typeof parentSlotProps.renderFactorySlot === 'function') inherited.renderFactorySlot = parentSlotProps.renderFactorySlot
  }

  const Boundary = getExternalSlotBoundary(React)
  const rendered: unknown[] = []
  for (let i = 0; i < sorted.length; i++) {
    const entry = sorted[i]
    const Comp = entry?.component
    if (typeof Comp !== 'function') continue
    try {
      const injected = resolveExternalEntryProps(React, entry, localeSvc)
      const entryKey = entry.options?.id ?? `${slotName}-${i}`
      const child = React.createElement(Comp, {
        ...inherited,
        sessionId,
        ...injected,
      })
      if (child !== null && child !== undefined) {
        rendered.push(React.createElement(Boundary, { key: entryKey }, child))
      }
    } catch {
      // Isolate third-party row decoration failures
    }
  }

  if (rendered.length === 0) return null
  return React.createElement('span', { className: 'dsh-ts-ext-slot', 'data-ext-slot': slotName }, ...rendered)
}
