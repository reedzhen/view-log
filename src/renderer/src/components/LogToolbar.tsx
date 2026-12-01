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
  Star,
  Stop,
  TextAa,
  WarningCircle,
  X
} from '@phosphor-icons/react'
import {
  findSavedSearch,
  MAX_SAVED_SEARCHES,
  upsertSavedSearch,
  type SavedSearch,
  type SearchCondition
} from '../../../shared/searchQuery'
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
  savedSearches,
  recentSearches,
  onSavedSearchesChange,
  onRecentSearchesChange,
  onApplySavedSearch,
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
  savedSearches: SavedSearch[]
  recentSearches: SearchCondition[]
  onSavedSearchesChange: (next: SavedSearch[]) => void
  onRecentSearchesChange: (next: SearchCondition[]) => void
  onApplySavedSearch: (item: SearchCondition) => void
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
  const [draftName, setDraftName] = useState<string | null>(null)

  const trimmedQuery = query.trim()
  const canSave = Boolean(trimmedQuery) && !invalidRegex
  const savedMatch = findSavedSearch(savedSearches, { query, isRegex, caseSensitive })
  const showSavePopover = draftName !== null && canSave && !savedMatch
  // Saved & recent searches show while the empty input has focus; typing or picking one hides the list
  const showList =
    focused &&
    !trimmedQuery &&
    !listDismissed &&
    !showSavePopover &&
    (savedSearches.length > 0 || recentSearches.length > 0)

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

  usePopoverDismiss(showList || showSavePopover, [formRef], () => {
    setListDismissed(true)
    setDraftName(null)
  })

  const commitSave = (): void => {
    if (!canSave || draftName === null) return
    onSavedSearchesChange(
      upsertSavedSearch(savedSearches, {
        id: crypto.randomUUID(),
        name: draftName.trim() || trimmedQuery,
        query: trimmedQuery,
        isRegex,
        caseSensitive
      })
    )
    setDraftName(null)
  }

  return (
    <form
      ref={formRef}
      onSubmit={(e) => {
        e.preventDefault()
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
            if (!e.target.value.trim()) setListDismissed(false)
            if (draftName !== null) setDraftName(null)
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
                    setDraftName(null)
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
              onClick={() => {
                setDraftName(null)
                onClear()
              }}
              title={t('toolbar.clearEsc')}
              className={`flex w-5 items-center justify-center rounded text-[var(--vl-text-muted)] hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)] ${controlHeightClass}`}
            >
              <X size={12} />
            </button>
          )}
          <button
            type="button"
            data-testid="saved-search-star"
            disabled={!savedMatch && !canSave}
            onClick={() => {
              if (savedMatch) {
                onSavedSearchesChange(savedSearches.filter((s) => s !== savedMatch))
                setDraftName(null)
              } else {
                setDraftName((prev) => (prev === null ? trimmedQuery.slice(0, 40) : null))
              }
            }}
            title={savedMatch ? t('savedSearch.remove') : t('savedSearch.save')}
            className={`flex w-5 items-center justify-center rounded transition enabled:hover:bg-[var(--vl-hover)] disabled:opacity-35 ${controlHeightClass}`}
            style={{ color: savedMatch ? 'var(--vl-warn)' : 'var(--vl-text-muted)' }}
          >
            <Star size={13} weight={savedMatch ? 'fill' : 'regular'} />
          </button>
          <button
            type="button"
            onClick={() => {
              setDraftName(null)
              onToggleCaseSensitive()
            }}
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
            onClick={() => {
              setDraftName(null)
              onToggleRegex()
            }}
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
          className="absolute top-full right-0 left-0 z-50 mt-1 max-h-[340px] overflow-y-auto rounded-lg border border-[var(--vl-border)] bg-[var(--vl-surface)] pb-1 shadow-2xl"
        >
          {savedSearches.length > 0 && (
            <>
              <div className="flex items-center justify-between px-3 pt-2 pb-1 text-[10.5px] text-[var(--vl-text-dim)]">
                <span>{t('savedSearch.listTitle')}</span>
                <span>{t('savedSearch.limitHint', { max: MAX_SAVED_SEARCHES })}</span>
              </div>
              {savedSearches.map((item) => (
                <div
                  key={item.id}
                  className="group flex items-center gap-2 px-3 py-1.5 hover:bg-[var(--vl-hover)]"
                >
                  <Star
                    size={12}
                    weight="fill"
                    className="shrink-0"
                    style={{ color: 'var(--vl-warn)' }}
                  />
                  <button
                    type="button"
                    data-testid="saved-search-item"
                    onClick={() => onApplySavedSearch(item)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <p className="truncate text-xs text-[var(--vl-text)]">{item.name}</p>
                    {item.name !== item.query && (
                      <p className="truncate font-mono text-[10.5px] text-[var(--vl-text-muted)]">
                        {item.query}
                      </p>
                    )}
                  </button>
                  {renderFlagBadges(item)}
                  <button
                    type="button"
                    title={t('savedSearch.delete')}
                    onClick={() => onSavedSearchesChange(savedSearches.filter((s) => s !== item))}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--vl-text-dim)] opacity-0 transition group-hover:opacity-100 hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]"
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}
            </>
          )}

          {recentSearches.length > 0 && (
            <>
              <div
                className={`flex items-center justify-between px-3 pt-2 pb-1 text-[10.5px] text-[var(--vl-text-dim)] ${
                  savedSearches.length > 0 ? 'mt-1 border-t border-[var(--vl-border-subtle)]' : ''
                }`}
              >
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
              {recentSearches.map((item, idx) => {
                const alreadySaved = Boolean(findSavedSearch(savedSearches, item))
                return (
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
                      onClick={() => onApplySavedSearch(item)}
                      className="min-w-0 flex-1 truncate text-left font-mono text-[11.5px] text-[var(--vl-text)]"
                    >
                      {item.query}
                    </button>
                    {renderFlagBadges(item)}
                    <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
                      {!alreadySaved && (
                        <button
                          type="button"
                          data-testid="recent-search-pin"
                          title={t('savedSearch.save')}
                          onClick={() =>
                            onSavedSearchesChange(
                              upsertSavedSearch(savedSearches, {
                                id: crypto.randomUUID(),
                                name: item.query.slice(0, 40),
                                ...item
                              })
                            )
                          }
                          className="flex h-5 w-5 items-center justify-center rounded text-[var(--vl-text-dim)] hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-warn)]"
                        >
                          <Star size={11} />
                        </button>
                      )}
                      <button
                        type="button"
                        title={t('recentSearch.remove')}
                        onClick={() =>
                          onRecentSearchesChange(recentSearches.filter((r) => r !== item))
                        }
                        className="flex h-5 w-5 items-center justify-center rounded text-[var(--vl-text-dim)] hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]"
                      >
                        <X size={11} />
                      </button>
                    </div>
                  </div>
                )
              })}
            </>
          )}
        </div>
      )}

      {showSavePopover && (
        <div className="absolute top-full right-0 z-50 mt-1.5 w-[280px] rounded-xl border border-[var(--vl-border)] bg-[var(--vl-surface)] p-3 shadow-2xl">
          <p className="mb-1.5 text-[11px] font-medium text-[var(--vl-text-muted)]">
            {t('savedSearch.save')}
          </p>
          <input
            type="text"
            autoFocus
            data-testid="saved-search-name-input"
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            onKeyDown={(e) => {
              // Enter would otherwise submit the surrounding search form
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                commitSave()
              }
            }}
            className="h-7 w-full rounded-md border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2 text-xs text-[var(--vl-text)] focus:border-[var(--vl-accent)] focus:outline-none"
          />
          <p className="mt-1.5 truncate font-mono text-[10.5px] text-[var(--vl-text-dim)]">
            {trimmedQuery}
          </p>
          <div className="mt-2.5 flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setDraftName(null)}
              className="h-6 rounded border border-[var(--vl-border)] px-2.5 text-[11px] text-[var(--vl-text-secondary)] hover:bg-[var(--vl-hover)]"
            >
              {t('savedSearch.cancel')}
            </button>
            <button
              type="button"
              onClick={commitSave}
              className="h-6 rounded px-2.5 text-[11px] font-medium transition hover:opacity-90"
              style={{ backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }}
            >
              {t('savedSearch.confirm')}
            </button>
          </div>
        </div>
      )}
    </form>
  )
}

