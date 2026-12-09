import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import {
  DEFAULT_SENTINEL_CONFIG,
  formatSentinelSummary,
  matchSentinelEntries,
  resetSentinelConfig,
  type SentinelConfig,
  type SentinelHit
} from '../../../shared/sentinel'
import {
  isCancelledIpcError,
  type LogEntry,
  type LogFileItem,
  type LogLevel,
  type TailEvent
} from '../../../shared/types'
import type { VirtualLogListHandle } from '../components/VirtualLogList'
import type { MessageKey } from '../i18n'
import { closeAudioContext, playSentinelChime } from '../utils/audio'
import { cleanIpcError } from '../utils/format'

const MAX_TAIL_ENTRIES = 800
const MAX_MERGED_STACK_LINES = 500
const SENTINEL_NOTIFY_COOLDOWN_MS = 5_000

function isHeadlessContinuationEntry(entry: LogEntry): boolean {
  return !entry.isJson && !entry.timestamp && (entry.level === 'RAW' || Boolean(entry.stackLines))
}

function trimTailEntries(entries: LogEntry[]): LogEntry[] {
  return entries.length > MAX_TAIL_ENTRIES
    ? entries.slice(entries.length - MAX_TAIL_ENTRIES)
    : entries
}

function mergeIncomingTailEntries(prev: LogEntry[], incoming: LogEntry[]): LogEntry[] {
  if (prev.length === 0 || incoming.length === 0) return trimTailEntries([...prev, ...incoming])
  const last = prev[prev.length - 1]
  const canAttachToLast =
    !last.isJson &&
    last.level !== 'RAW' &&
    Boolean(last.timestamp) &&
    (last.stackLines?.length ?? 0) < MAX_MERGED_STACK_LINES &&
    incoming[0].sourceFile === last.sourceFile &&
    incoming[0].startLine >= last.endLine &&
    incoming[0].startLine <= last.endLine + 2 &&
    isHeadlessContinuationEntry(incoming[0])

  if (!canAttachToLast) return trimTailEntries([...prev, ...incoming])

  const extraLines: string[] = [...(last.stackLines ?? [])]
  let endLine = last.endLine
  let idx = 0
  while (
    idx < incoming.length &&
    incoming[idx].sourceFile === last.sourceFile &&
    isHeadlessContinuationEntry(incoming[idx]) &&
    extraLines.length < MAX_MERGED_STACK_LINES
  ) {
    const item = incoming[idx]
    if (item.rawHeader !== undefined) extraLines.push(item.rawHeader)
    if (item.stackLines) extraLines.push(...item.stackLines)
    endLine = Math.max(endLine, item.endLine)
    idx++
  }

  const updatedLast: LogEntry = { ...last, endLine, stackLines: extraLines }
  return trimTailEntries([...prev.slice(0, -1), updatedLast, ...incoming.slice(idx)])
}

interface UseLiveTailOptions {
  logListRef: RefObject<VirtualLogListHandle | null>
  t: (key: MessageKey, params?: Record<string, string | number>) => string
  onError: (msg: string | null) => void
}

