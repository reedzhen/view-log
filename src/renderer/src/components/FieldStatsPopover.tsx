import { useMemo, useRef, useState } from 'react'
import { ChartBar, PushPin } from './icons'
import {
  computeDynamicFieldStats,
  computeFieldTopN,
  discoverDynamicFields,
  formatMetricValue,
  isClickableDynamicValue,
  MAX_PINNED_FIELDS,
  STATS_FIELDS,
  type NumericFieldSummary,
  type StatsField
} from '../../../shared/logFields'
import { fieldSearchTerm, pickModeFromClick, type FieldPickMode } from '../../../shared/searchQuery'
import type { LogEntry, LogLevel } from '../../../shared/types'
import { useAnimatedPresence, usePopoverDismiss } from '../hooks/useAnimatedPresence'
import { useI18n } from '../i18n'
import { getLevelStyle } from '../utils/constants'
import { AnchoredPopoverPanel } from './SlideOverDrawer'

// Short numeric/verb tokens (`status`, `method`) cause false matches in raw-line substring search/exclude
const CLICKABLE_BUILTIN_FIELDS: ReadonlySet<StatsField> = new Set(['path', 'clientIp', 'bizCode', 'ctx'])

type ActiveField = { kind: 'builtin'; name: StatsField } | { kind: 'dynamic'; name: string }

interface FieldStatsPopoverProps {
  entries: LogEntry[]
  pinnedFields?: readonly string[]
  onTogglePinField?: (field: string) => void
  onToggleLevel?: (level: LogLevel) => void
  onPickValue: (value: string, mode: FieldPickMode) => void
}

function fieldValueColor(field: ActiveField, value: string): string | undefined {
  if (field.kind !== 'builtin') return undefined
  if (field.name === 'status') {
    if (value.startsWith('5')) return 'var(--vl-erro)'
    if (value.startsWith('4')) return 'var(--vl-warn)'
    return undefined
  }
  if (field.name === 'level') {
    return getLevelStyle(value).color
  }
  return undefined
}

function NumericSummaryStrip({ summary }: { summary: NumericFieldSummary }): React.JSX.Element {
  const { t } = useI18n()
  const metrics = [
    { label: 'Min', value: formatMetricValue(summary.min, summary.unit) },
    { label: 'Avg', value: formatMetricValue(summary.avg, summary.unit) },
    { label: 'P95', value: formatMetricValue(summary.p95, summary.unit), emphasis: true },
    { label: 'P99', value: formatMetricValue(summary.p99, summary.unit), emphasis: true },
    { label: 'Max', value: formatMetricValue(summary.max, summary.unit) }
  ]
  return (
    <div
      data-testid="field-stats-numeric"
      title={t('fieldStats.numericTooltip', {
        count: summary.count,
        p50: formatMetricValue(summary.p50, summary.unit)
      })}
      className="mx-3 mb-2 grid grid-cols-5 gap-1 rounded-lg border border-[var(--vl-border-subtle)] bg-[var(--vl-bg)] px-2 py-1.5"
    >
      {metrics.map((m) => (
        <div key={m.label} className="min-w-0 text-center">
          <div className="text-vl-meta font-medium text-[var(--vl-text-dim)]">{m.label}</div>
          <div
            className={`truncate font-mono text-vl-meta font-semibold tabular-nums ${
              m.emphasis ? 'text-[var(--vl-accent-text)]' : 'text-[var(--vl-text)]'
            }`}
          >
            {m.value}
          </div>
        </div>
      ))}
    </div>
  )
}

