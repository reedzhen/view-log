import type { RefObject } from 'react'
import {
  ArrowsInLineVertical,
  ArrowsOutLineVertical,
  Broadcast,
  MagnifyingGlass,
  SortAscending,
  SortDescending,
  Stop,
  TextAa,
  WarningCircle,
  X
} from '@phosphor-icons/react'
import type { LogFileItem, LogLevel } from '../../../shared/types'
import { useI18n } from '../i18n'
import { LEVEL_CHIPS } from '../utils/constants'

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
  allStacksExpanded: boolean
  isSearchActive: boolean
  searching: boolean
  searchStats?: { totalHits: number; durationMs: number; engine: string; truncated: boolean }
  tailMode: boolean
  onQueryChange: (val: string) => void
  onRemoveExcludeTerm?: (term: string) => void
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
  isSearchActive,
  searching,
  searchStats,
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
        <form
          onSubmit={(e) => {
            e.preventDefault()
            onSubmitSearch()
          }}
          className="relative flex min-w-[180px] flex-1 items-center"
        >
          <MagnifyingGlass
            size={13}
            className="pointer-events-none absolute left-2.5 text-[var(--vl-text-dim)]"
          />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            aria-invalid={invalidRegex || undefined}
            title={invalidRegex ? t('toolbar.invalidRegex') : undefined}
            placeholder={
              tailMode ? t('toolbar.searchPlaceholderTail') : t('toolbar.searchPlaceholder')
            }
            style={invalidRegex ? { borderColor: 'var(--vl-erro)' } : undefined}
            className={`h-7 w-full rounded-md border border-[var(--vl-border)] bg-[var(--vl-bg)] pl-7 font-mono text-xs text-[var(--vl-text)] placeholder:font-sans placeholder:text-[var(--vl-text-dim)] focus:border-[var(--vl-accent)] focus:outline-none ${
              tailMode ? 'pr-[72px]' : 'pr-[116px]'
            }`}
          />

          <div className="absolute right-1 flex items-center gap-0.5">
            {query && (
              <button
                type="button"
                onClick={onClearSearch}
                title={t('toolbar.clearEsc')}
                className="flex h-5 w-5 items-center justify-center rounded text-[var(--vl-text-muted)] hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
              >
                <X size={12} />
              </button>
            )}
            <button
              type="button"
              onClick={onToggleCaseSensitive}
              title={t('toolbar.caseSensitive')}
              className="flex h-5 w-6 items-center justify-center rounded text-xs transition hover:bg-[var(--vl-hover)]"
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
              className="flex h-5 items-center justify-center rounded px-1.5 font-mono text-[11px] font-semibold transition hover:bg-[var(--vl-hover)]"
              style={
                isRegex
                  ? { backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }
                  : { color: 'var(--vl-text-muted)' }
              }
            >
              .*
            </button>
            {!tailMode && (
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
            )}
          </div>
        </form>

        {/* Segmented level filter */}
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
                    : {
                        color: 'var(--vl-text-muted)'
                      }
                }
              >
                {label}
              </button>
            )
          })}
        </div>

        <span
          aria-hidden="true"
          className="hidden h-3.5 w-px bg-[var(--vl-border)] @[720px]:inline-block"
        />

        {/* Compact icon controls: sort + fold/expand stacks */}
        <div className="flex items-center gap-0.5">
          {!tailMode && (
            <button
              type="button"
              onClick={onToggleSortOrder}
              title={sortOrder === 'desc' ? t('toolbar.sortDescTitle') : t('toolbar.sortAscTitle')}
              aria-label={
                sortOrder === 'desc' ? t('toolbar.sortDescTitle') : t('toolbar.sortAscTitle')
              }
              className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
            >
              {sortOrder === 'desc' ? <SortDescending size={15} /> : <SortAscending size={15} />}
            </button>
          )}

          <button
            type="button"
            onClick={onToggleExpandAllStacks}
            title={
              allStacksExpanded ? t('toolbar.collapseStacksTitle') : t('toolbar.expandStacksTitle')
            }
            aria-label={
              allStacksExpanded ? t('toolbar.collapseStacksTitle') : t('toolbar.expandStacksTitle')
            }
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

      {/* Removable noise-exclusion chips (non-regex `-term` tokens) */}
      {!isRegex && excludeTerms && excludeTerms.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-[10.5px] text-[var(--vl-text-dim)]">
            {t('toolbar.excludingLabel')}
          </span>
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
      )}

      {/* Search result banner (only shown during active search) */}
      {isSearchActive && searchStats && !tailMode && (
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
