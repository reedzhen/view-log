import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode
} from 'react'
import type { LogEntry } from '../../../shared/types'

export interface VirtualLogListHandle {
  scrollToTop: () => void
  scrollToBottom: () => void
  scrollToEntryId: (entryId: string) => void
}

interface VirtualLogListProps {
  entries: LogEntry[]
  resetKey?: string
  focusedEntryId?: string | null
  header?: ReactNode
  footer?: ReactNode
  emptyOrLoading?: ReactNode
  renderRow: (entry: LogEntry, isFocused: boolean) => ReactNode
}

const DEFAULT_ROW_HEIGHT = 42
const OVERSCAN = 12
const VIRTUALIZE_THRESHOLD = 80
const MAX_STALE_HEIGHT_CACHE = 2000

interface VirtualRowProps {
  entry: LogEntry
  isFocused: boolean
  renderRow: (entry: LogEntry, isFocused: boolean) => ReactNode
  observerRef: MutableRefObject<ResizeObserver | null>
  rowNodesRef: MutableRefObject<Map<string, HTMLElement>>
}

/**
 * Stable row wrapper that attaches/detaches ResizeObserver only on actual mount/unmount,
 * eliminating per-render ref-callback thrashing during scrolling or typing.
 */
const VirtualRow = memo(function VirtualRow({
  entry,
  isFocused,
  renderRow,
  observerRef,
  rowNodesRef
}: VirtualRowProps): React.JSX.Element {
  const id = entry.id
  const nodeRef = useRef<HTMLDivElement | null>(null)

  useLayoutEffect(() => {
    const node = nodeRef.current
    if (!node) return
    rowNodesRef.current.set(id, node)
    observerRef.current?.observe(node)
    return () => {
      observerRef.current?.unobserve(node)
      if (rowNodesRef.current.get(id) === node) {
        rowNodesRef.current.delete(id)
      }
    }
  }, [id, observerRef, rowNodesRef])

  return (
    <div ref={nodeRef} data-vrow-id={id}>
      {renderRow(entry, isFocused)}
    </div>
  )
})

