import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  DEFAULT_SIDEBAR_WIDTH,
  clampSidebarWidth,
  loadSavedSidebarWidth,
  saveSidebarWidth
} from '../../../shared/layout'
import {
  DEFAULT_IDLE_POLICY,
  normalizeIdlePolicy,
  type DefaultDateRange,
  type IdleDisconnectPolicy,
  type ThemeId,
  type ThemeMode
} from '../../../shared/types'
import { getThemeOption, normalizeThemeMode } from '../utils/themes'

function loadSavedIdlePolicy(): IdleDisconnectPolicy {
  try {
    const raw = localStorage.getItem('viewlog-idle-policy')
    if (!raw) return { ...DEFAULT_IDLE_POLICY }
    const parsed = JSON.parse(raw) as Partial<IdleDisconnectPolicy>
    return normalizeIdlePolicy(parsed, DEFAULT_IDLE_POLICY)
  } catch {
    return { ...DEFAULT_IDLE_POLICY }
  }
}

function loadSavedDefaultSortOrder(): 'asc' | 'desc' {
  return localStorage.getItem('viewlog-default-sort') === 'asc' ? 'asc' : 'desc'
}

function loadSavedDefaultDateRange(): DefaultDateRange {
  const raw = localStorage.getItem('viewlog-default-date-range')
  if (raw === '30d' || raw === 'all') return raw
  return '7d'
}