export function FieldStatsPopover({
  entries,
  pinnedFields = [],
  onTogglePinField,
  onToggleLevel,
  onPickValue
}: FieldStatsPopoverProps): React.JSX.Element {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [pickedField, setPickedField] = useState<ActiveField | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const { mounted, visible } = useAnimatedPresence(open, 160)

  usePopoverDismiss(open, [containerRef], () => setOpen(false))

  // Only computed while the popover is mounted; all passes run over the bounded loaded list
  const builtinStats = useMemo(
    () =>
      mounted
        ? (Object.fromEntries(STATS_FIELDS.map((f) => [f, computeFieldTopN(entries, f)])) as Record<
            StatsField,
            ReturnType<typeof computeFieldTopN>
          >)
        : null,
    [mounted, entries]
  )

  const dynamicFields = useMemo(
    () => (mounted ? discoverDynamicFields(entries) : []),
    [mounted, entries]
  )

  const availableBuiltinFields = useMemo(
    () => (builtinStats ? STATS_FIELDS.filter((f) => builtinStats[f].withField > 0) : []),
    [builtinStats]
  )

  const activeField: ActiveField = useMemo(() => {
    if (pickedField) {
      if (pickedField.kind === 'builtin' && builtinStats && builtinStats[pickedField.name].withField > 0) {
        return pickedField
      }
      if (
        pickedField.kind === 'dynamic' &&
        dynamicFields.some((f) => f.name === pickedField.name)
      ) {
        return pickedField
      }
    }
    const firstBuiltin = STATS_FIELDS.find((f) => builtinStats && builtinStats[f].withField > 0)
    if (firstBuiltin) return { kind: 'builtin', name: firstBuiltin }
    if (dynamicFields.length > 0) return { kind: 'dynamic', name: dynamicFields[0].name }
    return { kind: 'builtin', name: 'status' }
  }, [pickedField, builtinStats, dynamicFields])

  const activeDynamicStats = useMemo(
    () =>
      mounted && activeField.kind === 'dynamic'
        ? computeDynamicFieldStats(entries, activeField.name)
        : null,
    [mounted, activeField, entries]
  )

  const stats =
    activeField.kind === 'builtin'
      ? builtinStats?.[activeField.name]
        ? { ...builtinStats[activeField.name], numeric: null }
        : null
      : activeDynamicStats

  const maxCount = stats?.items[0]?.count ?? 1
  const canPinActive = Boolean(activeField.kind === 'dynamic' && onTogglePinField)
  const isPinned =
    activeField.kind === 'dynamic' && pinnedFields.includes(activeField.name)
  const pinLimitReached = !isPinned && pinnedFields.length >= MAX_PINNED_FIELDS

  const isLevelField = activeField.kind === 'builtin' && activeField.name === 'level'
  const anyItemClickable =
    activeField.kind === 'builtin'
      ? (isLevelField && Boolean(onToggleLevel)) || CLICKABLE_BUILTIN_FIELDS.has(activeField.name)
      : Boolean(stats?.items.some((item) => isClickableDynamicValue(item.value)))

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        data-testid="field-stats-trigger"
        onClick={() => setOpen((v) => !v)}
        title={t('fieldStats.buttonTitle')}
        className={`flex h-4.5 items-center gap-1 rounded px-1.5 font-sans text-vl-meta font-medium transition ${
          open
            ? ''
            : 'text-[var(--vl-text-muted)] hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]'
        }`}
        style={
          open
            ? {
                backgroundColor: 'var(--vl-accent-soft)',
                color: 'var(--vl-accent-text)'
              }
            : undefined
        }
      >
        <ChartBar size={11} />
        <span>{t('fieldStats.button')}</span>
      </button>

      {mounted && stats && builtinStats && (
        <AnchoredPopoverPanel visible={visible} widthClass="w-[420px]">
          <div className="flex items-center justify-between gap-2 px-3 pt-2.5 pb-2">
            <div className="flex min-w-0 items-baseline gap-2">
              <p className="shrink-0 text-vl-body font-semibold text-[var(--vl-text)]">
                {t('fieldStats.button')}
              </p>
              <p className="truncate text-vl-meta text-[var(--vl-text-dim)]">
                {t('fieldStats.subtitle', { total: entries.length, withField: stats.withField })}
              </p>
            </div>

            {canPinActive && activeField.kind === 'dynamic' && (
              <button
                type="button"
                data-testid="field-stats-pin"
                disabled={pinLimitReached}
                onClick={() => onTogglePinField!(activeField.name)}
                title={
                  isPinned
                    ? t('fieldStats.unpinField', { field: activeField.name })
                    : pinLimitReached
                      ? t('fieldStats.pinLimitHint', { max: MAX_PINNED_FIELDS })
                      : t('fieldStats.pinField', { field: activeField.name })
                }
                className="flex h-5 shrink-0 items-center gap-1 rounded border px-1.5 text-vl-meta font-medium transition disabled:cursor-not-allowed disabled:opacity-45"
                style={
                  isPinned
                    ? {
                        borderColor: 'var(--vl-accent)',
                        backgroundColor: 'var(--vl-accent-soft)',
                        color: 'var(--vl-accent-text)'
                      }
                    : {
                        borderColor: 'var(--vl-border)',
                        color: 'var(--vl-text-muted)'
                      }
                }
              >
                <PushPin size={11} weight={isPinned ? 'fill' : 'regular'} />
                <span>{isPinned ? t('fieldStats.pinned') : t('fieldStats.pin')}</span>
              </button>
            )}
          </div>

          {(availableBuiltinFields.length > 0 || dynamicFields.length > 0) && (
            <div className="mx-3 mb-2 space-y-1.5">
              {availableBuiltinFields.length > 0 && (
                <div className="flex flex-wrap items-center gap-1">
                  {availableBuiltinFields.map((f) => {
                    const selected = activeField.kind === 'builtin' && activeField.name === f
                    return (
                      <button
                        key={f}
                        type="button"
                        onClick={() => setPickedField({ kind: 'builtin', name: f })}
                        className={`h-6 rounded-md border px-2 text-vl-meta transition ${
                          selected
                            ? 'border-[var(--vl-border)] bg-[var(--vl-surface-2)] font-medium text-[var(--vl-text)]'
                            : 'border-transparent bg-[var(--vl-bg)] text-[var(--vl-text-muted)] hover:border-[var(--vl-border-subtle)] hover:text-[var(--vl-text)]'
                        }`}
                      >
                        {t(`fieldStats.field.${f}` as const)}
                      </button>
                    )
                  })}
                </div>
              )}

              {dynamicFields.length > 0 && (
                <div className="flex flex-wrap items-center gap-1">
                  {dynamicFields.map((df) => {
                    const selected = activeField.kind === 'dynamic' && activeField.name === df.name
                    const pinned = pinnedFields.includes(df.name)
                    return (
                      <button
                        key={df.name}
                        type="button"
                        data-testid="dynamic-field-chip"
                        onClick={() => setPickedField({ kind: 'dynamic', name: df.name })}
                        title={`${df.name} (${df.count})`}
                        className={`inline-flex h-5 max-w-[140px] items-center gap-1 rounded border px-1.5 font-mono text-vl-meta transition ${
                          selected
                            ? 'font-medium'
                            : 'border-[var(--vl-border-subtle)] bg-[var(--vl-bg)] text-[var(--vl-text-muted)] hover:border-[var(--vl-border)] hover:text-[var(--vl-text)]'
                        }`}
                        style={
                          selected
                            ? {
                                borderColor: 'var(--vl-accent)',
                                backgroundColor: 'var(--vl-accent-soft)',
                                color: 'var(--vl-accent-text)'
                              }
                            : undefined
                        }
                      >
                        {pinned && <PushPin size={9} weight="fill" className="shrink-0 opacity-80" />}
                        <span className="truncate">{df.name}</span>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {stats.numeric && <NumericSummaryStrip summary={stats.numeric} />}

          {stats.items.length === 0 ? (
            <p className="px-3 pb-3 text-center text-vl-meta text-[var(--vl-text-dim)]">
              {t('fieldStats.empty')}
            </p>
          ) : (
            <div className="max-h-[240px] overflow-y-auto pb-1.5">
              {stats.items.map(({ value, count }) => {
                const color = fieldValueColor(activeField, value)
                const isLevelClick = isLevelField && Boolean(onToggleLevel)
                const term = isLevelClick
                  ? ''
                  : activeField.kind === 'builtin'
                    ? CLICKABLE_BUILTIN_FIELDS.has(activeField.name)
                      ? fieldSearchTerm(value)
                      : ''
                    : isClickableDynamicValue(value)
                      ? fieldSearchTerm(value)
                      : ''
                const rowClass =
                  'grid w-full grid-cols-[minmax(0,1fr)_110px_36px_34px] items-center gap-2 px-3 py-1 text-left text-vl-meta'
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
                return isLevelClick ? (
                  <button
                    key={value}
                    type="button"
                    title={t('row.levelClickTitle', { level: value })}
                    onClick={() => {
                      onToggleLevel!(value as LogLevel)
                      setOpen(false)
                    }}
                    className={`${rowClass} transition hover:bg-[var(--vl-hover)]`}
                  >
                    {content}
                  </button>
                ) : term ? (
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

          <p className="border-t border-[var(--vl-border-subtle)] px-3 py-1.5 text-vl-meta text-[var(--vl-text-dim)]">
            {t(
              isLevelField && Boolean(onToggleLevel)
                ? 'fieldStats.hintLevel'
                : anyItemClickable
                  ? 'fieldStats.hint'
                  : 'fieldStats.hintReadonly'
            )}
          </p>
        </AnchoredPopoverPanel>
      )}
    </div>
  )
}
