import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowsInLineVertical,
  ArrowsOutLineVertical,
  CalendarBlank,
  CaretDown,
  CaretRight,
  FileArchive,
  FileText,
  FileX,
  Folder,
  MagnifyingGlass,
  SortAscending,
  SortDescending,
  X
} from '@phosphor-icons/react'
import type { DateGroup, DefaultDateRange, LogFileItem } from '../../../shared/types'
import { useI18n } from '../i18n'
import { formatBytes, formatFriendlyDate } from '../utils/format'
import { MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from '../../../shared/layout'

type SidebarViewMode = 'date' | 'directory'
type SidebarSortOrder = 'desc' | 'asc'

interface DateFileSidebarProps {
  sessionKey?: string
  groups: DateGroup[]
  selectedFile: LogFileItem | null
  loading: boolean
  defaultDateRange: DefaultDateRange
  width: number
  onResize: (nextWidth: number) => void
  onCommitResize?: (finalWidth: number) => void
  onResetWidth: () => void
  onSelectFile: (file: LogFileItem, dateGroup: DateGroup) => void
}

interface DirGroup {
  directory: string
  files: { file: LogFileItem; dateGroup: DateGroup }[]
}

function parseYmdToUtcMs(ymd: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd)
  if (!m) return 0
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

export const DateFileSidebar = memo(function DateFileSidebar({
  sessionKey,
  groups,
  selectedFile,
  loading,
  defaultDateRange,
  width,
  onResize,
  onCommitResize,
  onResetWidth,
  onSelectFile
}: DateFileSidebarProps): React.JSX.Element {
  const { t } = useI18n()
  const [filterText, setFilterText] = useState('')
  const [viewMode, setViewMode] = useState<SidebarViewMode>('date')
  const [dateRange, setDateRange] = useState<DefaultDateRange>(defaultDateRange)
  const [sortOrder, setSortOrder] = useState<SidebarSortOrder>('desc')
  // Default: ALL groups collapsed so the sidebar stays calm and uncluttered
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({})
  const [allExpanded, setAllExpanded] = useState<boolean>(false)

  useEffect(() => {
    setDateRange(defaultDateRange)
  }, [defaultDateRange])

  useEffect(() => {
    setFilterText('')
    setExpandedMap({})
    setAllExpanded(false)
  }, [sessionKey])
  const [resizing, setResizing] = useState(false)
  const dragStartRef = useRef<{ startX: number; startWidth: number; latestWidth: number } | null>(
    null
  )

  const finishDrag = (): void => {
    if (!dragStartRef.current) return
    const finalWidth = dragStartRef.current.latestWidth
    dragStartRef.current = null
    setResizing(false)
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    onCommitResize?.(finalWidth)
  }

  useEffect(() => {
    return () => {
      if (dragStartRef.current) {
        dragStartRef.current = null
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
      }
    }
  }, [])

  const hasSubdirectories = useMemo(
    () => groups.some((g) => g.files.some((f) => Boolean(f.directory))),
    [groups]
  )

  const dateGroupMap = useMemo(() => {
    const map = new Map<string, DateGroup>()
    for (const g of groups) map.set(g.date, g)
    return map
  }, [groups])

  // Apply 7d / 30d / all time window relative to the latest date available
  const rangeFilteredGroups = useMemo(() => {
    if (dateRange === 'all' || groups.length === 0) return groups
    const days = dateRange === '7d' ? 7 : 30
    // Anchor to today, or fall back to latest file date when browsing archived logs
    const now = new Date()
    const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
    const latestFileUtc = parseYmdToUtcMs(groups[0].date)
    const anchorUtc = latestFileUtc > 0 && todayUtc - latestFileUtc > days * 86400000
      ? latestFileUtc
      : todayUtc
    const cutoffUtc = anchorUtc - (days - 1) * 86400000

    return groups.filter((g) => {
      const ts = parseYmdToUtcMs(g.date)
      return ts === 0 || ts >= cutoffUtc
    })
  }, [groups, dateRange])

  const filteredDateGroups = useMemo(() => {
    const q = filterText.trim().toLowerCase()
    const list = rangeFilteredGroups
      .map((g) => {
        if (!q || g.date.includes(q)) return g
        const matched = g.files.filter(
          (f) =>
            f.name.toLowerCase().includes(q) ||
            f.relativePath.toLowerCase().includes(q) ||
            f.directory.toLowerCase().includes(q)
        )
        if (matched.length === 0) return null
        return { ...g, files: matched }
      })
      .filter((g): g is DateGroup => g !== null)

    return sortOrder === 'desc' ? list : [...list].reverse()
  }, [rangeFilteredGroups, filterText, sortOrder])

  const directoryGroups = useMemo<DirGroup[]>(() => {
    if (viewMode !== 'directory' || !hasSubdirectories) return []
    const map = new Map<string, { file: LogFileItem; dateGroup: DateGroup }[]>()
    for (const g of filteredDateGroups) {
      const fullDateGroup = dateGroupMap.get(g.date) ?? g
      for (const f of g.files) {
        const dirKey = f.directory || t('sidebar.rootDir')
        const list = map.get(dirKey) ?? []
        list.push({ file: f, dateGroup: fullDateGroup })
        map.set(dirKey, list)
      }
    }
    const result: DirGroup[] = []
    for (const [directory, items] of map.entries()) {
      items.sort((a, b) => {
        const diff =
          sortOrder === 'desc'
            ? b.file.date.localeCompare(a.file.date)
            : a.file.date.localeCompare(b.file.date)
        return diff !== 0 ? diff : a.file.name.localeCompare(b.file.name)
      })
      result.push({ directory, files: items })
    }
    result.sort((a, b) => {
      if (a.directory === 'service') return -1
      if (b.directory === 'service') return 1
      return a.directory.localeCompare(b.directory)
    })
    return result
  }, [viewMode, hasSubdirectories, filteredDateGroups, dateGroupMap, sortOrder, t])

  const friendlyDateLabels = useMemo(
    () => ({ today: t('date.today'), yesterday: t('date.yesterday') }),
    [t]
  )

  const isFiltering = filterText.trim().length > 0

  const isGroupExpanded = (key: string): boolean => {
    // Auto-expand while user is actively typing a filename search filter
    if (isFiltering) return true
    if (expandedMap[key] !== undefined) return expandedMap[key]
    return allExpanded
  }

  const toggleGroup = (key: string): void => {
    if (isFiltering) return
    const currentlyExpanded = isGroupExpanded(key)
    setExpandedMap((prev) => ({ ...prev, [key]: !currentlyExpanded }))
  }

  const handleToggleAll = (): void => {
    const next = !allExpanded
    setAllExpanded(next)
    setExpandedMap({})
  }

  const renderFileItem = (
    file: LogFileItem,
    fullDateGroup: DateGroup,
    showDirBadge: boolean
  ): React.JSX.Element => {
    const active = selectedFile?.relativePath === file.relativePath
    return (
      <button
        key={file.relativePath}
        type="button"
        onClick={() => onSelectFile(file, fullDateGroup)}
        title={file.relativePath}
        className={`flex w-full items-center justify-between gap-1 rounded-md px-1.5 py-1.5 text-left text-xs transition ${
          active
            ? 'bg-[var(--vl-accent-soft)] font-medium text-[var(--vl-accent-text)]'
            : 'text-[var(--vl-text-secondary)] hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]'
        }`}
      >
        <div className="flex min-w-0 items-center gap-1">
          {file.category === 'error' ? (
            <FileX
              size={14}
              weight="duotone"
              className="shrink-0"
              style={{ color: 'var(--vl-erro)' }}
            />
          ) : file.isGzip ? (
            <FileArchive
              size={14}
              weight="duotone"
              className="shrink-0 text-[var(--vl-text-dim)]"
            />
          ) : (
            <FileText
              size={14}
              weight="duotone"
              className="shrink-0"
              style={{ color: active ? 'var(--vl-accent-text)' : 'var(--vl-text-muted)' }}
            />
          )}
          {showDirBadge && file.directory && (
            <span
              className={`shrink-0 font-mono text-[10px] ${
                active ? 'opacity-75' : 'text-[var(--vl-text-muted)]'
              }`}
            >
              {file.directory}
            </span>
          )}
          <span className="truncate font-mono text-[11.5px]">{file.name}</span>
        </div>
        <span className="shrink-0 font-mono text-[10px] tabular-nums text-[var(--vl-text-dim)]">
          {formatBytes(file.size)}
        </span>
      </button>
    )
  }

  return (
    <aside
      data-testid="date-file-sidebar"
      style={{ width: `${width}px` }}
      className="relative flex h-full shrink-0 flex-col border-r border-[var(--vl-border)] bg-[var(--vl-surface)]"
    >
      {/* Row 1: Full-width file filter | Row 2: View mode + Time range + Sort/Expand */}
      <div className="space-y-2 border-b border-[var(--vl-border)] px-2.5 py-2">
        <div className="relative">
          <MagnifyingGlass
            size={13}
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-[var(--vl-text-dim)]"
          />
          <input
            type="text"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder={t('sidebar.filterPlaceholder')}
            className={`h-7 w-full rounded-md border border-[var(--vl-border)] bg-[var(--vl-bg)] pl-7 text-xs text-[var(--vl-text)] placeholder:text-[var(--vl-text-dim)] focus:border-[var(--vl-accent)] focus:outline-none ${
              filterText ? 'pr-7' : 'pr-2'
            }`}
          />
          {filterText && (
            <button
              type="button"
              onClick={() => setFilterText('')}
              title={t('sidebar.clearFilter')}
              className="absolute top-1/2 right-1 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
            >
              <X size={12} />
            </button>
          )}
        </div>

        <div className="flex items-center justify-between gap-1.5">
          {hasSubdirectories ? (
            <div className="inline-flex h-7 shrink-0 items-center rounded-md bg-[var(--vl-surface-2)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setViewMode('date')}
                className={`flex h-full items-center rounded px-1.5 whitespace-nowrap transition ${
                  viewMode === 'date'
                    ? 'bg-[var(--vl-bg)] font-medium text-[var(--vl-text)] shadow-2xs'
                    : 'text-[var(--vl-text-muted)] hover:text-[var(--vl-text)]'
                }`}
              >
                {t('sidebar.view.date')}
              </button>
              <button
                type="button"
                onClick={() => setViewMode('directory')}
                className={`flex h-full items-center rounded px-1.5 whitespace-nowrap transition ${
                  viewMode === 'directory'
                    ? 'bg-[var(--vl-bg)] font-medium text-[var(--vl-text)] shadow-2xs'
                    : 'text-[var(--vl-text-muted)] hover:text-[var(--vl-text)]'
                }`}
              >
                {t('sidebar.view.directory')}
              </button>
            </div>
          ) : (
            <span className="truncate px-1 text-[11px] font-medium text-[var(--vl-text-muted)]">
              {t('sidebar.logDirectory')}
            </span>
          )}

          <div className="flex shrink-0 items-center gap-1">
            {/* Time range dropdown: 7d / 30d / all */}
            <div className="relative flex h-7 items-center">
              <select
                aria-label={t('sidebar.timeRangeLabel')}
                value={dateRange}
                onChange={(e) => setDateRange(e.target.value as DefaultDateRange)}
                className="h-full cursor-pointer appearance-none rounded-md border border-[var(--vl-border)] bg-[var(--vl-bg)] pr-5 pl-2 text-[11px] text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-accent)] focus:border-[var(--vl-accent)] focus:outline-none"
              >
                <option value="7d">{t('sidebar.range.7d')}</option>
                <option value="30d">{t('sidebar.range.30d')}</option>
                <option value="all">{t('sidebar.range.all')}</option>
              </select>
              <CaretDown
                size={10}
                className="pointer-events-none absolute right-1.5 text-[var(--vl-text-dim)]"
              />
            </div>

            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => setSortOrder((o) => (o === 'desc' ? 'asc' : 'desc'))}
                title={sortOrder === 'desc' ? t('sidebar.sort.desc') : t('sidebar.sort.asc')}
                className="flex h-7 w-[26px] items-center justify-center rounded text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
              >
                {sortOrder === 'desc' ? <SortDescending size={14} /> : <SortAscending size={14} />}
              </button>
              <button
                type="button"
                onClick={handleToggleAll}
                title={allExpanded ? t('sidebar.collapseAll') : t('sidebar.expandAll')}
                className="flex h-7 w-[26px] items-center justify-center rounded text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
              >
                {allExpanded ? (
                  <ArrowsInLineVertical size={14} />
                ) : (
                  <ArrowsOutLineVertical size={14} />
                )}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Tree list (all collapsed by default for visual calm) */}
      <div className="flex-1 overflow-y-auto px-1.5 py-2">
        {loading ? (
          <div className="space-y-1.5 p-1.5">
            {[1, 2, 3, 4].map((n) => (
              <div key={n} className="h-8 animate-pulse rounded-md bg-[var(--vl-surface-2)]" />
            ))}
          </div>
        ) : filteredDateGroups.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-4 py-12 text-center text-xs text-[var(--vl-text-dim)]">
            <CalendarBlank size={22} className="mb-2 opacity-50" />
            <p>{groups.length === 0 ? t('sidebar.noFiles') : t('sidebar.noMatchingFiles')}</p>
          </div>
        ) : viewMode === 'date' || !hasSubdirectories ? (
          <div className="space-y-1">
            {filteredDateGroups.map((group) => {
              const key = `date:${group.date}`
              const expanded = isGroupExpanded(key)
              const { label, tag } = formatFriendlyDate(group.date, friendlyDateLabels)
              const fullDateGroup = dateGroupMap.get(group.date) ?? group
              const containsActive = group.files.some(
                (f) => f.relativePath === selectedFile?.relativePath
              )

              return (
                <div key={group.date}>
                  <button
                    type="button"
                    onClick={() => toggleGroup(key)}
                    className={`flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left transition ${
                      containsActive && !expanded
                        ? 'bg-[var(--vl-accent-soft)] text-[var(--vl-accent-text)]'
                        : 'hover:bg-[var(--vl-hover)]'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      {expanded ? (
                        <CaretDown size={11} className="shrink-0 text-[var(--vl-text-dim)]" />
                      ) : (
                        <CaretRight size={11} className="shrink-0 text-[var(--vl-text-dim)]" />
                      )}
                      <span className="font-mono text-xs font-medium text-[var(--vl-text)]">
                        {label}
                      </span>
                      {tag && (
                        <span className="rounded bg-[var(--vl-accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--vl-accent-text)]">
                          {tag}
                        </span>
                      )}
                    </div>
                    <span className="shrink-0 font-mono text-[10px] text-[var(--vl-text-dim)]">
                      {group.files.length}
                    </span>
                  </button>

                  {expanded && (
                    <div className="mt-0.5 space-y-0.5 pl-2">
                      {group.files.map((file) =>
                        renderFileItem(file, fullDateGroup, hasSubdirectories)
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        ) : (
          <div className="space-y-1">
            {directoryGroups.map((dirGroup) => {
              const key = `dir:${dirGroup.directory}`
              const expanded = isGroupExpanded(key)
              const containsActive = dirGroup.files.some(
                ({ file }) => file.relativePath === selectedFile?.relativePath
              )

              return (
                <div key={dirGroup.directory}>
                  <button
                    type="button"
                    onClick={() => toggleGroup(key)}
                    className={`flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left transition ${
                      containsActive && !expanded
                        ? 'bg-[var(--vl-accent-soft)] text-[var(--vl-accent-text)]'
                        : 'hover:bg-[var(--vl-hover)]'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      {expanded ? (
                        <CaretDown size={11} className="shrink-0 text-[var(--vl-text-dim)]" />
                      ) : (
                        <CaretRight size={11} className="shrink-0 text-[var(--vl-text-dim)]" />
                      )}
                      <Folder
                        size={14}
                        weight="duotone"
                        className="shrink-0 text-[var(--vl-accent-text)]"
                      />
                      <span className="truncate font-mono text-xs font-medium text-[var(--vl-text)]">
                        {dirGroup.directory}
                      </span>
                    </div>
                    <span className="shrink-0 font-mono text-[10px] text-[var(--vl-text-dim)]">
                      {dirGroup.files.length}
                    </span>
                  </button>

                  {expanded && (
                    <div className="mt-0.5 space-y-0.5 pl-2">
                      {dirGroup.files.map(({ file, dateGroup }) =>
                        renderFileItem(file, dateGroup, false)
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
      {/* Right-edge resize handle */}
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={t('sidebar.resizeHint')}
        aria-valuemin={MIN_SIDEBAR_WIDTH}
        aria-valuemax={MAX_SIDEBAR_WIDTH}
        aria-valuenow={width}
        data-testid="sidebar-resizer"
        title={t('sidebar.resizeHint')}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          e.preventDefault()
          e.currentTarget.setPointerCapture(e.pointerId)
          dragStartRef.current = { startX: e.clientX, startWidth: width, latestWidth: width }
          setResizing(true)
          document.body.style.cursor = 'col-resize'
          document.body.style.userSelect = 'none'
        }}
        onPointerMove={(e) => {
          if (!dragStartRef.current) return
          const delta = e.clientX - dragStartRef.current.startX
          const next = dragStartRef.current.startWidth + delta
          dragStartRef.current.latestWidth = next
          onResize(next)
        }}
        onPointerUp={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId)
          }
          finishDrag()
        }}
        onPointerCancel={finishDrag}
        onLostPointerCapture={finishDrag}
        onDoubleClick={onResetWidth}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') {
            e.preventDefault()
            onResize(width - 16)
            onCommitResize?.(width - 16)
          } else if (e.key === 'ArrowRight') {
            e.preventDefault()
            onResize(width + 16)
            onCommitResize?.(width + 16)
          } else if (e.key === 'Home') {
            e.preventDefault()
            onResetWidth()
          }
        }}
        className="group absolute inset-y-0 -right-[4px] z-20 w-[8px] cursor-col-resize select-none focus:outline-none"
      >
        <div
          className={`mx-auto h-full w-[2px] transition-colors ${
            resizing
              ? 'bg-[var(--vl-accent)]'
              : 'bg-transparent group-hover:bg-[var(--vl-accent)]/75 group-focus-visible:bg-[var(--vl-accent)]'
          }`}
        />
      </div>
    </aside>
  )
})
