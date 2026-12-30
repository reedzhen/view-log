import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  DEFAULT_SIDEBAR_WIDTH,
  clampSidebarWidth,
  loadSavedSidebarWidth,
  saveSidebarWidth
} from '../../../shared/layout'
import {
  MAX_RECENT_SEARCHES,
  pushRecentSearch,
  type SearchCondition
} from '../../../shared/searchQuery'
import {
  DEFAULT_IDLE_POLICY,
  normalizeIdlePolicy,
  type DefaultDateRange,
  type IdleDisconnectPolicy,
  type ThemeId,
  type ThemeMode
} from '../../../shared/types'
import { getThemeOption, normalizeThemeMode, resolveSavedThemeId } from '../utils/themes'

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

const THEME_STORAGE_KEY = 'viewlog-theme-v2'
const LEGACY_THEME_STORAGE_KEY = 'viewlog-theme'
const DEFAULT_DATE_RANGE_STORAGE_KEY = 'viewlog-default-date-range-v2'
const LEGACY_DATE_RANGE_STORAGE_KEY = 'viewlog-default-date-range'

function loadSavedDefaultDateRange(): DefaultDateRange {
  const raw = localStorage.getItem(DEFAULT_DATE_RANGE_STORAGE_KEY)
  if (raw === '1d' || raw === '7d' || raw === 'all') return raw
  if (localStorage.getItem(LEGACY_DATE_RANGE_STORAGE_KEY) === 'all') return 'all'
  return '1d'
}

function loadRecentSearches(): SearchCondition[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem('viewlog-recent-searches') ?? '[]')
    if (!Array.isArray(parsed)) return []
    const out: SearchCondition[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      if (
        typeof rec.query !== 'string' ||
        typeof rec.isRegex !== 'boolean' ||
        typeof rec.caseSensitive !== 'boolean'
      ) {
        continue
      }
      const query = rec.query.trim()
      if (!query) continue
      out.push({ query, isRegex: rec.isRegex, caseSensitive: rec.caseSensitive })
      if (out.length >= MAX_RECENT_SEARCHES) break
    }
    return out
  } catch {
    return []
  }
}

export function useAppLayout() {
  const [theme, setThemeState] = useState<ThemeId>(() =>
    resolveSavedThemeId(
      localStorage.getItem(THEME_STORAGE_KEY),
      localStorage.getItem(LEGACY_THEME_STORAGE_KEY)
    )
  )
  const setTheme = useCallback((next: ThemeId) => {
    const id = getThemeOption(next).id
    setThemeState(id)
    localStorage.setItem(THEME_STORAGE_KEY, id)
  }, [])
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
  const [recentSearches, setRecentSearches] = useState<SearchCondition[]>(loadRecentSearches)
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
    localStorage.setItem(DEFAULT_DATE_RANGE_STORAGE_KEY, range)
  }, [])

  useEffect(() => {
    try {
      localStorage.setItem('viewlog-recent-searches', JSON.stringify(recentSearches))
    } catch {
      // Ignore storage quota / privacy-mode failures
    }
  }, [recentSearches])

  const recordRecentSearch = useCallback((cond: SearchCondition) => {
    if (!cond.query.trim()) return
    setRecentSearches((prev) => pushRecentSearch(prev, cond))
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
    const root = document.documentElement
    root.setAttribute('data-theme', theme)
    root.setAttribute('data-mode', resolvedMode)
    localStorage.setItem('viewlog-theme-mode', themeMode)
  }, [theme, themeMode, resolvedMode])

  useEffect(() => {
    if (window.viewLog?.platform !== 'win32') return
    const rafId = requestAnimationFrame(() => {
      const cs = getComputedStyle(document.documentElement)
      const color =
        cs.getPropertyValue('--vl-surface').trim() ||
        (resolvedMode === 'dark' ? '#22262d' : '#f1ede5')
      const symbolColor =
        cs.getPropertyValue('--vl-text').trim() ||
        (resolvedMode === 'dark' ? '#e2e5e9' : '#2a2824')
      void window.viewLog.syncTitleBarOverlay?.({ color, symbolColor })
    })
    return () => cancelAnimationFrame(rafId)
  }, [theme, resolvedMode])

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
    recentSearches,
    setRecentSearches,
    recordRecentSearch,
    isFullScreen,
    sidebarOpen,
    toggleSidebar,
    effectiveSidebarWidth,
    handleResizeSidebar,
    handleCommitSidebarWidth,
    handleResetSidebarWidth
  }
}
