import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  CalendarBlank,
  CaretDown,
  CaretRight,
  Folder,
  FunnelSimple,
  MagnifyingGlass,
  X
} from './icons'
import { MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from '../../../shared/layout'
import type { DateGroup, DefaultDateRange, LogFileItem } from '../../../shared/types'
import { filterDateGroupsByDays, parseDateSearchToken } from '../../../shared/utils'
import { useAnimatedPresence, usePopoverDismiss } from '../hooks/useAnimatedPresence'
import { useI18n } from '../i18n'
import { formatBytes, formatFriendlyDate, getTodayYesterdayYmd } from '../utils/format'
import { AnchoredPopoverPanel, SegmentedPicker } from './SlideOverDrawer'

type SidebarViewMode = 'date' | 'directory'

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
  const [selectedDate, setSelectedDate] = useState<string | null>(null)
  const [dateSearch, setDateSearch] = useState('')
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({})
  const [optionsOpen, setOptionsOpen] = useState(false)
  const optionsRef = useRef<HTMLDivElement | null>(null)
  const { mounted: optionsMounted, visible: optionsVisible } = useAnimatedPresence(optionsOpen, 150)

  usePopoverDismiss(optionsOpen, [optionsRef], () => setOptionsOpen(false))

  useEffect(() => {
    setDateRange(defaultDateRange)
    setSelectedDate(null)
  }, [defaultDateRange])

  useEffect(() => {
    setFilterText('')
    setSelectedDate(null)
    setDateSearch('')
    setExpandedMap({})
  }, [sessionKey])

  useEffect(() => {
    if (!optionsOpen) setDateSearch('')
  }, [optionsOpen])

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

  const activeSelectedDate = selectedDate && dateGroupMap.has(selectedDate) ? selectedDate : null

  // Apply specific date or 1d / 7d / all time window relative to the latest date available
  const rangeFilteredGroups = useMemo(() => {
    if (groups.length === 0) return groups
    if (activeSelectedDate) {
      const picked = dateGroupMap.get(activeSelectedDate)
      return picked ? [picked] : groups
    }
    if (dateRange === 'all') return groups
    return filterDateGroupsByDays(groups, dateRange === '1d' ? 1 : 7)
  }, [groups, dateRange, activeSelectedDate, dateGroupMap])

  const filteredDateGroups = useMemo(() => {
    const q = filterText.trim().toLowerCase()
    if (!q) return rangeFilteredGroups
    const dateToken = parseDateSearchToken(q)
    // When user types a date like `12-18` or `2026-11`, search across all available dates automatically
    const sourceGroups = dateToken && !activeSelectedDate ? groups : rangeFilteredGroups
    return sourceGroups
      .map((g) => {
        if ((dateToken && g.date.includes(dateToken)) || g.date.includes(q)) return g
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
  }, [groups, rangeFilteredGroups, filterText, activeSelectedDate])

  const pickerDates = useMemo(() => {
    const q = dateSearch.trim().toLowerCase()
    if (!q) return groups
    const token = parseDateSearchToken(q)
    return groups.filter((g) => (token && g.date.includes(token)) || g.date.includes(q))
  }, [groups, dateSearch])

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
        const diff = b.file.date.localeCompare(a.file.date)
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
  }, [viewMode, hasSubdirectories, filteredDateGroups, dateGroupMap, t])

  const friendlyDateLabels = useMemo(
    () => ({ today: t('date.today'), yesterday: t('date.yesterday') }),
    [t]
  )
  const dayKey = groups[0]?.date ?? ''
  const refDates = useMemo(() => getTodayYesterdayYmd(), [dayKey])

  const isFiltering = filterText.trim().length > 0

  const isGroupExpanded = (key: string, defaultOpen: boolean): boolean => {
    if (isFiltering) return true
    if (expandedMap[key] !== undefined) return expandedMap[key]
    return defaultOpen
  }

  const toggleGroup = (key: string, defaultOpen: boolean): void => {
    if (isFiltering) return
    const currentlyExpanded = isGroupExpanded(key, defaultOpen)
    setExpandedMap((prev) => ({ ...prev, [key]: !currentlyExpanded }))
  }

  const currentYearPrefix = `${refDates.today.slice(0, 4)}-`
  const rangeButtonLabel = activeSelectedDate
    ? activeSelectedDate.startsWith(currentYearPrefix)
      ? activeSelectedDate.slice(5)
      : activeSelectedDate
    : dateRange === '1d'
      ? t('sidebar.range.1d')
      : dateRange === '7d'
        ? t('sidebar.range.7d')
        : t('sidebar.range.all')

  return (
    <aside
      data-testid="date-file-sidebar"
      style={{ width: `${width}px` }}
      className="relative flex h-full shrink-0 flex-col border-r border-[var(--vl-border-subtle)] bg-[var(--vl-surface)]"
    >
      {/* Single 40px row aligned flush with LogToolbar on the right */}
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-[var(--vl-border-subtle)] px-2.5">
        <div className="relative min-w-0 flex-1">
          <MagnifyingGlass
            size={12}
            className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-[var(--vl-text-dim)]"
          />
          <input
            type="text"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder={t('sidebar.filterPlaceholder')}
            className={`h-7 w-full rounded-md border border-[var(--vl-border-subtle)] bg-[var(--vl-bg)]/75 pl-6.5 text-vl-body text-[var(--vl-text)] placeholder:text-[var(--vl-text-dim)] transition focus:border-[var(--vl-accent)] focus:bg-[var(--vl-bg)] focus:outline-none ${
              filterText ? 'pr-6.5' : 'pr-2'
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

        <div ref={optionsRef} className="relative shrink-0">
          <button
            type="button"
            data-testid="sidebar-options-trigger"
            onClick={() => setOptionsOpen((v) => !v)}
            title={t('sidebar.viewOptionsTitle')}
            aria-label={t('sidebar.viewOptionsTitle')}
            className={`flex h-7 items-center gap-1 rounded-md px-1.5 text-vl-meta transition ${
              optionsOpen || activeSelectedDate
                ? 'bg-[var(--vl-hover)] font-medium text-[var(--vl-text)]'
                : 'text-[var(--vl-text-muted)] hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]'
            }`}
          >
            <span className={`whitespace-nowrap ${activeSelectedDate ? 'font-mono tabular-nums' : ''}`}>
              {rangeButtonLabel}
            </span>
            <FunnelSimple size={12} className="shrink-0" />
          </button>

          {optionsMounted && (
            <AnchoredPopoverPanel
              visible={optionsVisible}
              widthClass="w-[224px]"
              testId="sidebar-options-popover"
              className="space-y-3 p-2.5"
            >
              {hasSubdirectories && (
                <div className="space-y-1.5">
                  <span className="block text-vl-meta text-[var(--vl-text-dim)]">
                    {t('sidebar.groupByLabel')}
                  </span>
                  <SegmentedPicker
                    colsClass="grid-cols-2"
                    value={viewMode}
                    className="grid w-full"
                    buttonClassName="py-1 text-vl-meta"
                    options={[
                      { id: 'date', label: t('sidebar.view.date') },
                      { id: 'directory', label: t('sidebar.view.directory') }
                    ]}
                    onSelect={setViewMode}
                  />
                </div>
              )}

              <div className="space-y-1.5">
                <span className="block text-vl-meta text-[var(--vl-text-dim)]">
                  {t('sidebar.timeRangeLabel')}
                </span>
                <SegmentedPicker<DefaultDateRange | ''>
                  colsClass="grid-cols-3"
                  value={activeSelectedDate ? '' : dateRange}
                  className="grid w-full"
                  buttonClassName="py-1 text-vl-meta"
                  options={[
                    { id: '1d', label: t('sidebar.range.1d') },
                    { id: '7d', label: t('sidebar.range.7d') },
                    { id: 'all', label: t('sidebar.range.all') }
                  ]}
                  onSelect={(val) => {
                    if (!val) return
                    setSelectedDate(null)
                    setDateRange(val)
                    setOptionsOpen(false)
                  }}
                />
              </div>

              {groups.length > 1 && (
                <div className="space-y-1.5 border-t border-[var(--vl-border-subtle)] pt-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-vl-meta text-[var(--vl-text-dim)]">
                      {t('sidebar.pickDateLabel')}
                    </span>
                    {activeSelectedDate && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedDate(null)
                          setOptionsOpen(false)
                        }}
                        className="text-vl-meta text-[var(--vl-accent-text)] transition hover:underline"
                      >
                        {t('sidebar.clearDate')}
                      </button>
                    )}
                  </div>

                  {groups.length > 6 && (
                    <div className="relative">
                      <MagnifyingGlass
                        size={11}
                        className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-[var(--vl-text-dim)]"
                      />
                      <input
                        type="text"
                        value={dateSearch}
                        onChange={(e) => setDateSearch(e.target.value)}
                        placeholder={t('sidebar.pickDatePlaceholder')}
                        className="h-[26px] w-full rounded-md border border-[var(--vl-border-subtle)] bg-[var(--vl-bg)]/80 pr-2 pl-6 font-mono text-vl-meta text-[var(--vl-text)] placeholder:font-sans placeholder:text-[var(--vl-text-dim)] focus:border-[var(--vl-accent)] focus:outline-none"
                      />
                    </div>
                  )}

                  <div className="max-h-[168px] space-y-0.5 overflow-y-auto">
                    {pickerDates.length === 0 ? (
                      <div className="py-3 text-center text-vl-meta text-[var(--vl-text-dim)]">
                        {t('sidebar.noMatchingDates')}
                      </div>
                    ) : (
                      pickerDates.map((g) => {
                        const isPicked = activeSelectedDate === g.date
                        const { label, tag } = formatFriendlyDate(
                          g.date,
                          friendlyDateLabels,
                          refDates
                        )
                        return (
                          <button
                            key={g.date}
                            type="button"
                            onClick={() => {
                              if (isPicked) {
                                setSelectedDate(null)
                              } else {
                                setSelectedDate(g.date)
                                setExpandedMap((prev) => ({ ...prev, [`date:${g.date}`]: true }))
                              }
                              setOptionsOpen(false)
                            }}
                            className={`flex w-full items-center justify-between rounded-md px-2 py-1 text-left transition ${
                              isPicked
                                ? 'bg-[var(--vl-accent-soft)] font-medium text-[var(--vl-accent-text)]'
                                : 'text-[var(--vl-text-secondary)] hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]'
                            }`}
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span className="font-mono text-vl-meta tabular-nums">{label}</span>
                              {tag && (
                                <span
                                  className={`text-vl-meta ${
                                    isPicked
                                      ? 'text-[var(--vl-accent-text)]/80'
                                      : 'text-[var(--vl-text-dim)]'
                                  }`}
                                >
                                  {tag}
                                </span>
                              )}
                            </span>
                            <span className="shrink-0 font-mono text-vl-meta tabular-nums text-[var(--vl-text-dim)]">
                              {g.files.length}
                            </span>
                          </button>
                        )
                      })
                    )}
                  </div>
                </div>
              )}
            </AnchoredPopoverPanel>
          )}
        </div>
      </div>

      {/* Tree list (latest group & active file group expanded by default) */}
      <div className="flex-1 overflow-y-auto px-1.5 py-2">
        {loading ? (
          <div className="space-y-1.5 p-1.5">
            {[1, 2, 3, 4].map((n) => (
              <div key={n} className="h-8 animate-pulse rounded-md bg-[var(--vl-surface-2)]" />
            ))}
          </div>
        ) : filteredDateGroups.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-4 py-12 text-center text-vl-body text-[var(--vl-text-dim)]">
            <CalendarBlank size={22} className="mb-2 opacity-50" />
            <p>{groups.length === 0 ? t('sidebar.noFiles') : t('sidebar.noMatchingFiles')}</p>
          </div>
        ) : (
          <div className="space-y-1">
            {(viewMode === 'date' || !hasSubdirectories
              ? filteredDateGroups.map((group, idx) => {
                  const { label, tag } = formatFriendlyDate(group.date, friendlyDateLabels, refDates)
                  const fullDateGroup = dateGroupMap.get(group.date) ?? group
                  return {
                    key: `date:${group.date}`,
                    defaultOpen: idx === 0,
                    isDirectory: false,
                    label,
                    tag,
                    items: group.files.map((file) => ({
                      file,
                      dateGroup: fullDateGroup,
                      showDir: hasSubdirectories
                    }))
                  }
                })
              : directoryGroups.map((dirGroup, idx) => ({
                  key: `dir:${dirGroup.directory}`,
                  defaultOpen: idx === 0,
                  isDirectory: true,
                  label: dirGroup.directory,
                  tag: undefined,
                  items: dirGroup.files.map(({ file, dateGroup }) => ({
                    file,
                    dateGroup,
                    showDir: false
                  }))
                }))
            ).map((section) => {
              const containsActive = section.items.some(
                ({ file }) => file.relativePath === selectedFile?.relativePath
              )
              const defaultOpen = section.defaultOpen || containsActive
              const expanded = isGroupExpanded(section.key, defaultOpen)
              return (
                <div key={section.key}>
                  <button
                    type="button"
                    onClick={() => toggleGroup(section.key, defaultOpen)}
                    className={`flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left transition ${
                      containsActive && !expanded
                        ? 'bg-[var(--vl-accent-soft)] text-[var(--vl-text)]'
                        : 'hover:bg-[var(--vl-hover)]'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      {expanded ? (
                        <CaretDown size={11} className="shrink-0 text-[var(--vl-text-dim)]" />
                      ) : (
                        <CaretRight size={11} className="shrink-0 text-[var(--vl-text-dim)]" />
                      )}
                      {section.isDirectory && (
                        <Folder size={13} className="shrink-0 text-[var(--vl-text-muted)]" />
                      )}
                      <span
                        className={`font-mono text-vl-body font-medium text-[var(--vl-text)] ${
                          section.isDirectory ? 'truncate' : ''
                        }`}
                      >
                        {section.label}
                      </span>
                      {section.tag && (
                        <span className="text-vl-meta text-[var(--vl-text-muted)]">
                          {section.tag}
                        </span>
                      )}
                    </div>
                    {!expanded && (
                      <span className="shrink-0 font-mono text-vl-meta tabular-nums text-[var(--vl-text-muted)]">
                        {section.items.length}
                      </span>
                    )}
                  </button>

                  {expanded && (
                    <div className="mt-0.5 space-y-0.5 pl-1">
                      {section.items.map(({ file, dateGroup, showDir }) => {
                        const active = selectedFile?.relativePath === file.relativePath
                        return (
                          <button
                            key={file.relativePath}
                            type="button"
                            onClick={() => onSelectFile(file, dateGroup)}
                            title={file.relativePath}
                            className={`relative flex w-full items-center justify-between gap-1.5 rounded-md py-1.5 pr-2 pl-2.5 text-left transition ${
                              active
                                ? 'bg-[var(--vl-accent-soft)] font-medium text-[var(--vl-text)] shadow-[inset_0_1px_0_var(--vl-rim)] before:absolute before:top-1.5 before:bottom-1.5 before:left-0 before:w-[2px] before:rounded-full before:bg-[var(--vl-accent)]'
                                : 'text-[var(--vl-text-secondary)] hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]'
                            }`}
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              {showDir && file.directory && (
                                <span className="shrink-0 font-sans text-vl-meta text-[var(--vl-text-muted)]">
                                  {file.directory}
                                </span>
                              )}
                              <span className="truncate font-mono text-vl-body">{file.name}</span>
                            </div>
                            <span className="shrink-0 font-sans text-vl-meta tabular-nums text-[var(--vl-text-muted)]">
                              {formatBytes(file.size)}
                            </span>
                          </button>
                        )
                      })}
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
