import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import {
  ArrowDown,
  ArrowUp,
  FileArrowDown,
  FileMagnifyingGlass,
  WarningCircle
} from '@phosphor-icons/react'
import { compileHighlightRegex } from '../../shared/logEntry'
import { formatPositiveQuery, type FieldPickMode } from '../../shared/searchQuery'
import {
  isCancelledIpcError,
  profileNeedsPasswordPrompt,
  type AppUpdateState,
  type BuildDebugBriefRequest,
  type ConnectionStatus,
  type DateGroup,
  type IssueCluster,
  type LogEntry,
  type LogFileItem,
  type McpRuntimeState,
  type ServerProfile,
  type TraceSearchResponse
} from '../../shared/types'
import type { ConnectionModalIntent } from './components/ConnectionModal'
import { ConnectionSwitcher } from './components/ConnectionSwitcher'
import type { ContextTarget } from './components/ContextDrawer'
import { DateFileSidebar } from './components/DateFileSidebar'
import type {
  GlobalSearchOpenFileOptions,
  GlobalSearchSessionSnapshot
} from './components/GlobalSearchDrawer'
import { LogEntryRow, LogViewerProvider, type LogViewerContextValue } from './components/LogEntryRow'
import { LogToolbar } from './components/LogToolbar'
import { QuickDecodePopover } from './components/QuickDecodePopover'
import type { SettingsTab } from './components/SettingsModal'
import { TailWatchPill } from './components/TailWatchPill'
import { TimeJumpPopover } from './components/TimeJumpPopover'
import { TimelineSparkline } from './components/TimelineSparkline'
import { TitleBar } from './components/TitleBar'
import { VirtualLogList, type VirtualLogListHandle } from './components/VirtualLogList'
import { WelcomeScreen } from './components/WelcomeScreen'
import { useAppLayout } from './hooks/useAppLayout'
import { useAsyncDrawer } from './hooks/useAsyncDrawer'
import { useIssueAnalysis } from './hooks/useIssueAnalysis'
import { useLiveTail } from './hooks/useLiveTail'
import { MAX_BROWSE_ENTRIES, useLogWorkspace } from './hooks/useLogWorkspace'
import { useI18n } from './i18n'
import { profileToConnectInput } from './components/connection/formHelpers'
import { getIdeDisplayLabel } from './utils/constants'
import { cleanIpcError, copyToClipboard, formatBytes } from './utils/format'

const LazyConnectionModal = lazy(() =>
  import('./components/ConnectionModal').then((m) => ({ default: m.ConnectionModal }))
)
const LazySettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal }))
)
const LazyTraceDrawer = lazy(() =>
  import('./components/TraceDrawer').then((m) => ({ default: m.TraceDrawer }))
)
const LazyContextDrawer = lazy(() =>
  import('./components/ContextDrawer').then((m) => ({ default: m.ContextDrawer }))
)
const LazyIssueSummaryDrawer = lazy(() =>
  import('./components/IssueSummaryDrawer').then((m) => ({ default: m.IssueSummaryDrawer }))
)
const LazyGlobalSearchDrawer = lazy(() =>
  import('./components/GlobalSearchDrawer').then((m) => ({ default: m.GlobalSearchDrawer }))
)

const MIN_REFRESH_SPIN_MS = 500
const LAZY_UNMOUNT_DELAY_MS = 300

function findFileInGroups(
  groups: readonly DateGroup[],
  relativePath: string
): { file: LogFileItem; group: DateGroup } | null {
  for (const group of groups) {
    const file = group.files.find((f) => f.relativePath === relativePath)
    if (file) return { file, group }
  }
  return null
}

/**
 * Mounts lazy modals/drawers on demand and fully unmounts their Fiber subtree after close
 * transitions complete (`300 ms` > `SlideOverDrawer` `240 ms` exit), releasing internal state and hooks.
 */