export function useAppLayout(syncOverlayDeps: { connected: boolean; homeOpen: boolean }) {
  const [theme, setTheme] = useState<ThemeId>(() => {
    const saved = localStorage.getItem('viewlog-theme')
    return getThemeOption(saved).id
  })
  const [themeMode, setThemeMode] = useState<ThemeMode>(() =>
    normalizeThemeMode(localStorage.getItem('viewlog-theme-mode'))
  )
  const [idlePolicy, setIdlePolicyState] = useState<IdleDisconnectPolicy>(loadSavedIdlePolicy)
  const [defaultSortOrder, setDefaultSortOrderState] = useState<'asc' | 'desc'>(
    loadSavedDefaultSortOrder
  )
  const [defaultDateRange, setDefaultDateRangeState] = useState<DefaultDateRange>(
    loadSavedDefaultDateRange
  )
  const [logSyntaxHighlight, setLogSyntaxHighlightState] = useState<boolean>(
    () => localStorage.getItem('viewlog-log-syntax-highlight') !== 'false'
  )
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    window.matchMedia('(prefers-color-scheme: dark)').matches
  )
  const [isFullScreen, setIsFullScreen] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [preferredSidebarWidth, setPreferredSidebarWidth] = useState<number>(() =>
    loadSavedSidebarWidth()
  )
  const [windowWidth, setWindowWidth] = useState<number>(() => window.innerWidth)

  const resolvedMode: 'light' | 'dark' =
    themeMode === 'system' ? (systemDark ? 'dark' : 'light') : themeMode

  useEffect(() => {
    localStorage.setItem('viewlog-idle-policy', JSON.stringify(idlePolicy))
    void window.viewLog?.setIdlePolicy?.(idlePolicy)
  }, [idlePolicy])

  const updateIdlePolicy = useCallback((patch: Partial<IdleDisconnectPolicy>) => {
    setIdlePolicyState((prev) => normalizeIdlePolicy(patch, prev))
  }, [])

  const setDefaultSortOrder = useCallback((order: 'asc' | 'desc') => {
    setDefaultSortOrderState(order)
    localStorage.setItem('viewlog-default-sort', order)
  }, [])

  const setDefaultDateRange = useCallback((range: DefaultDateRange) => {
    setDefaultDateRangeState(range)
    localStorage.setItem('viewlog-default-date-range', range)
  }, [])

  const setLogSyntaxHighlight = useCallback((enabled: boolean) => {
    setLogSyntaxHighlightState(enabled)
    localStorage.setItem('viewlog-log-syntax-highlight', String(enabled))
  }, [])

  const preferredSidebarWidthRef = useRef(preferredSidebarWidth)
  preferredSidebarWidthRef.current = preferredSidebarWidth
  const resizeRafRef = useRef<number | null>(null)

  useEffect(() => {
    let rafId: number | null = null
    const updateWidth = (): void => {
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        const nextW = window.innerWidth
        setWindowWidth((prev) =>
          clampSidebarWidth(preferredSidebarWidthRef.current, prev) !==
          clampSidebarWidth(preferredSidebarWidthRef.current, nextW)
            ? nextW
            : prev
        )
      })
    }
    const ro = new ResizeObserver(updateWidth)
    ro.observe(document.documentElement)
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      if (resizeRafRef.current !== null) window.cancelAnimationFrame(resizeRafRef.current)
      ro.disconnect()
    }
  }, [])

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (e: MediaQueryListEvent): void => setSystemDark(e.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    void window.viewLog.isFullScreen?.().then((v) => setIsFullScreen(Boolean(v)))
    const unsub = window.viewLog.onFullScreenChange?.((full) => setIsFullScreen(full))
    return () => {
      unsub?.()
    }
  }, [])

  useLayoutEffect(() => {
    const opt = getThemeOption(theme)
    const root = document.documentElement
    root.setAttribute('data-theme', opt.id)
    root.setAttribute('data-mode', resolvedMode)
    localStorage.setItem('viewlog-theme', opt.id)
    localStorage.setItem('viewlog-theme-mode', themeMode)
  }, [theme, themeMode, resolvedMode])

  useEffect(() => {
    if (window.viewLog?.platform !== 'win32') return
    const rafId = requestAnimationFrame(() => {
      const cs = getComputedStyle(document.documentElement)
      const color =
        cs.getPropertyValue('--vl-surface').trim() ||
        (resolvedMode === 'dark' ? '#17181d' : '#edeff5')
      const symbolColor =
        cs.getPropertyValue('--vl-text').trim() ||
        (resolvedMode === 'dark' ? '#eceef2' : '#1c1f29')
      void window.viewLog.syncTitleBarOverlay?.({ color, symbolColor })
    })
    return () => cancelAnimationFrame(rafId)
  }, [theme, resolvedMode, syncOverlayDeps.connected, syncOverlayDeps.homeOpen])

  const effectiveSidebarWidth = useMemo(
    () => clampSidebarWidth(preferredSidebarWidth, windowWidth),
    [preferredSidebarWidth, windowWidth]
  )

  const handleResizeSidebar = useCallback((nextWidth: number) => {
    if (resizeRafRef.current !== null) window.cancelAnimationFrame(resizeRafRef.current)
    resizeRafRef.current = window.requestAnimationFrame(() => {
      resizeRafRef.current = null
      setPreferredSidebarWidth(clampSidebarWidth(nextWidth, window.innerWidth))
    })
  }, [])

  const handleCommitSidebarWidth = useCallback((finalWidth: number) => {
    if (resizeRafRef.current !== null) {
      window.cancelAnimationFrame(resizeRafRef.current)
      resizeRafRef.current = null
    }
    const clamped = clampSidebarWidth(finalWidth, window.innerWidth)
    setPreferredSidebarWidth(clamped)
    saveSidebarWidth(clamped)
  }, [])

  const handleResetSidebarWidth = useCallback(() => {
    setPreferredSidebarWidth(DEFAULT_SIDEBAR_WIDTH)
    saveSidebarWidth(DEFAULT_SIDEBAR_WIDTH)
  }, [])

  const toggleSidebar = useCallback(() => {
    setSidebarOpen((v) => !v)
  }, [])

  return {
    theme,
    setTheme,
    themeMode,
    setThemeMode,
    resolvedMode,
    idlePolicy,
    updateIdlePolicy,
    defaultSortOrder,
    setDefaultSortOrder,
    defaultDateRange,
    setDefaultDateRange,
    logSyntaxHighlight,
    setLogSyntaxHighlight,
    isFullScreen,
    sidebarOpen,
    toggleSidebar,
    effectiveSidebarWidth,
    handleResizeSidebar,
    handleCommitSidebarWidth,
    handleResetSidebarWidth
  }
}
