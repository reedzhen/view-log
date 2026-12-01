import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  DEFAULT_SIDEBAR_WIDTH,
  clampSidebarWidth,
  loadSavedSidebarWidth,
  saveSidebarWidth
} from '../../../shared/layout'
import {
  MAX_RECENT_SEARCHES,
  MAX_SAVED_SEARCHES,
  pushRecentSearch,
  type SavedSearch,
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

function loadStoredSearchList<T>(
  storageKey: string,
  maxItems: number,
  parseItem: (raw: Record<string, unknown>, query: string, isRegex: boolean, caseSensitive: boolean) => T | null
): T[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    if (!Array.isArray(parsed)) return []
    const out: T[] = []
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
      const normalized = parseItem(rec, query, rec.isRegex, rec.caseSensitive)
      if (!normalized) continue
      out.push(normalized)
      if (out.length >= maxItems) break
    }
    return out
  } catch {
    return []
  }
}

function loadSavedSearches(): SavedSearch[] {
  return loadStoredSearchList(
    'viewlog-saved-searches',
    MAX_SAVED_SEARCHES,
    (rec, query, isRegex, caseSensitive) => {
      if (typeof rec.id !== 'string' || typeof rec.name !== 'string') return null
      const id = rec.id.trim()
      if (!id) return null
      return { id, name: rec.name.trim() || query, query, isRegex, caseSensitive }
    }
  )
}

function loadRecentSearches(): SearchCondition[] {
  return loadStoredSearchList(
    'viewlog-recent-searches',
    MAX_RECENT_SEARCHES,
    (_rec, query, isRegex, caseSensitive) => ({ query, isRegex, caseSensitive })
  )
}

export function useAppLayout() {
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
  const [savedSearches, setSavedSearches] = useState<SavedSearch[]>(loadSavedSearches)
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
    localStorage.setItem('viewlog-default-date-range', range)
  }, [])

  const setLogSyntaxHighlight = useCallback((enabled: boolean) => {
    setLogSyntaxHighlightState(enabled)
    localStorage.setItem('viewlog-log-syntax-highlight', String(enabled))
  }, [])

  useEffect(() => {
    try {
      localStorage.setItem('viewlog-saved-searches', JSON.stringify(savedSearches))
    } catch {
      // Ignore storage quota / privacy-mode failures
    }
  }, [savedSearches])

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
    logSyntaxHighlight,
    setLogSyntaxHighlight,
    savedSearches,
    setSavedSearches,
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