function LazyMount({
  active,
  onExited,
  children
}: {
  active: boolean
  onExited?: () => void
  children: ReactNode
}): React.JSX.Element | null {
  const [mounted, setMounted] = useState(active)
  const onExitedRef = useRef(onExited)
  onExitedRef.current = onExited
  if (active && !mounted) setMounted(true)

  useEffect(() => {
    if (active || !mounted) return
    const timer = window.setTimeout(() => {
      setMounted(false)
      onExitedRef.current?.()
    }, LAZY_UNMOUNT_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [active, mounted])

  return mounted ? <Suspense fallback={null}>{children}</Suspense> : null
}

export default function App(): React.JSX.Element {
  const { locale, t } = useI18n()

  const [homeOpen, setHomeOpen] = useState(false)
  const [settingsModal, setSettingsModal] = useState<{ open: boolean; tab: SettingsTab }>({
    open: false,
    tab: 'general'
  })
  const [mcpState, setMcpState] = useState<McpRuntimeState | null>(null)
  const [updateState, setUpdateState] = useState<AppUpdateState | null>(null)
  const [connectModal, setConnectModal] = useState<{
    open: boolean
    profileId?: string | null
    intent?: ConnectionModalIntent
    focusSection?: 'ide' | null
  }>({ open: false })

  const [profiles, setProfiles] = useState<ServerProfile[]>([])
  const [status, setStatus] = useState<ConnectionStatus>({ connected: false })
  const layout = useAppLayout()
  const [dateGroups, setDateGroups] = useState<DateGroup[]>([])
  const [filesLoading, setFilesLoading] = useState(false)
  const [manualRefreshing, setManualRefreshing] = useState(false)
  const [viewError, setViewError] = useState<string | null>(null)
  const refreshSpinTimerRef = useRef<number | null>(null)
  const refreshReqSeqRef = useRef(0)

  const [selectedFile, setSelectedFile] = useState<LogFileItem | null>(null)
  const [selectedDateGroup, setSelectedDateGroup] = useState<DateGroup | null>(null)

  const [toast, setToast] = useState<{ kind: 'info' | 'error'; text: string } | null>(null)
  const toastTimerRef = useRef<number | null>(null)

  const traceDrawer = useAsyncDrawer<TraceSearchResponse>()
  const [traceId, setTraceId] = useState('')
  const [traceDate, setTraceDate] = useState('')
  const [contextTarget, setContextTarget] = useState<ContextTarget | null>(null)
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false)
  const [globalSearchFocusTick, setGlobalSearchFocusTick] = useState(0)
  const [globalSearchPrefill, setGlobalSearchPrefill] = useState<string | null>(null)
  const globalSearchSessionRef = useRef<GlobalSearchSessionSnapshot | null>(null)
  // Set when a trace/context drawer opened from global search; closing that drawer reopens it
  const reopenGlobalSearchRef = useRef(false)
  const globalSearchOpenRef = useRef(false)
  globalSearchOpenRef.current = globalSearchOpen
  const [pendingFocusEntryId, setPendingFocusEntryId] = useState<string | null>(null)

  const [dragOverlayActive, setDragOverlayActive] = useState(false)
  const dragDepthRef = useRef(0)

  const [quickConnectingId, setQuickConnectingId] = useState<string | null>(null)
  const [quickConnectError, setQuickConnectError] = useState<string | null>(null)
  const [reconnecting, setReconnecting] = useState(false)
  const quickConnectingRef = useRef(false)
  const prevIdleDisconnectedRef = useRef(false)
  const idleTimeoutMinutesRef = useRef(layout.idlePolicy.timeoutMinutes)
  idleTimeoutMinutesRef.current = layout.idlePolicy.timeoutMinutes

  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const logListRef = useRef<VirtualLogListHandle | null>(null)

  const showToast = useCallback((kind: 'info' | 'error', text: string) => {
    setToast({ kind, text })
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null
      setToast(null)
    }, 2800)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
      if (refreshSpinTimerRef.current !== null) window.clearTimeout(refreshSpinTimerRef.current)
    }
  }, [])

  const closeNonIssueDrawers = useCallback(() => {
    reopenGlobalSearchRef.current = false
    traceDrawer.close()
    setContextTarget(null)
    setGlobalSearchOpen(false)
  }, [traceDrawer.close])

  const issue = useIssueAnalysis({
    selectedFile,
    dateGroups,
    locale,
    closeOtherDrawers: closeNonIssueDrawers,
    showToast
  })

  const closeAllDrawers = useCallback(() => {
    closeNonIssueDrawers()
    issue.drawer.close()
  }, [closeNonIssueDrawers, issue.drawer.close])

  const tail = useLiveTail({
    logListRef,
    selectedFile,
    t,
    onError: setViewError,
    showToast
  })

  const workspace = useLogWorkspace({
    selectedFile,
    tailMode: tail.tailMode,
    tailEntries: tail.tailEntries,
    defaultSortOrder: layout.defaultSortOrder,
    logListRef,
    setViewError,
    onRecordRecentSearch: layout.recordRecentSearch
  })

  useEffect(() => {
    let active = true
    void window.viewLog
      .getMcpState()
      .then((next) => {
        if (active) setMcpState(next)
      })
      .catch(() => {})
    void window.viewLog
      .getUpdateState()
      .then((next) => {
        if (active) setUpdateState(next)
      })
      .catch(() => {})
    const offMcp = window.viewLog.onMcpStateChange(setMcpState)
    const offUpdate = window.viewLog.onUpdateStateChange(setUpdateState)
    return () => {
      active = false
      offMcp()
      offUpdate()
    }
  }, [])

  const handleOpenSettings = useCallback((tab?: SettingsTab) => {
    setSettingsModal((prev) => {
      if (!tab) {
        return { open: !prev.open, tab: prev.open ? prev.tab : 'general' }
      }
      return prev.open && prev.tab === tab ? { ...prev, open: false } : { open: true, tab }
    })
  }, [])

  const copyDebugBrief = useCallback(
    async (req: BuildDebugBriefRequest, warnIfMissingCodeDir = false): Promise<boolean> => {
      try {
        const res = await window.viewLog.buildDebugBrief(req)
        if (!(await copyToClipboard(res.markdown))) return false
        if (res.snippetCount > 0) {
          showToast('info', t('app.aiBriefCopiedWithCode', { count: res.snippetCount }))
        } else if (res.contextIncluded) {
          showToast('info', t('app.aiBriefCopiedWithContext'))
        } else if (warnIfMissingCodeDir && !res.hasLocalProjectDir) {
          showToast('info', t('app.aiBriefCopiedNoCodeDir'))
        } else {
          showToast('info', t('app.aiBriefCopiedPlain'))
        }
        return true
      } catch (err) {
        showToast('error', t('app.aiBriefFailed', { error: cleanIpcError(err) }))
        return false
      }
    },
    [showToast, t]
  )

  const handleCopyIssueForAi = useCallback(
    async (cluster: IssueCluster): Promise<boolean> => {
      const file = issue.drawer.data?.file ?? selectedFile?.relativePath
      if (!file) return false
      return copyDebugBrief(
        {
          kind: 'issue-cluster',
          file,
          cluster,
          includeContext: true,
          maskSensitive: true,
          locale
        },
        Boolean(cluster.codeLocation)
      )
    },
    [issue.drawer.data?.file, selectedFile?.relativePath, locale, copyDebugBrief]
  )

  const handleCopyTraceForAi = useCallback(async (): Promise<boolean> => {
    if (!traceDrawer.data?.entries.length) return false
    return copyDebugBrief({
      kind: 'trace',
      traceId,
      date: traceDate,
      entries: traceDrawer.data.entries,
      maskSensitive: true,
      locale
    })
  }, [traceDrawer.data, traceId, traceDate, locale, copyDebugBrief])

  const loadProfiles = useCallback(async () => {
    setProfiles(await window.viewLog.listProfiles())
  }, [])

  const resetWorkspaceViewState = useCallback(() => {
    refreshReqSeqRef.current++
    if (refreshSpinTimerRef.current !== null) {
      window.clearTimeout(refreshSpinTimerRef.current)
      refreshSpinTimerRef.current = null
    }
    setManualRefreshing(false)
    setDateGroups([])
    setSelectedFile(null)
    setSelectedDateGroup(null)
    workspace.resetAllWorkspaceLogs()
    tail.resetTail()
    traceDrawer.reset()
    setContextTarget(null)
    issue.reset()
    reopenGlobalSearchRef.current = false
    globalSearchSessionRef.current = null
    setPendingFocusEntryId(null)
    setGlobalSearchPrefill(null)
    setGlobalSearchOpen(false)
  }, [workspace.resetAllWorkspaceLogs, tail.resetTail, traceDrawer.reset, issue.reset])

  const loadFilesAndMaybeSelectFirst = useCallback(
    async (
      keepCurrentSelection = false
    ): Promise<{ ok: true; fileCount: number } | { ok: false; error: string }> => {
      const reqSeq = ++refreshReqSeqRef.current
      setFilesLoading(true)
      setViewError(null)
      try {
        const groups = await window.viewLog.listFiles()
        if (reqSeq !== refreshReqSeqRef.current) return { ok: false, error: '' }
        const fileCount = groups.reduce((acc, g) => acc + g.files.length, 0)
        setDateGroups(groups)

        if (groups.length === 0) {
          setSelectedFile(null)
          setSelectedDateGroup(null)
          workspace.setBrowseEntries([])
          return { ok: true, fileCount: 0 }
        }

        if (keepCurrentSelection && selectedFile) {
          const found = findFileInGroups(groups, selectedFile.relativePath)
          if (found) {
            setSelectedFile(found.file)
            setSelectedDateGroup(found.group)
            if (!tail.tailMode) {
              if (workspace.searchResult) await workspace.executeRemoteSearch({ file: found.file })
              else await workspace.loadFileTailChunk(found.file)
            }
            return { ok: true, fileCount }
          }
        }

        const firstGroup = groups[0]
        const firstFile = firstGroup.files[0]
        if (firstFile) {
          setSelectedFile(firstFile)
          setSelectedDateGroup(firstGroup)
          workspace.clearSearch(true)
          await workspace.loadFileTailChunk(firstFile)
        }
        return { ok: true, fileCount }
      } catch (err) {
        if (reqSeq !== refreshReqSeqRef.current || isCancelledIpcError(err)) {
          return { ok: false, error: '' }
        }
        const msg = cleanIpcError(err)
        setViewError(msg)
        return { ok: false, error: msg }
      } finally {
        if (reqSeq === refreshReqSeqRef.current) setFilesLoading(false)
      }
    },
    [
      selectedFile,
      tail.tailMode,
      workspace.searchResult,
      workspace.setBrowseEntries,
      workspace.clearSearch,
      workspace.loadFileTailChunk,
      workspace.executeRemoteSearch
    ]
  )

  const handleManualRefresh = useCallback(async () => {
    if (manualRefreshing || filesLoading) return
    const startedAt = Date.now()
    if (refreshSpinTimerRef.current !== null) {
      window.clearTimeout(refreshSpinTimerRef.current)
      refreshSpinTimerRef.current = null
    }
    setManualRefreshing(true)
    const res = await loadFilesAndMaybeSelectFirst(true)
    const remainingMs = Math.max(0, MIN_REFRESH_SPIN_MS - (Date.now() - startedAt))
    if (remainingMs === 0) {
      setManualRefreshing(false)
    } else {
      refreshSpinTimerRef.current = window.setTimeout(() => {
        refreshSpinTimerRef.current = null
        setManualRefreshing(false)
      }, remainingMs)
    }
    if (res.ok) showToast('info', t('app.refreshedToast', { count: res.fileCount }))
    else if (res.error) showToast('error', res.error)
  }, [manualRefreshing, filesLoading, loadFilesAndMaybeSelectFirst, showToast, t])

  const setConnectionStatus = useCallback((st: ConnectionStatus) => {
    prevIdleDisconnectedRef.current = Boolean(st.idleDisconnected)
    setStatus(st)
  }, [])

  const applyConnectionStatus = useCallback(
    async (st: ConnectionStatus) => {
      setConnectionStatus(st)
      setQuickConnectError(null)
      if (st.connected) await loadFilesAndMaybeSelectFirst(false)
      else resetWorkspaceViewState()
    },
    [setConnectionStatus, loadFilesAndMaybeSelectFirst, resetWorkspaceViewState]
  )

  const refreshConnectionState = useCallback(async () => {
    await applyConnectionStatus(await window.viewLog.getConnectionStatus())
  }, [applyConnectionStatus])

  const handleOpenConnectModal = useCallback(
    (opts?: { profileId?: string | null; intent?: ConnectionModalIntent; focusSection?: 'ide' | null }) => {
      setSettingsModal((prev) => (prev.open ? { ...prev, open: false } : prev))
      setConnectModal({
        open: true,
        profileId: opts?.profileId ?? null,
        intent: opts?.intent ?? null,
        focusSection: opts?.focusSection ?? null
      })
    },
    []
  )

  const finalizeConnection = useCallback(
    async (nextStatus: ConnectionStatus, reloadProfiles: boolean) => {
      resetWorkspaceViewState()
      await (reloadProfiles
        ? Promise.all([applyConnectionStatus(nextStatus), loadProfiles()])
        : applyConnectionStatus(nextStatus))
      setHomeOpen(false)
    },
    [resetWorkspaceViewState, applyConnectionStatus, loadProfiles]
  )

  const handleQuickConnect = useCallback(
    async (profile: ServerProfile) => {
      if (profileNeedsPasswordPrompt(profile)) {
        handleOpenConnectModal({ profileId: profile.id })
        return
      }
      const inWorkspace = status.connected && !homeOpen
      quickConnectingRef.current = true
      setQuickConnectingId(profile.id)
      setQuickConnectError(null)
      try {
        if (tail.tailMode) await tail.stopTailIfRunning()
        const nextStatus = await window.viewLog.connect(profileToConnectInput(profile))
        await finalizeConnection(nextStatus, true)
        if (inWorkspace) showToast('info', t('app.switchedConnectionToast', { name: profile.name }))
      } catch (err) {
        if (isCancelledIpcError(err)) return
        const msg = cleanIpcError(err)
        if (inWorkspace) showToast('error', msg)
        else setQuickConnectError(msg)
      } finally {
        quickConnectingRef.current = false
        setQuickConnectingId(null)
      }
    },
    [
      status.connected,
      homeOpen,
      tail.tailMode,
      tail.stopTailIfRunning,
      handleOpenConnectModal,
      finalizeConnection,
      showToast,
      t
    ]
  )

  const handleReconnect = useCallback(async () => {
    if (reconnecting) return
    setReconnecting(true)
    try {
      const nextStatus = await window.viewLog.reconnect()
      setConnectionStatus(nextStatus)
      setViewError(null)
      await Promise.all([loadFilesAndMaybeSelectFirst(true), loadProfiles()])
      showToast('info', t('app.reconnectedToast'))
    } catch (err) {
      if (!isCancelledIpcError(err)) showToast('error', cleanIpcError(err))
    } finally {
      setReconnecting(false)
    }
  }, [reconnecting, setConnectionStatus, loadFilesAndMaybeSelectFirst, loadProfiles, showToast, t])

  const handleChangeDefaultSortOrder = useCallback(
    (order: 'asc' | 'desc') => {
      layout.setDefaultSortOrder(order)
      workspace.setSortOrder(order)
    },
    [layout.setDefaultSortOrder, workspace.setSortOrder]
  )

  const handleDisconnect = useCallback(async () => {
    await tail.stopTailIfRunning()
    try {
      await window.viewLog.disconnect()
    } catch {
      // ignore
    }
    setHomeOpen(false)
    await refreshConnectionState()
    showToast('info', t('app.disconnectedToast'))
  }, [tail.stopTailIfRunning, refreshConnectionState, showToast, t])

  const handleDeleteProfileFromHome = useCallback(
    async (profile: ServerProfile) => {
      await window.viewLog.deleteProfile(profile.id)
      await loadProfiles()
      showToast('info', t('app.profileDeletedToast', { name: profile.name }))
    },
    [loadProfiles, showToast, t]
  )

  useEffect(() => {
    void (async () => {
      await loadProfiles()
      const st = await window.viewLog.getConnectionStatus()
      setConnectionStatus(st)
      if (st.connected && !st.idleDisconnected) {
        await loadFilesAndMaybeSelectFirst(false)
      }
    })()
  }, [])

  useEffect(() => {
    const unsub = window.viewLog.onConnectionStatusChange?.((nextStatus) => {
      if (!nextStatus.connected && quickConnectingRef.current) return
      const becameIdle = Boolean(nextStatus.idleDisconnected) && !prevIdleDisconnectedRef.current
      setConnectionStatus(nextStatus)
      if (becameIdle) {
        workspace.cancelPendingRequests()
        reopenGlobalSearchRef.current = false
        setGlobalSearchOpen(false)
        const tailSnapshot = tail.exitTailModeKeepingSnapshot()
        if (tailSnapshot.length > 0) workspace.setBrowseEntries(tailSnapshot)
        showToast('info', t('app.idleDisconnectedToast', { minutes: idleTimeoutMinutesRef.current }))
      }
    })
    return () => unsub?.()
  }, [
    workspace.cancelPendingRequests,
    workspace.setBrowseEntries,
    tail.exitTailModeKeepingSnapshot,
    showToast,
    t
  ])

  useEffect(() => {
    if (
      !status.connected ||
      status.idleDisconnected ||
      status.mode !== 'ssh' ||
      layout.idlePolicy.timeoutMinutes <= 0
    ) {
      return
    }
    let lastSentAt = 0
    const onActivity = (): void => {
      const now = Date.now()
      if (now - lastSentAt < 30_000) return
      lastSentAt = now
      void window.viewLog.touchActivity?.()
    }
    window.addEventListener('pointerdown', onActivity, { passive: true })
    window.addEventListener('keydown', onActivity, { passive: true })
    window.addEventListener('wheel', onActivity, { passive: true })
    return () => {
      window.removeEventListener('pointerdown', onActivity)
      window.removeEventListener('keydown', onActivity)
      window.removeEventListener('wheel', onActivity)
    }
  }, [status.connected, status.idleDisconnected, status.mode, layout.idlePolicy.timeoutMinutes])

  useEffect(() => {
    if (!pendingFocusEntryId) return
    if (!workspace.displayedEntries.some((e) => e.id === pendingFocusEntryId)) return
    const targetId = pendingFocusEntryId
    setPendingFocusEntryId(null)
    const raf = requestAnimationFrame(() => {
      tail.focusLogEntryById(targetId)
    })
    return () => cancelAnimationFrame(raf)
  }, [pendingFocusEntryId, workspace.displayedEntries, tail.focusLogEntryById])

  const switchToFile = useCallback(
    (
      file: LogFileItem,
      group: DateGroup,
      searchOpts?: GlobalSearchOpenFileOptions,
      targetEntry?: { id: string; startLine: number }
    ): void => {
      const reqSeq = ++refreshReqSeqRef.current
      reopenGlobalSearchRef.current = false
      setPendingFocusEntryId(null)
      void (async () => {
        if (tail.tailMode) await tail.stopTailIfRunning()
        if (reqSeq !== refreshReqSeqRef.current) return
        setSelectedFile(file)
        setSelectedDateGroup(group)
        tail.clearTailBuffer()
        traceDrawer.reset()
        setContextTarget(null)
        issue.reset()
        if (searchOpts) {
          const matchedId = await workspace.applySearchForFile(file, searchOpts, targetEntry)
          if (reqSeq === refreshReqSeqRef.current && matchedId) {
            setPendingFocusEntryId(matchedId)
          }
        } else {
          workspace.clearSearch(true)
          await workspace.loadFileTailChunk(file)
        }
      })()
    },
    [
      tail.tailMode,
      tail.stopTailIfRunning,
      tail.clearTailBuffer,
      workspace.applySearchForFile,
      workspace.clearSearch,
      workspace.loadFileTailChunk,
      traceDrawer.reset,
      issue.reset
    ]
  )

  const handleOpenDroppedPaths = useCallback(
    async (rawPaths: string[]): Promise<void> => {
      const cleanPaths = Array.from(new Set(rawPaths.map((p) => p.trim()).filter(Boolean)))
      if (cleanPaths.length === 0) {
        showToast('error', t('app.dropPathFailed'))
        return
      }
      const firstPath = cleanPaths[0]
      const baseName = firstPath.split(/[/\\]/).filter(Boolean).pop() || firstPath
      const displayName =
        cleanPaths.length > 1 ? `${baseName} (+${cleanPaths.length - 1})` : baseName
      try {
        const nextStatus = await window.viewLog.connect({
          mode: 'local',
          temporary: true,
          profileName: t('app.tempSessionLabel', { name: displayName }),
          host: '',
          port: 22,
          username: '',
          logDirs: cleanPaths
        })
        await finalizeConnection(nextStatus, false)
        showToast('info', t('app.droppedOpenedToast', { name: displayName }))
      } catch (err) {
        if (!isCancelledIpcError(err)) showToast('error', cleanIpcError(err))
      }
    },
    [finalizeConnection, showToast, t]
  )

  useEffect(() => {
    const hasFiles = (e: DragEvent): boolean =>
      Boolean(e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files'))

    const onDragEnter = (e: DragEvent): void => {
      if (!hasFiles(e)) return
      e.preventDefault()
      dragDepthRef.current += 1
      setDragOverlayActive(true)
    }
    const onDragOver = (e: DragEvent): void => {
      if (!hasFiles(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    }
    const onDragLeave = (e: DragEvent): void => {
      if (!hasFiles(e)) return
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
      if (dragDepthRef.current === 0) setDragOverlayActive(false)
    }
    const onDrop = (e: DragEvent): void => {
      if (!hasFiles(e)) return
      e.preventDefault()
      dragDepthRef.current = 0
      setDragOverlayActive(false)
      const droppedFiles = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : []
      if (droppedFiles.length === 0) return
      const paths = droppedFiles
        .map((f) => window.viewLog.getPathForDroppedFile?.(f) || '')
        .filter(Boolean)
      void handleOpenDroppedPaths(paths)
    }
    const resetDrag = (): void => {
      dragDepthRef.current = 0
      setDragOverlayActive(false)
    }

    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    window.addEventListener('blur', resetDrag)
    window.addEventListener('dragend', resetDrag)
    return () => {
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
      window.removeEventListener('blur', resetDrag)
      window.removeEventListener('dragend', resetDrag)
    }
  }, [handleOpenDroppedPaths])

  const handleToggleTailMode = useCallback(async (): Promise<void> => {
    if (!selectedFile) return
    if (tail.tailMode) {
      await tail.stopTailIfRunning()
      tail.clearTailBuffer()
      await workspace.loadFileTailChunk(selectedFile)
      return
    }
    workspace.clearSearch(false)
    workspace.setBrowseEntries([])
    await tail.startTailForFile(selectedFile)
  }, [
    selectedFile,
    tail.tailMode,
    tail.stopTailIfRunning,
    tail.clearTailBuffer,
    tail.startTailForFile,
    workspace.loadFileTailChunk,
    workspace.clearSearch,
    workspace.setBrowseEntries
  ])

  const stashGlobalSearch = useCallback(() => {
    if (!globalSearchOpenRef.current) return
    reopenGlobalSearchRef.current = true
    setGlobalSearchOpen(false)
  }, [])

  const restoreGlobalSearch = useCallback(() => {
    if (!reopenGlobalSearchRef.current) return
    reopenGlobalSearchRef.current = false
    setGlobalSearchOpen(true)
  }, [])

  const handleCrossFileTrace = useCallback(
    async (tid: string, sourceFile: string): Promise<void> => {
      const targetGroup = findFileInGroups(dateGroups, sourceFile)?.group ?? selectedDateGroup
      if (!targetGroup) return
      stashGlobalSearch()
      setContextTarget(null)
      issue.drawer.close()
      setTraceId(tid)
      setTraceDate(targetGroup.date)
      const files = targetGroup.files.map((f) => f.relativePath)
      await traceDrawer.run(() =>
        window.viewLog.traceSearch({ traceId: tid, files })
      )
    },
    [dateGroups, selectedDateGroup, stashGlobalSearch, issue.drawer.close, traceDrawer.run]
  )

  const handleCloseTraceDrawer = useCallback(() => {
    traceDrawer.close()
    restoreGlobalSearch()
  }, [traceDrawer.close, restoreGlobalSearch])

  const handleOpenGlobalSearch = useCallback(
    (prefillQuery?: string) => {
      if (!status.connected || status.idleDisconnected) return
      setSettingsModal((prev) => (prev.open ? { ...prev, open: false } : prev))
      closeAllDrawers()
      setGlobalSearchPrefill(prefillQuery ? formatPositiveQuery(prefillQuery) || null : null)
      setGlobalSearchOpen(true)
      setGlobalSearchFocusTick((v) => v + 1)
    },
    [status.connected, status.idleDisconnected, closeAllDrawers]
  )

  const handleConsumeGlobalSearchPrefill = useCallback(() => setGlobalSearchPrefill(null), [])

  const handleSelectionFilterInFile = useCallback(
    (text: string, mode: FieldPickMode) => {
      closeAllDrawers()
      workspace.handlePickFieldValue(text, mode)
    },
    [closeAllDrawers, workspace.handlePickFieldValue]
  )

  const handleOpenSourceFileFromGlobalSearch = useCallback(
    (sourceFile: string, search: GlobalSearchOpenFileOptions, targetEntry?: LogEntry): void => {
      const found = findFileInGroups(dateGroups, sourceFile)
      if (!found) return
      setGlobalSearchOpen(false)
      switchToFile(found.file, found.group, search, targetEntry)
    },
    [dateGroups, switchToFile]
  )

  const handleViewContext = useCallback(
    (entry: LogEntry, highlightOverride?: RegExp | null): void => {
      stashGlobalSearch()
      traceDrawer.close()
      issue.drawer.close()
      setContextTarget({ file: entry.sourceFile, line: entry.startLine, highlightOverride })
    },
    [stashGlobalSearch, traceDrawer.close, issue.drawer.close]
  )

  const handleCloseContextDrawer = useCallback(() => {
    setContextTarget(null)
    restoreGlobalSearch()
  }, [restoreGlobalSearch])

  const handleWatchIssueRegression = useCallback(
    async (cluster: IssueCluster): Promise<void> => {
      if (!selectedFile || selectedFile.isGzip) return
      issue.drawer.close()
      workspace.clearSearch(false)
      workspace.setBrowseEntries([])
      const ok = await tail.watchRegressionForFile(selectedFile, {
        level: cluster.level,
        keyword: cluster.searchKeyword
      })
      if (ok) {
        showToast(
          'info',
          t('app.watchRegressionToast', { level: cluster.level, keyword: cluster.searchKeyword })
        )
      }
    },
    [
      selectedFile,
      issue.drawer.close,
      workspace.clearSearch,
      workspace.setBrowseEntries,
      tail.watchRegressionForFile,
      showToast,
      t
    ]
  )

  const handleJumpToIssue = useCallback(
    (cluster: IssueCluster): void => {
      issue.drawer.close()
      workspace.handleApplyIssueFilter(cluster.searchKeyword, cluster.level)
    },
    [issue.drawer.close, workspace.handleApplyIssueFilter]
  )

  const showingHome = !status.connected || homeOpen

  const onGlobalKeyDownRef = useRef<(e: KeyboardEvent) => void>(() => {})
  onGlobalKeyDownRef.current = (e: KeyboardEvent): void => {
    const activeTag = (document.activeElement?.tagName ?? '').toLowerCase()
    const typingInInput = activeTag === 'input' || activeTag === 'textarea'
    const workspaceKeysEnabled =
      !showingHome &&
      !connectModal.open &&
      !settingsModal.open &&
      !globalSearchOpen &&
      !traceDrawer.open &&
      !contextTarget &&
      !issue.drawer.open

    if ((e.metaKey || e.ctrlKey) && e.key === ',') {
      e.preventDefault()
      handleOpenSettings()
    } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
      if (!showingHome && !connectModal.open) {
        e.preventDefault()
        handleOpenGlobalSearch()
      }
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
      if (workspaceKeysEnabled && selectedFile) {
        e.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      }
    } else if (e.key === '/' && !typingInInput && workspaceKeysEnabled && selectedFile) {
      e.preventDefault()
      searchInputRef.current?.focus()
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'r') {
      if (workspaceKeysEnabled && status.connected && !status.idleDisconnected) {
        e.preventDefault()
        void handleManualRefresh()
      }
    } else if (e.key === 'Escape' && !e.defaultPrevented) {
      if (connectModal.open) setConnectModal({ open: false })
      else if (settingsModal.open) setSettingsModal((prev) => ({ ...prev, open: false }))
      else if (contextTarget) handleCloseContextDrawer()
      else if (traceDrawer.open) handleCloseTraceDrawer()
      else if (issue.drawer.open) issue.drawer.close()
      else if (globalSearchOpen) setGlobalSearchOpen(false)
      else if (
        !showingHome &&
        (workspace.searchResult || workspace.query || workspace.activeTimeBucket)
      ) {
        workspace.handleClearSearch()
      }
    }
  }

  useEffect(() => {
    const handler = (e: KeyboardEvent): void => onGlobalKeyDownRef.current(e)
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  const handleOpenCodeLocation = useCallback(
    (codeLocation: string): void => {
      if (!status.localProjectDir) {
        closeAllDrawers()
        handleOpenConnectModal({ focusSection: 'ide' })
        showToast('info', t('app.configureIdeToast'))
        return
      }
      void window.viewLog
        .openInIde({ codeLocation })
        .then((res) => showToast(res.ok ? 'info' : 'error', res.message))
        .catch((err) => showToast('error', cleanIpcError(err)))
    },
    [status.localProjectDir, closeAllDrawers, handleOpenConnectModal, showToast, t]
  )

  const handleProfileSaved = useCallback(
    (saved: ServerProfile) => {
      showToast(
        'info',
        status.connected && status.profileId === saved.id
          ? t('app.profileSavedToast')
          : t('app.profileSavedGenericToast')
      )
    },
    [status.connected, status.profileId, showToast, t]
  )

  const canOpenInIde = Boolean(status.localProjectDir)
  const preferredIdeLabel = getIdeDisplayLabel(status.preferredIde ?? 'cursor', {
    system: t('app.ide.system'),
    custom: t('app.ide.custom')
  })

  // While tailing without a search query, the watched sentinel keyword is highlighted instead
  const sentinelHighlightKeyword =
    tail.tailMode && tail.sentinelConfig.enabled ? tail.sentinelConfig.keyword : ''
  const activeHighlightRegex = useMemo(() => {
    const hasSearchHighlight = Array.isArray(workspace.activeHighlightQuery)
      ? workspace.activeHighlightQuery.length > 0
      : Boolean(workspace.activeHighlightQuery)
    return hasSearchHighlight
      ? compileHighlightRegex(workspace.activeHighlightQuery, {
          isRegex: workspace.isRegex,
          caseSensitive: workspace.caseSensitive
        })
      : compileHighlightRegex(sentinelHighlightKeyword, {
          isRegex: tail.sentinelConfig.isRegex
        })
  }, [
    workspace.activeHighlightQuery,
    workspace.isRegex,
    workspace.caseSensitive,
    sentinelHighlightKeyword,
    tail.sentinelConfig.isRegex
  ])

  const levelToggleHandler = workspace.isRegex ? undefined : workspace.handleToggleLevel

  const viewerContextValue = useMemo<LogViewerContextValue>(
    () => ({
      syntaxHighlight: layout.logSyntaxHighlight,
      canOpenInIde,
      preferredIdeLabel,
      pinnedFields: workspace.pinnedFields,
      onTogglePinField: workspace.togglePinField,
      onToggleLevel: levelToggleHandler,
      onOpenCodeLocation: handleOpenCodeLocation,
      onCrossFileTrace: handleCrossFileTrace
    }),
    [
      layout.logSyntaxHighlight,
      canOpenInIde,
      preferredIdeLabel,
      workspace.pinnedFields,
      workspace.togglePinField,
      levelToggleHandler,
      handleOpenCodeLocation,
      handleCrossFileTrace
    ]
  )

  const canViewContext =
    !tail.tailMode && !selectedFile?.isGzip && !workspace.chunkMeta?.approximateLineNumbers

  const handleJumpToTimeSeconds = useCallback(
    async (targetSeconds: number): Promise<boolean> => {
      const res = await workspace.handleJumpToTime(targetSeconds)
      if (res.focusEntryId) {
        setPendingFocusEntryId(res.focusEntryId)
      }
      if (res.status === 'no_timestamps') {
        showToast('info', t('timeJump.noTimestamps'))
      } else if (res.status === 'before_start') {
        showToast('info', t('timeJump.beforeStart'))
      } else if (res.status === 'after_end') {
        showToast('info', t('timeJump.afterEnd'))
      }
      return res.ok
    },
    [workspace.handleJumpToTime, showToast, t]
  )

  const renderLogRow = useCallback(
    (entry: LogEntry) => (
      <LogEntryRow
        entry={entry}
        highlightRegex={activeHighlightRegex}
        globalExpandStacks={workspace.allStacksExpanded}
        isFocused={tail.focusedEntryId === entry.id}
        onPickFieldValue={workspace.handlePickFieldValue}
        onViewContext={canViewContext ? handleViewContext : undefined}
      />
    ),
    [
      activeHighlightRegex,
      workspace.allStacksExpanded,
      tail.focusedEntryId,
      workspace.handlePickFieldValue,
      canViewContext,
      handleViewContext
    ]
  )

  const { loadEarlierBanner, backToLatestBanner } = useMemo(() => {
    if (tail.tailMode || workspace.searchResult) {
      return { loadEarlierBanner: null, backToLatestBanner: null }
    }
    const disabled = workspace.loadingEarlier || workspace.loadingLater
    const isDesc = workspace.sortOrder === 'desc'
    const navBtnClass =
      'flex items-center gap-1.5 rounded-md border border-[var(--vl-border)] bg-[var(--vl-bg)] px-3 py-1 text-xs font-medium text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] disabled:opacity-50'
    const accentBtnClass = 'rounded px-2.5 py-1 font-medium transition hover:opacity-85'
    const accentBtnStyle = { backgroundColor: 'var(--vl-accent-soft)', color: 'var(--vl-accent-text)' }
    const wrap = (borderTop: boolean, content: ReactNode) => (
      <div
        className={`flex items-center justify-center gap-2 bg-[var(--vl-surface)] py-2 text-xs text-[var(--vl-text-muted)] ${
          borderTop ? 'border-t' : 'border-b'
        } border-[var(--vl-border-subtle)]`}
      >
        {content}
      </div>
    )

    const hasMoreBefore = Boolean(workspace.chunkMeta?.hasMoreBefore)
    const earlier =
      hasMoreBefore || workspace.trimmedOlderEntries
        ? wrap(
            isDesc,
            hasMoreBefore && workspace.chunkMeta ? (
              <button
                type="button"
                data-testid="load-earlier-btn"
                disabled={disabled}
                onClick={() => void workspace.handleLoadEarlier()}
                className={navBtnClass}
              >
                {isDesc ? <ArrowDown size={13} /> : <ArrowUp size={13} />}
                <span>
                  {workspace.loadingEarlier
                    ? t('app.loadingEarlier')
                    : workspace.chunkMeta.approximateLineNumbers
                      ? t('app.loadEarlierApprox', { offset: formatBytes(workspace.chunkMeta.startOffset) })
                      : t('app.loadEarlier', { line: workspace.chunkMeta.startLine })}
                </span>
              </button>
            ) : (
              <>
                <span>{t('app.trimmedOlderHint', { limit: MAX_BROWSE_ENTRIES })}</span>
                <button
                  type="button"
                  onClick={() => void workspace.handleJumpToStart()}
                  className={accentBtnClass}
                  style={accentBtnStyle}
                >
                  {t('timeJump.fileStart')}
                </button>
              </>
            )
          )
        : null

    const hasMoreAfter = Boolean(workspace.chunkMeta?.hasMoreAfter)
    const later =
      selectedFile && (hasMoreAfter || workspace.trimmedNewerEntries)
        ? wrap(
            !isDesc,
            <>
              {hasMoreAfter ? (
                <button
                  type="button"
                  data-testid="load-later-btn"
                  disabled={disabled}
                  onClick={() => void workspace.handleLoadLater()}
                  className={navBtnClass}
                >
                  {isDesc ? <ArrowUp size={13} /> : <ArrowDown size={13} />}
                  <span>{workspace.loadingLater ? t('app.loadingLater') : t('app.loadLater')}</span>
                </button>
              ) : (
                <span>{t('app.trimmedNewerHint', { limit: MAX_BROWSE_ENTRIES })}</span>
              )}
              <button
                type="button"
                data-testid="back-to-latest-btn"
                onClick={() => void workspace.loadFileTailChunk(selectedFile)}
                className={accentBtnClass}
                style={accentBtnStyle}
              >
                {t('app.backToLatest')}
              </button>
            </>
          )
        : null

    return { loadEarlierBanner: earlier, backToLatestBanner: later }
  }, [
    tail.tailMode,
    workspace.searchResult,
    workspace.chunkMeta,
    workspace.trimmedOlderEntries,
    workspace.trimmedNewerEntries,
    workspace.sortOrder,
    workspace.loadingEarlier,
    workspace.loadingLater,
    workspace.handleLoadEarlier,
    workspace.handleLoadLater,
    workspace.handleJumpToStart,
    workspace.loadFileTailChunk,
    selectedFile,
    t
  ])

  const timeJumpSlot = useMemo(
    () =>
      !tail.tailMode && !workspace.searchResult && selectedFile && !selectedFile.isGzip ? (
        <TimeJumpPopover
          referenceSeconds={workspace.latestKnownSeconds}
          fileTimeSpan={workspace.fileTimeSpan}
          crossesMidnight={workspace.crossesMidnight}
          jumping={workspace.jumpingTime}
          canJumpToLatest={Boolean(
            workspace.chunkMeta?.hasMoreAfter || workspace.trimmedNewerEntries
          )}
          onJumpToSeconds={handleJumpToTimeSeconds}
          onJumpToStart={workspace.handleJumpToStart}
          onJumpToLatest={() => workspace.loadFileTailChunk(selectedFile)}
        />
      ) : undefined,
    [
      tail.tailMode,
      workspace.searchResult,
      selectedFile,
      workspace.latestKnownSeconds,
      workspace.fileTimeSpan,
      workspace.crossesMidnight,
      workspace.jumpingTime,
      workspace.chunkMeta?.hasMoreAfter,
      workspace.trimmedNewerEntries,
      handleJumpToTimeSeconds,
      workspace.handleJumpToStart,
      workspace.loadFileTailChunk
    ]
  )

  const hasExcludeTerms = workspace.parsedQuery.excludeTerms.length > 0
  const listEmptyOrLoading = useMemo(() => {
    if (workspace.logsLoading || workspace.searching) {
      return (
        <div className="space-y-2 p-4">
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <div key={n} className="h-9 animate-pulse rounded bg-[var(--vl-surface-2)]" />
          ))}
        </div>
      )
    }
    if (workspace.displayedEntries.length === 0) {
      return (
        <div className="flex flex-col items-center justify-center py-20 text-center text-xs text-[var(--vl-text-muted)]">
          <FileMagnifyingGlass size={30} className="mb-2 opacity-40" />
          <p>
            {workspace.tailInvalidRegex
              ? t('toolbar.invalidRegex')
              : workspace.searchResult || hasExcludeTerms
                ? t('app.emptySearch')
                : tail.tailMode
                  ? t('app.emptyTail')
                  : t('app.emptyFile')}
          </p>
        </div>
      )
    }
    return null
  }, [
    workspace.logsLoading,
    workspace.searching,
    workspace.displayedEntries.length,
    workspace.tailInvalidRegex,
    workspace.searchResult,
    hasExcludeTerms,
    tail.tailMode,
    t
  ])

  return (
    <LogViewerProvider value={viewerContextValue}>
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--vl-bg)] text-[var(--vl-text)]">
      <TitleBar
        status={status}
        showingHome={showingHome}
        sidebarOpen={layout.sidebarOpen}
        isFullScreen={layout.isFullScreen}
        refreshing={filesLoading || workspace.logsLoading || manualRefreshing}
        selectedFile={selectedFile}
        entryCount={
          workspace.searchResult &&
          !tail.tailMode &&
          workspace.displayedEntries.length === workspace.searchResult.totalHits
            ? undefined
            : workspace.displayedEntries.length
        }
        mcpState={mcpState}
        updateState={updateState}
        connectionSlot={
          <ConnectionSwitcher
            status={status}
            profiles={profiles}
            switchingProfileId={quickConnectingId}
            reconnecting={reconnecting}
            onSwitchProfile={(p) => void handleQuickConnect(p)}
            onReconnect={() => void handleReconnect()}
            onEditProfile={(p) => handleOpenConnectModal({ profileId: p.id })}
            onManageConnections={() => handleOpenConnectModal({ intent: 'new' })}
            onDisconnect={() => void handleDisconnect()}
          />
        }
        onGoHome={() => setHomeOpen(true)}
        onToggleSidebar={layout.toggleSidebar}
        onOpenGlobalSearch={() => handleOpenGlobalSearch()}
        onRefresh={() => void handleManualRefresh()}
        onOpenSettings={() => handleOpenSettings()}
        onOpenMcpSettings={() => handleOpenSettings('mcp')}
        showToast={showToast}
      />

      {showingHome ? (
        <WelcomeScreen
          profiles={profiles}
          activeStatus={status}
          resolvedMode={layout.resolvedMode}
          quickConnectingId={quickConnectingId}
          errorMsg={quickConnectError}
          onOpenConnect={() => handleOpenConnectModal({ intent: 'new' })}
          onQuickConnect={(p) => void handleQuickConnect(p)}
          onEditProfile={(p) => handleOpenConnectModal({ profileId: p.id })}
          onDeleteProfile={handleDeleteProfileFromHome}
          onResumeSession={() => setHomeOpen(false)}
          onDisconnectSession={() => void handleDisconnect()}
        />
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {layout.sidebarOpen && (
            <DateFileSidebar
              sessionKey={status.sessionId}
              groups={dateGroups}
              selectedFile={selectedFile}
              loading={filesLoading}
              defaultDateRange={layout.defaultDateRange}
              width={layout.effectiveSidebarWidth}
              onResize={layout.handleResizeSidebar}
              onCommitResize={layout.handleCommitSidebarWidth}
              onResetWidth={layout.handleResetSidebarWidth}
              onSelectFile={switchToFile}
            />
          )}

          <main className="@container relative flex min-w-0 flex-1 flex-col bg-[var(--vl-bg)]">
            {selectedFile ? (
              <>
                <LogToolbar
                  file={selectedFile}
                  searchInputRef={searchInputRef}
                  query={workspace.query}
                  isRegex={workspace.isRegex}
                  invalidRegex={workspace.invalidRegex}
                  caseSensitive={workspace.caseSensitive}
                  selectedLevels={workspace.selectedLevels}
                  sortOrder={workspace.sortOrder}
                  allStacksExpanded={workspace.allStacksExpanded}
                  searching={workspace.searching}
                  searchStats={
                    workspace.searchResult
                      ? {
                          totalHits: workspace.searchResult.totalHits,
                          durationMs: workspace.searchResult.durationMs,
                          engine: workspace.searchResult.engine,
                          truncated: workspace.searchResult.truncated
                        }
                      : undefined
                  }
                  tailMode={tail.tailMode}
                  recentSearches={layout.recentSearches}
                  onRecentSearchesChange={layout.setRecentSearches}
                  onApplyRecentSearch={workspace.handleApplyRecentSearch}
                  onQueryChange={workspace.setQuery}
                  onSubmitSearch={workspace.handleSubmitSearch}
                  onClearSearch={workspace.handleClearSearch}
                  onToggleRegex={workspace.handleToggleRegex}
                  onToggleCaseSensitive={workspace.handleToggleCaseSensitive}
                  onToggleLevel={workspace.handleToggleLevel}
                  onToggleSortOrder={workspace.handleToggleSortOrder}
                  onToggleExpandAllStacks={() => workspace.setAllStacksExpanded((v) => !v)}
                  onToggleTailMode={() => void handleToggleTailMode()}
                  onOpenIssueSummary={() => void issue.handleOpenSummary()}
                />

                {tail.tailMode && (
                  <TailWatchPill
                    fileKey={selectedFile.relativePath}
                    tailRunning={tail.tailRunning}
                    tailPaused={tail.tailPaused}
                    sentinelConfig={tail.sentinelConfig}
                    sentinelHits={tail.sentinelHits}
                    onSentinelConfigChange={tail.setSentinelConfig}
                    onTestSentinel={tail.handleTestSentinel}
                    onSelectSentinelHit={tail.focusLogEntryById}
                    onClearSentinelHits={() => tail.setSentinelHits([])}
                    onTogglePause={() => tail.setTailPaused((v) => !v)}
                    onClearTailBuffer={tail.clearTailBuffer}
                    onStopTail={() => void handleToggleTailMode()}
                  />
                )}

                <TimelineSparkline
                  entries={workspace.sparklineSourceEntries}
                  activeBucket={workspace.activeTimeBucket}
                  selectedLevels={workspace.selectedLevels}
                  pinnedFields={workspace.pinnedFields}
                  onToggleLevel={levelToggleHandler}
                  onTogglePinField={workspace.togglePinField}
                  timeJumpSlot={timeJumpSlot}
                  onSelectBucket={workspace.handleSelectTimeBucket}
                  onPickFieldValue={workspace.handlePickFieldValue}
                />

                {viewError && (
                  <div
                    className="flex items-center gap-2 border-b px-4 py-2 text-xs"
                    style={{
                      borderColor: 'var(--vl-erro)',
                      backgroundColor: 'var(--vl-erro-bg)',
                      color: 'var(--vl-erro)'
                    }}
                  >
                    <WarningCircle size={15} weight="fill" className="shrink-0" />
                    <span className="truncate">{viewError}</span>
                  </div>
                )}

                <VirtualLogList
                  ref={logListRef}
                  entries={workspace.displayedEntries}
                  resetKey={selectedFile.relativePath}
                  header={workspace.sortOrder === 'asc' ? loadEarlierBanner : backToLatestBanner}
                  footer={
                    tail.tailMode
                      ? null
                      : workspace.sortOrder === 'desc'
                        ? loadEarlierBanner
                        : backToLatestBanner
                  }
                  emptyOrLoading={listEmptyOrLoading}
                  renderRow={renderLogRow}
                />
              </>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center text-xs text-[var(--vl-text-muted)]">
                <FileMagnifyingGlass size={30} className="mb-2 opacity-40" />
                <p>{t('app.selectFilePrompt')}</p>
              </div>
            )}
          </main>
        </div>
      )}

      <LazyMount active={connectModal.open}>
        <LazyConnectionModal
          open={connectModal.open}
          profiles={profiles}
          activeProfileId={status.profileId}
          initialProfileId={connectModal.profileId}
          initialIntent={connectModal.intent}
          focusSection={connectModal.focusSection}
          onClose={() => setConnectModal({ open: false })}
          onProfilesChanged={loadProfiles}
          onProfileSaved={handleProfileSaved}
          onConnected={(nextStatus) => finalizeConnection(nextStatus, true)}
        />
      </LazyMount>

      <LazyMount active={settingsModal.open}>
        <LazySettingsModal
          open={settingsModal.open}
          activeTab={settingsModal.tab}
          theme={layout.theme}
          themeMode={layout.themeMode}
          resolvedMode={layout.resolvedMode}
          idlePolicy={layout.idlePolicy}
          defaultSortOrder={layout.defaultSortOrder}
          defaultDateRange={layout.defaultDateRange}
          logSyntaxHighlight={layout.logSyntaxHighlight}
          mcpState={mcpState}
          updateState={updateState}
          onChangeTheme={layout.setTheme}
          onChangeThemeMode={layout.setThemeMode}
          onUpdateIdlePolicy={layout.updateIdlePolicy}
          onChangeDefaultSortOrder={handleChangeDefaultSortOrder}
          onChangeDefaultDateRange={layout.setDefaultDateRange}
          onChangeLogSyntaxHighlight={layout.setLogSyntaxHighlight}
          showToast={showToast}
          onSelectTab={(tab) => setSettingsModal((prev) => ({ ...prev, tab }))}
          onClose={() => setSettingsModal((prev) => ({ ...prev, open: false }))}
        />
      </LazyMount>

      <LazyMount active={globalSearchOpen}>
        <LazyGlobalSearchDrawer
          open={globalSearchOpen}
          focusTick={globalSearchFocusTick}
          sessionRef={globalSearchSessionRef}
          dateGroups={dateGroups}
          defaultSortOrder={layout.defaultSortOrder}
          recentSearches={layout.recentSearches}
          prefillQuery={globalSearchPrefill}
          onConsumePrefill={handleConsumeGlobalSearchPrefill}
          onRecentSearchesChange={layout.setRecentSearches}
          onRecordRecentSearch={layout.recordRecentSearch}
          onViewContext={handleViewContext}
          onOpenSourceFile={handleOpenSourceFileFromGlobalSearch}
          onClose={() => setGlobalSearchOpen(false)}
        />
      </LazyMount>

      <LazyMount active={traceDrawer.open} onExited={traceDrawer.clearData}>
        <LazyTraceDrawer
          open={traceDrawer.open}
          traceId={traceId}
          date={traceDate}
          loading={traceDrawer.loading}
          data={traceDrawer.data}
          error={traceDrawer.error}
          onCopyForAi={handleCopyTraceForAi}
          onClose={handleCloseTraceDrawer}
        />
      </LazyMount>

      <LazyMount active={Boolean(contextTarget)}>
        <LazyContextDrawer
          open={Boolean(contextTarget)}
          target={contextTarget}
          highlightRegex={activeHighlightRegex}
          onClose={handleCloseContextDrawer}
        />
      </LazyMount>

      <LazyMount active={issue.drawer.open} onExited={issue.handleAfterClose}>
        <LazyIssueSummaryDrawer
          open={issue.drawer.open}
          loading={issue.drawer.loading}
          data={issue.drawer.data}
          error={issue.drawer.error}
          sampleMode={issue.sampleMode}
          sourceLabel={status.label}
          date={selectedFile?.date}
          yesterdayCandidate={issue.yesterdayCandidate}
          baselineDiff={issue.baselineDiff}
          comparingYesterday={issue.comparingYesterday}
          canWatchRegression={Boolean(selectedFile && !selectedFile.isGzip)}
          onChangeSampleMode={issue.handleChangeSampleMode}
          onCompareYesterday={() => void issue.handleCompareYesterday()}
          onWatchRegression={(cluster) => void handleWatchIssueRegression(cluster)}
          onCopyForAi={handleCopyIssueForAi}
          onClose={issue.drawer.close}
          onJumpToIssue={handleJumpToIssue}
        />
      </LazyMount>

      <QuickDecodePopover
        locale={locale}
        onPickInFile={selectedFile && !status.idleDisconnected ? handleSelectionFilterInFile : undefined}
        onGlobalSearch={
          status.connected && !status.idleDisconnected ? handleOpenGlobalSearch : undefined
        }
      />

      {dragOverlayActive && (
        <div
          data-testid="drop-overlay"
          className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-[var(--vl-bg)]/80 backdrop-blur-xs"
        >
          <div className="flex max-w-[380px] flex-col items-center rounded-2xl border-2 border-dashed border-[var(--vl-accent)] bg-[var(--vl-surface)]/95 px-8 py-7 text-center shadow-2xl">
            <FileArrowDown
              size={32}
              className="mb-2.5"
              style={{ color: 'var(--vl-accent-text)' }}
            />
            <p className="text-sm font-semibold text-[var(--vl-text)]">
              {t('app.dropOverlayTitle')}
            </p>
            <p className="mt-1.5 text-xs leading-relaxed text-[var(--vl-text-muted)]">
              {t('app.dropOverlayDesc')}
            </p>
          </div>
        </div>
      )}

      {toast && (
        <div
          className="fixed right-5 bottom-5 z-50 rounded-lg border px-3 py-2 text-xs font-medium shadow-xl backdrop-blur-md"
          style={
            toast.kind === 'error'
              ? {
                  borderColor: 'var(--vl-erro)',
                  backgroundColor: 'var(--vl-surface)',
                  color: 'var(--vl-erro)'
                }
              : {
                  borderColor: 'var(--vl-accent)',
                  backgroundColor: 'var(--vl-surface)',
                  color: 'var(--vl-text)'
                }
          }
        >
          {toast.text}
        </div>
      )}
    </div>
    </LogViewerProvider>
  )
}