export function LevelFilterGroup({
  selectedLevels,
  onToggleLevel
}: {
  selectedLevels: LogLevel[]
  onToggleLevel: (level: LogLevel) => void
}): React.JSX.Element {
  return (
    <div className="inline-flex h-7 items-center gap-0.5 rounded-md bg-[var(--vl-surface-2)] p-0.5">
      {LEVEL_CHIPS.map(({ level, label, colorVar }) => {
        const active = selectedLevels.includes(level)
        return (
          <button
            key={level}
            type="button"
            onClick={() => onToggleLevel(level)}
            className={`flex h-full items-center rounded px-2 font-mono text-[11px] font-semibold transition ${
              active ? 'shadow-2xs' : 'hover:text-[var(--vl-text)]'
            }`}
            style={
              active
                ? {
                    backgroundColor: `color-mix(in srgb, ${colorVar} 14%, var(--vl-bg))`,
                    color: colorVar
                  }
                : { color: 'var(--vl-text-muted)' }
            }
          >
            {label}
          </button>
        )
      })}
    </div>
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

export function ExcludeTermChips({
  isRegex,
  excludeTerms,
  className = 'mt-1.5',
  onRemoveExcludeTerm
}: {
  isRegex: boolean
  excludeTerms?: string[]
  className?: string
  onRemoveExcludeTerm?: (term: string) => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  if (isRegex || !excludeTerms || excludeTerms.length === 0) return null
  return (
    <div className={`flex flex-wrap items-center gap-1.5 text-[11px] ${className}`}>
      <span className="text-[10.5px] text-[var(--vl-text-dim)]">{t('toolbar.excludingLabel')}</span>
      {excludeTerms.map((term) => (
        <span
          key={term}
          data-testid="exclude-term-chip"
          className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10.5px]"
          style={{
            borderColor: 'color-mix(in srgb, var(--vl-erro) 30%, var(--vl-border))',
            backgroundColor: 'var(--vl-erro-bg)',
            color: 'var(--vl-erro)'
          }}
        >
          <span>-{term}</span>
          {onRemoveExcludeTerm && (
            <button
              type="button"
              data-testid="exclude-term-remove"
              onClick={() => onRemoveExcludeTerm(term)}
              title={t('toolbar.removeExcludeTerm', { term })}
              className="flex h-3.5 w-3.5 items-center justify-center rounded-full transition hover:bg-black/10"
            >
              <X size={9} weight="bold" />
            </button>
          )}
        </span>
      ))}
    </div>
  )
}

interface LogToolbarProps {
  file: LogFileItem
  searchInputRef: RefObject<HTMLInputElement | null>
  query: string
  excludeTerms?: string[]
  isRegex: boolean
  invalidRegex?: boolean
  caseSensitive: boolean
  selectedLevels: LogLevel[]
  sortOrder: 'asc' | 'desc'
  allStacksExpanded: boolean | null
  searching: boolean
  searchStats?: { totalHits: number; durationMs: number; engine: string; truncated: boolean }
  savedSearches: SavedSearch[]
  recentSearches: SearchCondition[]
  onSavedSearchesChange: (next: SavedSearch[]) => void
  onRecentSearchesChange: (next: SearchCondition[]) => void
  onApplySavedSearch: (item: SearchCondition) => void
  tailMode: boolean
  onQueryChange: (val: string) => void
  onRemoveExcludeTerm: (term: string) => void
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
  excludeTerms,
  isRegex,
  invalidRegex = false,
  caseSensitive,
  selectedLevels,
  sortOrder,
  allStacksExpanded,
  searching,
  searchStats,
  savedSearches,
  recentSearches,
  onSavedSearchesChange,
  onRecentSearchesChange,
  onApplySavedSearch,
  tailMode,
  onQueryChange,
  onRemoveExcludeTerm,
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
          savedSearches={savedSearches}
          recentSearches={recentSearches}
          onSavedSearchesChange={onSavedSearchesChange}
          onRecentSearchesChange={onRecentSearchesChange}
          onApplySavedSearch={onApplySavedSearch}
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

        <LevelFilterGroup selectedLevels={selectedLevels} onToggleLevel={onToggleLevel} />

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

      <ExcludeTermChips
        isRegex={isRegex}
        excludeTerms={excludeTerms}
        onRemoveExcludeTerm={onRemoveExcludeTerm}
      />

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
            <span className="font-mono opacity-75">
              {searchStats.durationMs}ms · {searchStats.engine}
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
