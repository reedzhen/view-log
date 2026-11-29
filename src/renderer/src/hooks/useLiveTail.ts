import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import {
  DEFAULT_SENTINEL_CONFIG,
  formatSentinelSummary,
  matchSentinelEntries,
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
import { closeSonarAudio, playLogSonarPulse, playSentinelChime } from '../utils/audio'
import { cleanIpcError } from '../utils/format'

const MAX_TAIL_ENTRIES = 800
const MAX_MERGED_STACK_LINES = 500

function isHeadlessContinuationEntry(entry: LogEntry): boolean {
  return !entry.isJson && !entry.timestamp && (entry.level === 'RAW' || Boolean(entry.stackLines))
}

function mergeIncomingTailEntries(prev: LogEntry[], incoming: LogEntry[]): LogEntry[] {
  if (prev.length === 0 || incoming.length === 0) return [...prev, ...incoming]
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

  if (!canAttachToLast) return [...prev, ...incoming]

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
  return [...prev.slice(0, -1), updatedLast, ...incoming.slice(idx)]
}

interface UseLiveTailOptions {
  logListRef: RefObject<VirtualLogListHandle | null>
  selectedFile: LogFileItem | null
  t: (key: MessageKey, params?: Record<string, string | number>) => string
  onError: (msg: string | null) => void
  showToast: (kind: 'info' | 'error', text: string) => void
}

export function useLiveTail({
  logListRef,
  selectedFile,
  t,
  onError,
  showToast
}: UseLiveTailOptions) {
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
  const lastSonarPulseAtRef = useRef(0)
  const focusTimerRef = useRef<number | null>(null)

  const liveRef = useRef({ tailEntries, tailPaused, sentinelConfig, t, onError })
  liveRef.current = { tailEntries, tailPaused, sentinelConfig, t, onError }

  useEffect(() => {
    return () => {
      closeSonarAudio()
      if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current)
    }
  }, [])

  const focusLogEntryById = useCallback(
    (entryId: string) => {
      setFocusedEntryId(entryId)
      logListRef.current?.scrollToEntryId(entryId)
      if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current)
      focusTimerRef.current = window.setTimeout(() => {
        focusTimerRef.current = null
        setFocusedEntryId((prev) => (prev === entryId ? null : prev))
      }, 2600)
    },
    [logListRef]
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
          const merged = mergeIncomingTailEntries(pausedQueueRef.current, incoming)
          pausedQueueRef.current =
            merged.length > MAX_TAIL_ENTRIES
              ? merged.slice(merged.length - MAX_TAIL_ENTRIES)
              : merged
        } else {
          setTailEntries((prev) => {
            const merged = mergeIncomingTailEntries(prev, incoming)
            return merged.length > MAX_TAIL_ENTRIES
              ? merged.slice(merged.length - MAX_TAIL_ENTRIES)
              : merged
          })
        }

        if (!isInitialBatch) {
          const cfg = cur.sentinelConfig
          let sentinelChimeFired = false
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
            if (!cur.tailPaused) {
              setFocusedEntryId(latest.id)
              if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current)
              focusTimerRef.current = window.setTimeout(() => {
                focusTimerRef.current = null
                setFocusedEntryId((prev) => (prev === latest.id ? null : prev))
              }, 2600)
            }

            if (now - lastSentinelNotifyAtRef.current >= Math.max(1, cfg.cooldownSec) * 1000) {
              lastSentinelNotifyAtRef.current = now
              if (cfg.sound) {
                playSentinelChime()
                sentinelChimeFired = true
              }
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

          if (cfg.sonar && !sentinelChimeFired && !cur.tailPaused && !document.hidden) {
            const now = Date.now()
            let highestLevel: LogLevel = 'INFO'
            for (const entry of incoming) {
              if (entry.level === 'ERRO') {
                highestLevel = 'ERRO'
                break
              }
              if (entry.level === 'WARN') highestLevel = 'WARN'
            }
            if (now - lastSonarPulseAtRef.current >= (highestLevel === 'ERRO' ? 120 : 180)) {
              lastSonarPulseAtRef.current = now
              playLogSonarPulse(highestLevel)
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
  }, [logListRef])

  const updateTailPaused = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      setTailPaused((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next
        if (prev && !resolved) {
          const queued = pausedQueueRef.current
          pausedQueueRef.current = []
          if (queued.length > 0) {
            setTailEntries((entries) => {
              const merged = mergeIncomingTailEntries(entries, queued)
              return merged.length > MAX_TAIL_ENTRIES
                ? merged.slice(merged.length - MAX_TAIL_ENTRIES)
                : merged
            })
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

  const clearTailRuntime = useCallback((clearBuffer: boolean, clearHits: boolean) => {
    tailStartSeqRef.current++
    tailIdRef.current = null
    tailFileRef.current = null
    tailInitialBatchSeenRef.current = false
    pausedQueueRef.current = []
    closeSonarAudio()
    setTailRunning(false)
    setTailMode(false)
    setTailPaused(false)
    if (clearBuffer) setTailEntries([])
    if (clearHits) setSentinelHits([])
  }, [])

  const resetTail = useCallback(() => clearTailRuntime(true, true), [clearTailRuntime])

  const exitTailModeKeepingSnapshot = useCallback((): LogEntry[] => {
    const queued = pausedQueueRef.current
    const base = liveRef.current.tailEntries
    const merged = queued.length > 0 ? mergeIncomingTailEntries(base, queued) : base
    const snapshot =
      merged.length > MAX_TAIL_ENTRIES ? merged.slice(merged.length - MAX_TAIL_ENTRIES) : merged
    clearTailRuntime(true, false)
    return snapshot
  }, [clearTailRuntime])

  const stopTailIfRunning = useCallback(async () => {
    clearTailRuntime(false, false)
    try {
      await window.viewLog.stopTail()
    } catch {
      // ignore
    }
  }, [clearTailRuntime])

  const startTailForFile = useCallback(async (file: LogFileItem): Promise<boolean> => {
    const seq = ++tailStartSeqRef.current
    tailIdRef.current = null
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
        initialLines: 100
      })
      if (seq !== tailStartSeqRef.current) return false
      tailIdRef.current = tailId
      setTailRunning(true)
      return true
    } catch (err) {
      if (seq !== tailStartSeqRef.current) return false
      tailFileRef.current = null
      setTailMode(false)
      setTailRunning(false)
      if (!isCancelledIpcError(err)) liveRef.current.onError(cleanIpcError(err))
      return false
    }
  }, [])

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
      setSentinelConfig(nextConfig)
      return !tailIdRef.current || tailFileRef.current !== file.relativePath
        ? startTailForFile(file)
        : true
    },
    [startTailForFile]
  )

  const handleTestSentinel = useCallback(() => {
    if (sentinelConfig.sound) playSentinelChime()
    void window.viewLog.notifySentinel?.({
      title: t('app.sentinelTestTitle', {
        file: selectedFile?.name ?? t('app.sentinelTestFallbackFile')
      }),
      body: t('app.sentinelTestBody')
    })
    showToast('info', t('app.sentinelTestToast'))
  }, [sentinelConfig.sound, selectedFile?.name, showToast, t])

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
    watchRegressionForFile,
    handleTestSentinel
  }
}
