import { useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  ArrowsInLineVertical,
  ArrowsOutLineVertical,
  Broadcast,
  CaretDown,
  ClockCounterClockwise,
  MagnifyingGlass,
  SortAscending,
  SortDescending,
  Stop,
  TextAa,
  WarningCircle,
  X
} from '@phosphor-icons/react'
import type { SearchCondition } from '../../../shared/searchQuery'
import type { LogFileItem, LogLevel } from '../../../shared/types'
import { usePopoverDismiss } from '../hooks/useAnimatedPresence'
import { useI18n } from '../i18n'
import { LEVEL_CHIPS } from '../utils/constants'

export function LogSearchForm({
  inputRef,
  inputTestId,
  formClassName = 'relative flex min-w-[180px] flex-1 items-center',
  fieldHeightClass = 'h-7',
  controlHeightClass = 'h-5',
  query,
  placeholder,
  isRegex,
  invalidRegex = false,
  caseSensitive,
  clearOnEscape = false,
  action,
  recentSearches,
  onRecentSearchesChange,
  onApplyRecentSearch,
  selectedLevels,
  onToggleLevel,
  onQueryChange,
  onClear,
  onToggleCaseSensitive,
  onToggleRegex,
  onSubmit
}: {
  inputRef: RefObject<HTMLInputElement | null>
  inputTestId?: string
  formClassName?: string
  fieldHeightClass?: string
  controlHeightClass?: string
  query: string
  placeholder: string
  isRegex: boolean
  invalidRegex?: boolean
  caseSensitive: boolean
  clearOnEscape?: boolean
  action?: ReactNode
  recentSearches: SearchCondition[]
  onRecentSearchesChange: (next: SearchCondition[]) => void
  onApplyRecentSearch: (item: SearchCondition) => void
  selectedLevels?: readonly LogLevel[]
  onToggleLevel?: (level: LogLevel) => void
  onQueryChange: (val: string) => void
  onClear: () => void
  onToggleCaseSensitive: () => void
  onToggleRegex: () => void
  onSubmit: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const formRef = useRef<HTMLFormElement | null>(null)
  const [focused, setFocused] = useState(false)
  const [listDismissed, setListDismissed] = useState(false)

  const trimmedQuery = query.trim()
  const showLevelBar = Boolean(onToggleLevel) && !isRegex
  const showRecent = !trimmedQuery && recentSearches.length > 0
  const showList = focused && !listDismissed && (showLevelBar || showRecent)

  const renderFlagBadges = (item: Pick<SearchCondition, 'isRegex' | 'caseSensitive'>) => (
    <>
      {item.isRegex && (
        <span className="shrink-0 rounded bg-[var(--vl-accent-soft)] px-1 font-mono text-[10px] text-[var(--vl-accent-text)]">
          .*
        </span>
      )}
      {item.caseSensitive && (
        <span className="shrink-0 rounded bg-[var(--vl-accent-soft)] px-1 font-mono text-[10px] text-[var(--vl-accent-text)]">
          Aa
        </span>
      )}
    </>
  )

  usePopoverDismiss(showList, [formRef], () => {
    setListDismissed(true)
    inputRef.current?.blur()
  })

  return (
    <form
      ref={formRef}
      onSubmit={(e) => {
        e.preventDefault()
        setListDismissed(true)
        onSubmit()
      }}
      className={formClassName}
    >
      <div
        style={invalidRegex ? { borderColor: 'var(--vl-erro)' } : undefined}
        className={`flex w-full items-center gap-1.5 rounded-md border border-[var(--vl-border)] bg-[var(--vl-bg)] pr-1 pl-2.5 focus-within:border-[var(--vl-accent)] ${fieldHeightClass}`}
      >
        <MagnifyingGlass size={13} className="shrink-0 text-[var(--vl-text-dim)]" />
        <input
          ref={inputRef}
          data-testid={inputTestId}
          type="text"
          value={query}
          onChange={(e) => {
            setListDismissed(Boolean(e.target.value.trim()))
            onQueryChange(e.target.value)
          }}
          onFocus={() => {
            setFocused(true)
            setListDismissed(false)
          }}
          onClick={() => setListDismissed(false)}
          onBlur={() => setFocused(false)}
          onKeyDown={
            clearOnEscape
              ? (e) => {
                  if (e.key === 'Escape' && query) {
                    e.preventDefault()
                    onClear()
                  }
                }
              : undefined
          }
          aria-invalid={invalidRegex || undefined}
          title={invalidRegex ? t('toolbar.invalidRegex') : undefined}
          placeholder={placeholder}
          className="h-full min-w-0 flex-1 bg-transparent font-mono text-xs text-[var(--vl-text)] placeholder:font-sans placeholder:text-[var(--vl-text-dim)] focus:outline-none"
        />

        <div className="flex shrink-0 items-center gap-0.5">
          {query && (
            <button
              type="button"
              onClick={onClear}
              title={t('toolbar.clearEsc')}
              className={`flex w-5 items-center justify-center rounded text-[var(--vl-text-muted)] hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)] ${controlHeightClass}`}
            >
              <X size={12} />
            </button>
          )}
          <button
            type="button"
            onClick={onToggleCaseSensitive}
            title={t('toolbar.caseSensitive')}
            className={`flex w-6 items-center justify-center rounded text-xs transition hover:bg-[var(--vl-hover)] ${controlHeightClass}`}
            style={
              caseSensitive
                ? { backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }
                : { color: 'var(--vl-text-muted)' }
            }
          >
            <TextAa size={13} weight="bold" />
          </button>
          <button
            type="button"
            onClick={onToggleRegex}
            title={t('toolbar.regexMode')}
            className={`flex items-center justify-center rounded px-1.5 font-mono text-[11px] font-semibold transition hover:bg-[var(--vl-hover)] ${controlHeightClass}`}
            style={
              isRegex
                ? { backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }
                : { color: 'var(--vl-text-muted)' }
            }
          >
            .*
          </button>
          {action}
        </div>
      </div>

      {showList && (
        <div
          // Keep input focus while clicking inside the list
          onMouseDown={(e) => e.preventDefault()}
          className="absolute top-full right-0 left-0 z-50 mt-1 flex max-h-[340px] flex-col overflow-hidden rounded-lg border border-[var(--vl-border)] bg-[var(--vl-surface)] shadow-2xl"
        >
          {showLevelBar && onToggleLevel && (
            <div
              className={`flex shrink-0 flex-wrap items-center gap-1.5 px-3 py-2 text-[11px] ${
                showRecent ? 'border-b border-[var(--vl-border-subtle)]' : ''
              }`}
            >
              <span className="text-[10.5px] text-[var(--vl-text-dim)]">
                {t('toolbar.quickLevelLabel')}
              </span>
              {LEVEL_CHIPS.map(({ level, label, colorVar, bgVar }) => {
                const active = Boolean(selectedLevels?.includes(level))
                return (
                  <button
                    key={level}
                    type="button"
                    data-testid={`quick-level-${level.toLowerCase()}`}
                    onClick={() => onToggleLevel(level)}
                    className="rounded border px-1.5 py-0.5 font-mono text-[10.5px] font-semibold transition hover:opacity-85"
                    style={
                      active
                        ? {
                            borderColor: `color-mix(in srgb, ${colorVar} 45%, transparent)`,
                            backgroundColor: bgVar,
                            color: colorVar
                          }
                        : {
                            borderColor: 'var(--vl-border-subtle)',
                            backgroundColor: 'var(--vl-bg)',
                            color: 'var(--vl-text-muted)'
                          }
                    }
                  >
                    {label}
                  </button>
                )
              })}
            </div>
          )}

          {showRecent && (
            <div className="min-h-0 flex-1 overflow-y-auto pb-1">
              <div className="flex items-center justify-between px-3 pt-2 pb-1 text-[10.5px] text-[var(--vl-text-dim)]">
                <span>{t('recentSearch.listTitle')}</span>
                <button
                  type="button"
                  data-testid="recent-search-clear"
                  onClick={() => onRecentSearchesChange([])}
                  className="transition hover:text-[var(--vl-text)]"
                >
                  {t('recentSearch.clear')}
                </button>
              </div>
              {recentSearches.map((item, idx) => (
                <div
                  key={`${item.query}-${item.isRegex ? 1 : 0}-${item.caseSensitive ? 1 : 0}-${idx}`}
                  className="group flex items-center gap-2 px-3 py-1.5 hover:bg-[var(--vl-hover)]"
                >
                  <ClockCounterClockwise
                    size={12}
                    className="shrink-0 text-[var(--vl-text-dim)]"
                  />
                  <button
                    type="button"
                    data-testid="recent-search-item"
                    onClick={() => {
                      onApplyRecentSearch(item)
                      setListDismissed(true)
                    }}
                    className="min-w-0 flex-1 truncate text-left font-mono text-[11.5px] text-[var(--vl-text)]"
                  >
                    {item.query}
                  </button>
                  {renderFlagBadges(item)}
                  <button
                    type="button"
                    title={t('recentSearch.remove')}
                    onClick={() =>
                      onRecentSearchesChange(recentSearches.filter((r) => r !== item))
                    }
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--vl-text-dim)] opacity-0 transition group-hover:opacity-100 hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]"
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </form>
  )
}

export function SortAndStackControls({
  sortOrder,
  allStacksExpanded,
  hideSort = false,
  onToggleSortOrder,
  onToggleExpandAllStacks
}: {
  sortOrder: 'asc' | 'desc'
  allStacksExpanded: boolean | null
  hideSort?: boolean
  onToggleSortOrder: () => void
  onToggleExpandAllStacks: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const sortLabel = sortOrder === 'desc' ? t('toolbar.sortDescTitle') : t('toolbar.sortAscTitle')
  const stackLabel = allStacksExpanded
    ? t('toolbar.collapseStacksTitle')
    : t('toolbar.expandStacksTitle')
  return (
    <div className="flex items-center gap-0.5">
      {!hideSort && (
        <button
          type="button"
          onClick={onToggleSortOrder}
          title={sortLabel}
          aria-label={sortLabel}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
        >
          {sortOrder === 'desc' ? <SortDescending size={15} /> : <SortAscending size={15} />}
        </button>
      )}
      <button
        type="button"
        onClick={onToggleExpandAllStacks}
        title={stackLabel}
        aria-label={stackLabel}
        className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
          allStacksExpanded
            ? 'bg-[var(--vl-accent-soft)] text-[var(--vl-accent-text)]'
            : 'text-[var(--vl-text-muted)] hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]'
        }`}
      >
        {allStacksExpanded ? (
          <ArrowsInLineVertical size={14} />
        ) : (
          <ArrowsOutLineVertical size={14} />
        )}
      </button>
    </div>
  )
}

export function CompactSelect({
  value,
  ariaLabel,
  title,
  testId,
  wrapperClassName = 'h-8 shrink-0',
  selectClassName = 'border-[var(--vl-border)] text-[var(--vl-text-secondary)]',
  onChange,
  children
}: {
  value: string | number
  ariaLabel: string
  title?: string
  testId?: string
  wrapperClassName?: string
  selectClassName?: string
  onChange: (value: string) => void
  children: ReactNode
}): React.JSX.Element {
  return (
    <div className={`relative flex items-center ${wrapperClassName}`}>
      <select
        data-testid={testId}
        aria-label={ariaLabel}
        title={title}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={`h-full cursor-pointer appearance-none rounded-md border bg-[var(--vl-bg)] pr-5 pl-2 text-[11px] transition hover:border-[var(--vl-accent)] focus:border-[var(--vl-accent)] focus:outline-none ${selectClassName}`}
      >
        {children}
      </select>
      <CaretDown
        size={10}
        className="pointer-events-none absolute right-1.5 text-[var(--vl-text-dim)]"
      />
    </div>
  )
}

interface LogToolbarProps {
  file: LogFileItem
  searchInputRef: RefObject<HTMLInputElement | null>
  query: string
  isRegex: boolean
  invalidRegex?: boolean
  caseSensitive: boolean
  selectedLevels: LogLevel[]
  sortOrder: 'asc' | 'desc'
  allStacksExpanded: boolean | null
  searching: boolean
  searchStats?: { totalHits: number; durationMs: number; engine: string; truncated: boolean }
  recentSearches: SearchCondition[]
  onRecentSearchesChange: (next: SearchCondition[]) => void
  onApplyRecentSearch: (item: SearchCondition) => void
  tailMode: boolean
  onQueryChange: (val: string) => void
  onSubmitSearch: () => void
  onClearSearch: () => void
  onToggleRegex: () => void
  onToggleCaseSensitive: () => void
  onToggleLevel: (level: LogLevel) => void
  onToggleSortOrder: () => void
  onToggleExpandAllStacks: () => void
  onToggleTailMode: () => void
  onOpenIssueSummary: () => void
}

export function LogToolbar({
  file,
  searchInputRef,
  query,
  isRegex,
  invalidRegex = false,
  caseSensitive,
  selectedLevels,
  sortOrder,
  allStacksExpanded,
  searching,
  searchStats,
  recentSearches,
  onRecentSearchesChange,
  onApplyRecentSearch,
  tailMode,
  onQueryChange,
  onSubmitSearch,
  onClearSearch,
  onToggleRegex,
  onToggleCaseSensitive,
  onToggleLevel,
  onToggleSortOrder,
  onToggleExpandAllStacks,
  onToggleTailMode,
  onOpenIssueSummary
}: LogToolbarProps): React.JSX.Element {
  const { t } = useI18n()

  return (
    <div className="shrink-0 border-b border-[var(--vl-border)] bg-[var(--vl-surface)] px-3 py-1.5 @[720px]:px-3.5">
      {/* Unified single-row toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <LogSearchForm
          inputRef={searchInputRef}
          query={query}
          placeholder={
            tailMode ? t('toolbar.searchPlaceholderTail') : t('toolbar.searchPlaceholder')
          }
          isRegex={isRegex}
          invalidRegex={invalidRegex}
          caseSensitive={caseSensitive}
          onQueryChange={onQueryChange}
          onClear={onClearSearch}
          onToggleCaseSensitive={onToggleCaseSensitive}
          onToggleRegex={onToggleRegex}
          onSubmit={onSubmitSearch}
          recentSearches={recentSearches}
          onRecentSearchesChange={onRecentSearchesChange}
          onApplyRecentSearch={onApplyRecentSearch}
          selectedLevels={selectedLevels}
          onToggleLevel={onToggleLevel}
          action={
            !tailMode ? (
              <button
                type="submit"
                disabled={searching}
                className="ml-0.5 flex h-5 items-center rounded px-2 text-[11px] font-medium transition hover:opacity-90 disabled:opacity-50"
                style={
                  query.trim() || searching
                    ? { backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }
                    : { backgroundColor: 'var(--vl-accent-soft)', color: 'var(--vl-accent-text)' }
                }
              >
                {searching ? t('toolbar.searching') : t('toolbar.search')}
              </button>
            ) : undefined
          }
        />

        <span
          aria-hidden="true"
          className="hidden h-3.5 w-px bg-[var(--vl-border)] @[720px]:inline-block"
        />

        <SortAndStackControls
          sortOrder={sortOrder}
          allStacksExpanded={allStacksExpanded}
          hideSort={tailMode}
          onToggleSortOrder={onToggleSortOrder}
          onToggleExpandAllStacks={onToggleExpandAllStacks}
        />

        <span
          aria-hidden="true"
          className="hidden h-3.5 w-px bg-[var(--vl-border)] @[720px]:inline-block"
        />

        {/* Primary workspace actions: Issues + Live Tail */}
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onOpenIssueSummary}
            title={t('toolbar.issueSummaryTitle')}
            className="flex h-7 items-center gap-1.5 rounded-md border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2.5 text-xs font-medium text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-accent)] hover:text-[var(--vl-accent-text)]"
          >
            <WarningCircle size={13} />
            <span>{t('toolbar.issueSummary')}</span>
          </button>

          <button
            type="button"
            disabled={file.isGzip}
            onClick={onToggleTailMode}
            title={file.isGzip ? t('toolbar.tailDisabledGzip') : t('toolbar.tailTitle')}
            className="flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-45"
            style={
              tailMode
                ? {
                    borderColor: 'var(--vl-ctx)',
                    backgroundColor: 'var(--vl-ctx-bg)',
                    color: 'var(--vl-ctx)'
                  }
                : {
                    borderColor: 'var(--vl-border)',
                    backgroundColor: 'var(--vl-bg)',
                    color: 'var(--vl-text-secondary)'
                  }
            }
          >
            {tailMode ? (
              <>
                <Stop size={12} weight="fill" />
                <span>{t('toolbar.stopTail')}</span>
              </>
            ) : (
              <>
                <Broadcast size={13} />
                <span>{t('toolbar.liveTail')}</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Search result banner (only shown during active search) */}
      {searchStats && !tailMode && (
        <div
          className="mt-1.5 flex items-center justify-between rounded-md px-2.5 py-1 text-[11px]"
          style={{
            backgroundColor: 'var(--vl-accent-soft)',
            color: 'var(--vl-accent-text)'
          }}
        >
          <div className="flex items-center gap-2">
            <span>
              {t('toolbar.searchHits', { count: searchStats.totalHits })}
              {searchStats.truncated ? t('toolbar.searchTruncated') : ''}
            </span>
            <span className="font-mono opacity-75" title={searchStats.engine}>
              {searchStats.durationMs}ms
            </span>
          </div>
          <button
            type="button"
            onClick={onClearSearch}
            className="font-medium underline-offset-2 hover:underline"
          >
            {t('toolbar.backToAll')}
          </button>
        </div>
      )}
    </div>
  )
}