export function useLiveTail({ logListRef, t, onError }: UseLiveTailOptions) {
  const [tailMode, setTailMode] = useState(false)
  const [tailRunning, setTailRunning] = useState(false)
  const [tailPaused, setTailPaused] = useState(false)
  const [tailEntries, setTailEntries] = useState<LogEntry[]>([])
  const [sentinelConfig, setSentinelConfig] = useState<SentinelConfig>(DEFAULT_SENTINEL_CONFIG)
  const [sentinelHits, setSentinelHits] = useState<SentinelHit[]>([])
  const [focusedEntryId, setFocusedEntryId] = useState<string | null>(null)

  const tailIdRef = useRef<string | null>(null)
  const tailFileRef = useRef<string | null>(null)
  const tailStartSeqRef = useRef(0)
  const tailInitialBatchSeenRef = useRef(false)
  const pausedQueueRef = useRef<LogEntry[]>([])
  const lastSentinelNotifyAtRef = useRef(0)
  const focusTimerRef = useRef<number | null>(null)

  const liveRef = useRef({ tailEntries, tailPaused, sentinelConfig, t, onError })
  liveRef.current = { tailEntries, tailPaused, sentinelConfig, t, onError }

  useEffect(() => {
    return () => {
      closeAudioContext()
      if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current)
    }
  }, [])

  const flashFocusedEntry = useCallback((entryId: string) => {
    setFocusedEntryId(entryId)
    if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current)
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = null
      setFocusedEntryId((prev) => (prev === entryId ? null : prev))
    }, 2600)
  }, [])

  const focusLogEntryById = useCallback(
    (entryId: string) => {
      logListRef.current?.scrollToEntryId(entryId)
      flashFocusedEntry(entryId)
    },
    [logListRef, flashFocusedEntry]
  )

  useEffect(() => {
    const unsub = window.viewLog.onSentinelFocusEntry?.(focusLogEntryById)
    return () => unsub?.()
  }, [focusLogEntryById])

  useEffect(() => {
    return window.viewLog.onTailEvent((event: TailEvent) => {
      if (!tailIdRef.current || event.tailId !== tailIdRef.current) return
      const cur = liveRef.current

      if (event.type === 'entries' && event.entries && event.entries.length > 0) {
        const incoming = event.entries
        const isInitialBatch = !tailInitialBatchSeenRef.current
        if (isInitialBatch) {
          tailInitialBatchSeenRef.current = true
        }

        if (cur.tailPaused && !isInitialBatch) {
          pausedQueueRef.current = mergeIncomingTailEntries(pausedQueueRef.current, incoming)
        } else {
          setTailEntries((prev) => mergeIncomingTailEntries(prev, incoming))
        }

        if (!isInitialBatch) {
          const cfg = cur.sentinelConfig
          const matched = matchSentinelEntries(incoming, cfg)
          if (matched.length > 0) {
            const latest = matched[matched.length - 1]
            const now = Date.now()
            const newHits: SentinelHit[] = matched.map((m) => ({
              id: `${m.id}-${now}`,
              entryId: m.id,
              time: m.displayTime || new Date().toTimeString().slice(0, 8),
              level: m.level,
              summary: formatSentinelSummary(m)
            }))
            setSentinelHits((prev) => [...newHits.reverse(), ...prev].slice(0, 50))
            if (!cur.tailPaused) flashFocusedEntry(latest.id)

            if (now - lastSentinelNotifyAtRef.current >= SENTINEL_NOTIFY_COOLDOWN_MS) {
              lastSentinelNotifyAtRef.current = now
              if (cfg.sound) playSentinelChime()
              const summary = formatSentinelSummary(latest)
              void window.viewLog.notifySentinel?.({
                title: cur.t('app.sentinelHitTitle', { level: latest.level, file: event.file }),
                body:
                  matched.length > 1
                    ? cur.t('app.sentinelHitBatch', { summary, count: matched.length })
                    : summary,
                entryId: latest.id
              })
            }
          }
        }

        if (!cur.tailPaused) logListRef.current?.scrollToBottom()
      } else if (event.type === 'status') {
        setTailRunning(event.status === 'started')
      } else if (event.type === 'error' && event.error) {
        cur.onError(cur.t('app.tailError', { error: event.error }))
      }
    })
  }, [logListRef, flashFocusedEntry])

  const updateTailPaused = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      setTailPaused((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next
        if (prev && !resolved) {
          const queued = pausedQueueRef.current
          pausedQueueRef.current = []
          if (queued.length > 0) {
            setTailEntries((entries) => mergeIncomingTailEntries(entries, queued))
          }
          logListRef.current?.scrollToBottom()
        }
        return resolved
      })
    },
    [logListRef]
  )

  const clearTailBuffer = useCallback(() => {
    pausedQueueRef.current = []
    setTailEntries([])
  }, [])

  const clearTailRuntime = useCallback((clearBuffer: boolean) => {
    tailStartSeqRef.current++
    tailIdRef.current = null
    tailFileRef.current = null
    tailInitialBatchSeenRef.current = false
    pausedQueueRef.current = []
    lastSentinelNotifyAtRef.current = 0
    closeAudioContext()
    setTailRunning(false)
    setTailMode(false)
    setTailPaused(false)
    if (clearBuffer) setTailEntries([])
    setSentinelHits([])
    setSentinelConfig((prev) => {
      const next = resetSentinelConfig(prev)
      liveRef.current.sentinelConfig = next
      return next
    })
  }, [])

  const resetTail = useCallback(() => clearTailRuntime(true), [clearTailRuntime])

  const exitTailModeKeepingSnapshot = useCallback((): LogEntry[] => {
    const queued = pausedQueueRef.current
    const base = liveRef.current.tailEntries
    const snapshot = queued.length > 0 ? mergeIncomingTailEntries(base, queued) : trimTailEntries(base)
    clearTailRuntime(true)
    return snapshot
  }, [clearTailRuntime])

  const stopTailIfRunning = useCallback(async () => {
    clearTailRuntime(false)
    try {
      await window.viewLog.stopTail()
    } catch {
      // ignore
    }
  }, [clearTailRuntime])

  const startTailForFile = useCallback(
    async (file: LogFileItem): Promise<boolean> => {
      const seq = ++tailStartSeqRef.current
      const clientTailId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `tail-${Date.now()}-${seq}`
      // Pre-assign tailIdRef before invoking IPC so synchronous initial snapshots
      // (LocalLogSource) are never dropped before startTail resolves.
      tailIdRef.current = clientTailId
      tailFileRef.current = file.relativePath
      setTailEntries([])
      setSentinelHits([])
      tailInitialBatchSeenRef.current = false
      setTailMode(true)
      setTailPaused(false)
      liveRef.current.onError(null)
      try {
        const { tailId } = await window.viewLog.startTail({
          file: file.relativePath,
          initialLines: 100,
          tailId: clientTailId
        })
        if (seq !== tailStartSeqRef.current) return false
        tailIdRef.current = tailId
        setTailRunning(true)
        return true
      } catch (err) {
        if (seq !== tailStartSeqRef.current) return false
        clearTailRuntime(true)
        if (!isCancelledIpcError(err)) liveRef.current.onError(cleanIpcError(err))
        return false
      }
    },
    [clearTailRuntime]
  )

  const watchRegressionForFile = useCallback(
    async (file: LogFileItem, rule: { level: LogLevel; keyword: string }): Promise<boolean> => {
      if (file.isGzip) return false
      const nextConfig: SentinelConfig = {
        ...liveRef.current.sentinelConfig,
        enabled: true,
        levels: [rule.level],
        keyword: rule.keyword.trim(),
        isRegex: false
      }
      liveRef.current.sentinelConfig = nextConfig
      lastSentinelNotifyAtRef.current = 0
      setSentinelHits([])
      setSentinelConfig(nextConfig)
      return !tailIdRef.current || tailFileRef.current !== file.relativePath
        ? startTailForFile(file)
        : true
    },
    [startTailForFile]
  )

  return {
    tailMode,
    tailRunning,
    tailPaused,
    setTailPaused: updateTailPaused,
    tailEntries,
    clearTailBuffer,
    sentinelConfig,
    setSentinelConfig,
    sentinelHits,
    setSentinelHits,
    focusedEntryId,
    focusLogEntryById,
    resetTail,
    exitTailModeKeepingSnapshot,
    stopTailIfRunning,
    startTailForFile,
    watchRegressionForFile
  }
}