export const VirtualLogList = memo(
  forwardRef<VirtualLogListHandle, VirtualLogListProps>(function VirtualLogList(
    { entries, resetKey, focusedEntryId = null, header, footer, emptyOrLoading, renderRow },
    ref
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null)
    const heightsRef = useRef<Map<string, number>>(new Map())
    const rowNodesRef = useRef<Map<string, HTMLElement>>(new Map())
    const observerRef = useRef<ResizeObserver | null>(null)

    const [scrollTop, setScrollTop] = useState(0)
    const [viewportHeight, setViewportHeight] = useState(720)
    const [measureTick, setMeasureTick] = useState(0)
    const rafScrollRef = useRef<number | null>(null)
    const scrollBottomRafRef = useRef<{ outer: number | null; inner: number | null }>({
      outer: null,
      inner: null
    })
    const alignTimerRef = useRef<number | null>(null)

    const cancelScrollBottomRaf = useCallback(() => {
      if (scrollBottomRafRef.current.outer !== null) {
        cancelAnimationFrame(scrollBottomRafRef.current.outer)
        scrollBottomRafRef.current.outer = null
      }
      if (scrollBottomRafRef.current.inner !== null) {
        cancelAnimationFrame(scrollBottomRafRef.current.inner)
        scrollBottomRafRef.current.inner = null
      }
    }, [])

    // Clear measured height cache and scroll offset when switching files
    useEffect(() => {
      heightsRef.current.clear()
      if (containerRef.current) containerRef.current.scrollTop = 0
      setScrollTop(0)
      setMeasureTick((v) => v + 1)
    }, [resetKey])

    // Prune evicted height cache keys during long Tail sessions or repeated searches on the same file
    useEffect(() => {
      const cache = heightsRef.current
      if (cache.size <= Math.max(MAX_STALE_HEIGHT_CACHE, entries.length * 2)) return
      const activeIds = new Set<string>()
      for (const e of entries) activeIds.add(e.id)
      for (const id of cache.keys()) {
        if (!activeIds.has(id)) {
          cache.delete(id)
        }
      }
    }, [entries])

    // Track scroll container viewport height
    useEffect(() => {
      const el = containerRef.current
      if (!el) return
      const updateHeight = (): void => {
        if (el.clientHeight > 0) setViewportHeight(el.clientHeight)
      }
      updateHeight()
      const ro = new ResizeObserver(updateHeight)
      ro.observe(el)
      return () => ro.disconnect()
    }, [])

    // Single shared ResizeObserver for all currently mounted virtual rows
    useEffect(() => {
      let pendingRaf: number | null = null
      const ro = new ResizeObserver((observed) => {
        let changed = false
        for (const item of observed) {
          const id = (item.target as HTMLElement).dataset.vrowId
          if (!id) continue
          const nextH = Math.ceil(item.borderBoxSize?.[0]?.blockSize ?? item.contentRect.height)
          if (nextH > 0 && heightsRef.current.get(id) !== nextH) {
            heightsRef.current.set(id, nextH)
            changed = true
          }
        }
        if (changed && pendingRaf === null) {
          pendingRaf = requestAnimationFrame(() => {
            pendingRaf = null
            setMeasureTick((v) => v + 1)
          })
        }
      })
      observerRef.current = ro
      for (const node of rowNodesRef.current.values()) {
        ro.observe(node)
      }
      return () => {
        if (pendingRaf !== null) cancelAnimationFrame(pendingRaf)
        ro.disconnect()
        observerRef.current = null
      }
    }, [])

    const shouldVirtualize = entries.length > VIRTUALIZE_THRESHOLD

    // Compute prefix offsets for binary search & total height
    const { offsets, totalHeight } = useMemo(() => {
      void measureTick
      const n = entries.length
      const offs = new Float64Array(n + 1)
      let acc = 0
      const cache = heightsRef.current
      for (let i = 0; i < n; i++) {
        offs[i] = acc
        acc += cache.get(entries[i].id) ?? DEFAULT_ROW_HEIGHT
      }
      offs[n] = acc
      return { offsets: offs, totalHeight: acc }
    }, [entries, measureTick])

    const { startIdx, endIdx } = useMemo(() => {
      const n = entries.length
      if (!shouldVirtualize || n === 0) {
        return { startIdx: 0, endIdx: n }
      }
      const effectiveScrollTop = Math.min(scrollTop, Math.max(0, totalHeight - viewportHeight))
      let lo = 0
      let hi = n - 1
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (offsets[mid + 1] <= effectiveScrollTop) {
          lo = mid + 1
        } else {
          hi = mid
        }
      }
      const start = Math.max(0, lo - OVERSCAN)
      const viewBottom = effectiveScrollTop + viewportHeight
      let end = lo
      while (end < n && offsets[end] < viewBottom) {
        end++
      }
      return { startIdx: start, endIdx: Math.min(n, end + OVERSCAN) }
    }, [entries.length, shouldVirtualize, offsets, totalHeight, scrollTop, viewportHeight])

    const handleScroll = useCallback(() => {
      if (!shouldVirtualize) {
        setScrollTop((prev) => (prev === 0 ? prev : 0))
        return
      }
      if (rafScrollRef.current !== null) return
      rafScrollRef.current = requestAnimationFrame(() => {
        rafScrollRef.current = null
        if (containerRef.current) {
          setScrollTop(containerRef.current.scrollTop)
        }
      })
    }, [shouldVirtualize])

    useEffect(() => {
      return () => {
        if (rafScrollRef.current !== null) {
          cancelAnimationFrame(rafScrollRef.current)
        }
        cancelScrollBottomRaf()
        if (alignTimerRef.current !== null) {
          window.clearTimeout(alignTimerRef.current)
        }
      }
    }, [cancelScrollBottomRaf])

    useImperativeHandle(
      ref,
      () => ({
        scrollToTop: () => {
          cancelScrollBottomRaf()
          requestAnimationFrame(() => {
            if (containerRef.current) {
              containerRef.current.scrollTop = 0
              setScrollTop(0)
            }
          })
        },
        scrollToBottom: () => {
          cancelScrollBottomRaf()
          scrollBottomRafRef.current.outer = requestAnimationFrame(() => {
            scrollBottomRafRef.current.outer = null
            const apply = (): void => {
              if (!containerRef.current) return
              containerRef.current.scrollTop = containerRef.current.scrollHeight
              setScrollTop(containerRef.current.scrollTop)
            }
            apply()
            scrollBottomRafRef.current.inner = requestAnimationFrame(() => {
              scrollBottomRafRef.current.inner = null
              apply()
            })
          })
        },
        scrollToEntryId: (entryId: string) => {
          const idx = entries.findIndex((e) => e.id === entryId)
          if (idx === -1) return
          const container = containerRef.current
          if (!container) return
          cancelScrollBottomRaf()
          if (rafScrollRef.current !== null) {
            cancelAnimationFrame(rafScrollRef.current)
            rafScrollRef.current = null
          }
          if (alignTimerRef.current !== null) {
            window.clearTimeout(alignTimerRef.current)
            alignTimerRef.current = null
          }
          if (shouldVirtualize) {
            const targetTop = Math.max(0, offsets[idx] - viewportHeight / 3)
            container.scrollTop = targetTop
            setScrollTop(targetTop)
          }
          const centerOnce = (): boolean => {
            const el = container.querySelector<HTMLElement>(
              `[data-entry-id="${CSS.escape(entryId)}"]`
            )
            if (!el) return false
            el.scrollIntoView({ behavior: 'auto', block: 'center' })
            setScrollTop(container.scrollTop)
            return true
          }
          const alignTarget = (retries: number): void => {
            requestAnimationFrame(() => {
              if (centerOnce()) {
                // Re-center once after ResizeObserver settles wrapped-row heights above target
                alignTimerRef.current = window.setTimeout(() => {
                  alignTimerRef.current = null
                  centerOnce()
                }, 80)
                return
              }
              if (retries > 0) {
                alignTarget(retries - 1)
              }
            })
          }
          alignTarget(2)
        }
      }),
      [entries, offsets, shouldVirtualize, viewportHeight, cancelScrollBottomRaf]
    )

    const visibleSlice = shouldVirtualize ? entries.slice(startIdx, endIdx) : entries
    const topSpacer = shouldVirtualize ? offsets[startIdx] : 0
    const bottomSpacer = shouldVirtualize ? Math.max(0, totalHeight - offsets[endIdx]) : 0

    return (
      <div
        ref={containerRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        {header}
        {emptyOrLoading ?? (
          <div>
            {topSpacer > 0 && <div style={{ height: `${topSpacer}px` }} aria-hidden="true" />}
            {visibleSlice.map((entry) => {
              const isFocused = focusedEntryId !== null && entry.id === focusedEntryId
              return shouldVirtualize ? (
                <VirtualRow
                  key={entry.id}
                  entry={entry}
                  isFocused={isFocused}
                  renderRow={renderRow}
                  observerRef={observerRef}
                  rowNodesRef={rowNodesRef}
                />
              ) : (
                <div key={entry.id}>{renderRow(entry, isFocused)}</div>
              )
            })}
            {bottomSpacer > 0 && <div style={{ height: `${bottomSpacer}px` }} aria-hidden="true" />}
            {footer}
          </div>
        )}
      </div>
    )
  })
)
