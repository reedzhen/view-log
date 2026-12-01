import { useMemo, useRef, useState } from 'react'
import { ChartBar } from '@phosphor-icons/react'
import { fieldSearchTerm, pickModeFromClick, type FieldPickMode } from '../../../shared/searchQuery'
import { computeFieldTopN, STATS_FIELDS, type StatsField } from '../../../shared/timeline'
import type { LogEntry } from '../../../shared/types'
import { useAnimatedPresence, usePopoverDismiss } from '../hooks/useAnimatedPresence'
import { useI18n } from '../i18n'

// Short numeric/verb tokens (`status`, `method`) cause false matches in raw-line substring search/exclude
const CLICKABLE_FIELDS: ReadonlySet<StatsField> = new Set(['path', 'clientIp', 'bizCode', 'ctx'])

interface FieldStatsPopoverProps {
  entries: LogEntry[]
  onPickValue: (value: string, mode: FieldPickMode) => void
}

function statusColor(field: StatsField, value: string): string | undefined {
  if (field !== 'status') return undefined
  if (value.startsWith('5')) return 'var(--vl-erro)'
  if (value.startsWith('4')) return 'var(--vl-warn)'
  return undefined
}

export function FieldStatsPopover({ entries, onPickValue }: FieldStatsPopoverProps): React.JSX.Element {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [pickedField, setPickedField] = useState<StatsField | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const { mounted, visible } = useAnimatedPresence(open, 160)

  usePopoverDismiss(open, [containerRef], () => setOpen(false))

  // Only computed while the popover is mounted; each field is one pass over the capped list
  const allStats = useMemo(
    () =>
      mounted
        ? (Object.fromEntries(STATS_FIELDS.map((f) => [f, computeFieldTopN(entries, f)])) as Record<
            StatsField,
            ReturnType<typeof computeFieldTopN>
          >)
        : null,
    [mounted, entries]
  )

  const field =
    allStats && pickedField && allStats[pickedField].withField > 0
      ? pickedField
      : (STATS_FIELDS.find((f) => allStats && allStats[f].withField > 0) ?? 'status')
  const stats = allStats?.[field]
  const maxCount = stats?.items[0]?.count ?? 1
  const clickable = CLICKABLE_FIELDS.has(field)

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        data-testid="field-stats-trigger"
        onClick={() => setOpen((v) => !v)}
        title={t('fieldStats.buttonTitle')}
        className="flex h-4.5 items-center gap-1 rounded border px-1.5 font-sans text-[10.5px] font-medium transition"
        style={
          open
            ? {
                borderColor: 'var(--vl-accent)',
                backgroundColor: 'var(--vl-accent-soft)',
                color: 'var(--vl-accent-text)'
              }
            : { borderColor: 'var(--vl-border)', color: 'var(--vl-text-muted)' }
        }
      >
        <ChartBar size={11} />
        <span>{t('fieldStats.button')}</span>
      </button>

      {mounted && stats && allStats && (
        <div
          className={`vl-ease-spring absolute top-full right-0 z-50 mt-1.5 w-[400px] max-w-[calc(100vw-2rem)] origin-top-right rounded-xl border border-[var(--vl-border)] bg-[var(--vl-surface)] font-sans shadow-2xl transition-all duration-160 ${
            visible ? 'translate-y-0 scale-100 opacity-100' : '-translate-y-1 scale-95 opacity-0'
          }`}
        >
          <div className="flex items-baseline gap-2 px-3 pt-2.5 pb-2">
            <p className="text-xs font-semibold text-[var(--vl-text)]">{t('fieldStats.button')}</p>
            <p className="truncate text-[10.5px] text-[var(--vl-text-dim)]">
              {t('fieldStats.subtitle', { total: entries.length, withField: stats.withField })}
            </p>
          </div>

          <div className="mx-3 mb-2 flex gap-0.5 rounded-md bg-[var(--vl-bg)] p-0.5">
            {STATS_FIELDS.map((f) => {
              const empty = allStats[f].withField === 0
              return (
                <button
                  key={f}
                  type="button"
                  disabled={empty}
                  onClick={() => setPickedField(f)}
                  className={`h-6 flex-1 rounded text-[11px] transition disabled:cursor-default disabled:opacity-35 ${
                    f === field
                      ? 'bg-[var(--vl-surface-2)] font-medium text-[var(--vl-text)]'
                      : 'text-[var(--vl-text-muted)] enabled:hover:text-[var(--vl-text)]'
                  }`}
                >
                  {t(`fieldStats.field.${f}` as const)}
                </button>
              )
            })}
          </div>

          {stats.items.length === 0 ? (
            <p className="px-3 pb-3 text-center text-[11px] text-[var(--vl-text-dim)]">
              {t('fieldStats.empty')}
            </p>
          ) : (
            <div className="pb-1.5">
              {stats.items.map(({ value, count }) => {
                const color = statusColor(field, value)
                const term = clickable ? fieldSearchTerm(value) : ''
                const rowClass =
                  'grid w-full grid-cols-[minmax(0,1fr)_110px_36px_34px] items-center gap-2 px-3 py-1 text-left text-[11px]'
                const content = (
                  <>
                    <span className="truncate font-mono" style={{ color: color ?? 'var(--vl-text)' }}>
                      {value}
                    </span>
                    <span className="h-1.5 overflow-hidden rounded-full bg-[var(--vl-surface-2)]">
                      <span
                        className="block h-full rounded-full"
                        style={{
                          width: `${Math.max(3, Math.round((count / maxCount) * 100))}%`,
                          backgroundColor: color ?? 'var(--vl-accent)'
                        }}
                      />
                    </span>
                    <span className="text-right font-mono tabular-nums text-[var(--vl-text)]">
                      {count}
                    </span>
                    <span className="text-right font-mono tabular-nums text-[var(--vl-text-dim)]">
                      {Math.round((count / stats.withField) * 100)}%
                    </span>
                  </>
                )
                return term ? (
                  <button
                    key={value}
                    type="button"
                    title={value}
                    onClick={(e) => {
                      onPickValue(term, pickModeFromClick(e))
                      setOpen(false)
                    }}
                    className={`${rowClass} transition hover:bg-[var(--vl-hover)]`}
                  >
                    {content}
                  </button>
                ) : (
                  <div key={value} title={value} className={rowClass}>
                    {content}
                  </div>
                )
              })}
            </div>
          )}

          <p className="border-t border-[var(--vl-border-subtle)] px-3 py-1.5 text-[10.5px] text-[var(--vl-text-dim)]">
            {t(clickable ? 'fieldStats.hint' : 'fieldStats.hintReadonly')}
          </p>
        </div>
      )}
    </div>
  )
}
