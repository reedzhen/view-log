import { createContext, memo, useContext, useEffect, useMemo, useState } from 'react'
import {
  ArrowSquareOut,
  BracketsCurly,
  CaretDown,
  CaretRight,
  Check,
  Code,
  Copy,
  FunnelSimple,
  PushPin,
  Rows
} from './icons'
import { findStackLocationSpan } from '../../../shared/codeLocation'
import { getEntryRawText, splitHighlightWithRegex } from '../../../shared/logEntry'
import {
  getEntryFieldValue,
  isClickableDynamicValue,
  isPinnableField,
  MAX_PINNED_FIELDS,
  tryParseNestedJson
} from '../../../shared/logFields'
import {
  overlayMessageHighlights,
  splitBase64Tokens,
  tokenizeLogMessage,
  type Base64Meta,
  type MessageTokenKind
} from '../../../shared/messageTokens'
import {
  isSearchableText,
  pickModeFromClick,
  type FieldPickMode
} from '../../../shared/searchQuery'
import type { LogEntry, LogLevel } from '../../../shared/types'
import { stripHttpQuery } from '../../../shared/utils'
import { useCopyFeedback } from '../hooks/useCopyFeedback'
import { useI18n } from '../i18n'
import { getLevelStyle } from '../utils/constants'
import { formatBytes } from '../utils/format'

export interface LogViewerContextValue {
  canOpenInIde: boolean
  preferredIdeLabel: string
  pinnedFields: readonly string[]
  onTogglePinField?: (field: string) => void
  onToggleLevel?: (level: LogLevel) => void
  onOpenCodeLocation: (codeLocation: string) => void
  onCrossFileTrace: (traceId: string, sourceFile: string) => void
}

const EMPTY_PINNED_FIELDS: readonly string[] = []

const DEFAULT_LOG_VIEWER_CTX: LogViewerContextValue = {
  canOpenInIde: false,
  preferredIdeLabel: 'IDE',
  pinnedFields: EMPTY_PINNED_FIELDS,
  onOpenCodeLocation: () => {},
  onCrossFileTrace: () => {}
}

const LogViewerContext = createContext<LogViewerContextValue>(DEFAULT_LOG_VIEWER_CTX)
export const LogViewerProvider = LogViewerContext.Provider
export const useLogViewerContext = (): LogViewerContextValue => useContext(LogViewerContext)

const EMPTY_STRINGS: readonly string[] = []
const SOURCE_BADGE_CLASS =
  'shrink-0 rounded bg-[var(--vl-surface-2)] px-1.5 py-0.5 text-vl-meta font-medium text-[var(--vl-text-secondary)]'

interface LogEntryRowProps {
  entry: LogEntry
  highlightRegex?: RegExp | null
  /** `true` / `false`: expand / collapse every stack; `null`: expand only stacks containing a search hit. */
  globalExpandStacks: boolean | null
  showSourceBadge?: boolean
  isFocused?: boolean
  allowCrossFileTrace?: boolean
  onPickFieldValue?: (value: string, mode: FieldPickMode) => void
  onViewContext?: (entry: LogEntry) => void
  onOpenSourceFile?: (entry: LogEntry) => void
}

function tokenColor(kind: MessageTokenKind): string | undefined {
  switch (kind) {
    case 'key':
      return 'var(--vl-tok-key)'
    case 'val':
      return 'var(--vl-tok-val)'
    case 'dim':
      return 'var(--vl-text-dim)'
    case 'erro':
      return 'var(--vl-erro)'
    default:
      return undefined
  }
}

const MARK_STYLE = { backgroundColor: 'var(--vl-mark-bg)', color: 'var(--vl-mark-fg)' }

function InteractiveTag({
  interactive,
  className,
  interactiveClass,
  style,
  children,
  ...rest
}: {
  interactive: boolean
  className: string
  interactiveClass: string
  style?: React.CSSProperties
  title?: string
  onClick?: React.MouseEventHandler<HTMLElement>
  onMouseDown?: React.MouseEventHandler<HTMLElement>
  'data-testid'?: string
  children: React.ReactNode
}): React.JSX.Element {
  if (interactive) {
    return (
      <button type="button" className={`${className} ${interactiveClass}`} style={style} {...rest}>
        {children}
      </button>
    )
  }
  return (
    <span className={className} style={style} title={rest.title} data-testid={rest['data-testid']}>
      {children}
    </span>
  )
}

function renderMarkedRanges(
  text: string,
  matchRanges?: ReadonlyArray<readonly [number, number]>
): React.ReactNode {
  if (!matchRanges?.length) return text
  const parts: React.ReactNode[] = []
  let cursor = 0
  matchRanges.forEach(([start, end], i) => {
    if (start > cursor) parts.push(<span key={`t${i}`}>{text.slice(cursor, start)}</span>)
    parts.push(
      <mark key={`m${i}`} className="rounded-xs px-0.5" style={MARK_STYLE}>
        {text.slice(start, end)}
      </mark>
    )
    cursor = end
  })
  if (cursor < text.length) parts.push(<span key="tail">{text.slice(cursor)}</span>)
  return parts
}

const FoldableBase64Span = memo(function FoldableBase64Span({
  text,
  meta,
  matchRanges
}: {
  text: string
  meta: Base64Meta
  matchRanges?: ReadonlyArray<readonly [number, number]>
}): React.JSX.Element {
  const { t } = useI18n()
  const hasMatch = Boolean(matchRanges?.length)
  const [manualOpen, setManualOpen] = useState<boolean | null>(null)
  useEffect(() => setManualOpen(null), [hasMatch, text])

  const expanded = manualOpen ?? hasMatch
  const label = meta.mediaLabel
    ? `Base64 · ${meta.mediaLabel} · ${formatBytes(meta.bytes)}`
    : `Base64 · ${formatBytes(meta.bytes)}`
  const pill = (
    <button
      type="button"
      data-testid={expanded ? 'base64-collapse-pill' : 'base64-fold-pill'}
      onClick={() => setManualOpen(!expanded)}
      title={t(expanded ? 'row.collapseBase64' : 'row.expandBase64', {
        chars: text.length.toLocaleString()
      })}
      className={`inline-flex items-center gap-1 rounded border px-1.5 align-baseline font-sans text-[11px] leading-[16px] transition select-none ${
        expanded
          ? 'mr-1 border-[var(--vl-accent)] bg-[var(--vl-accent-soft)] text-[var(--vl-accent-text)] hover:opacity-85'
          : 'mx-0.5 border-[var(--vl-border)] bg-[var(--vl-surface-2)] text-[var(--vl-text-secondary)] hover:border-[var(--vl-accent)] hover:bg-[var(--vl-accent-soft)] hover:text-[var(--vl-accent-text)]'
      }`}
    >
      {expanded ? (
        <CaretDown size={10} className="shrink-0" />
      ) : (
        <CaretRight size={10} className="shrink-0 opacity-75" />
      )}
      <span>{label}</span>
    </button>
  )

  return expanded ? (
    <span data-testid="base64-expanded" className="break-all">
      {pill}
      {renderMarkedRanges(text, matchRanges)}
    </span>
  ) : (
    pill
  )
})

const LogMessageText = memo(function LogMessageText({
  text,
  regex,
  syntaxHighlight = false
}: {
  text: string
  regex: RegExp | null
  syntaxHighlight?: boolean
}): React.JSX.Element {
  const tokens = useMemo(
    () => (syntaxHighlight ? tokenizeLogMessage(text) : splitBase64Tokens(text)),
    [text, syntaxHighlight]
  )
  const runs = useMemo(() => overlayMessageHighlights(tokens, text, regex), [tokens, text, regex])

  if (runs.length === 0) {
    return <></>
  }
  if (
    runs.length === 1 &&
    runs[0].kind !== 'base64' &&
    !runs[0].highlighted &&
    !tokenColor(runs[0].kind)
  ) {
    return <>{runs[0].text}</>
  }

  return (
    <>
      {runs.map((run, i) => {
        if (run.kind === 'base64' && run.base64) {
          return (
            <FoldableBase64Span
              key={i}
              text={run.text}
              meta={run.base64}
              matchRanges={run.matchRanges}
            />
          )
        }
        if (run.highlighted) {
          return (
            <mark key={i} className="rounded-xs px-0.5" style={MARK_STYLE}>
              {run.text}
            </mark>
          )
        }
        const color = tokenColor(run.kind)
        return color ? (
          <span key={i} style={{ color }}>
            {run.text}
          </span>
        ) : (
          <span key={i}>{run.text}</span>
        )
      })}
    </>
  )
})

const HighlightedText = memo(function HighlightedText({
  text,
  regex
}: {
  text: string
  regex: RegExp | null
}): React.JSX.Element {
  const segments = useMemo(() => splitHighlightWithRegex(text, regex), [text, regex])

  if (segments.length === 1 && !segments[0].highlighted) {
    return <>{text}</>
  }

  return (
    <>
      {segments.map((seg, i) =>
        seg.highlighted ? (
          <mark key={i} className="rounded-xs px-0.5" style={MARK_STYLE}>
            {seg.text}
          </mark>
        ) : (
          <span key={i}>{seg.text}</span>
        )
      )}
    </>
  )
})

interface JsonFieldRow {
  depth: number
  key?: string
  /** Dot-path (`key` or `parent.key`) when pinnable to the row list; omitted for deeper or array entries. */
  fieldPath?: string
  display: string
  /** Raw scalar string for search / exclude / copy; omitted on structural brackets or empty values. */
  rawValue?: string
  valueKind: 'str' | 'num' | 'bool' | 'null' | 'struct'
}

const MAX_JSON_ROWS = 200
const MAX_JSON_DEPTH = 6

function formatFullPrettyJson(rawLine: string): string {
  try {
    return JSON.stringify(JSON.parse(rawLine.trim()), null, 2)
  } catch {
    return rawLine
  }
}

function flattenJsonForDisplay(
  rawLine: string
): { rows: JsonFieldRow[]; truncated: boolean } | null {
  try {
    const parsed = JSON.parse(rawLine.trim()) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rows: JsonFieldRow[] = []
    let truncated = false

    const pushEntry = (
      key: string | undefined,
      raw: unknown,
      depth: number,
      parentPath?: string
    ): void => {
      if (rows.length >= MAX_JSON_ROWS) {
        truncated = true
        return
      }
      const fieldPath =
        key !== undefined && depth <= 1 ? (parentPath ? `${parentPath}.${key}` : key) : undefined
      const val = depth === 0 ? tryParseNestedJson(raw) : raw
      if (val === null) {
        rows.push({ depth, key, display: 'null', valueKind: 'null' })
        return
      }
      if (typeof val === 'string') {
        rows.push({
          depth,
          key,
          fieldPath,
          display: JSON.stringify(val),
          rawValue: val.trim() ? val : undefined,
          valueKind: 'str'
        })
        return
      }
      if (typeof val === 'number') {
        const s = String(val)
        rows.push({ depth, key, fieldPath, display: s, rawValue: s, valueKind: 'num' })
        return
      }
      if (typeof val === 'boolean') {
        const s = String(val)
        rows.push({ depth, key, fieldPath, display: s, rawValue: s, valueKind: 'bool' })
        return
      }
      if (Array.isArray(val)) {
        if (val.length === 0 || depth >= MAX_JSON_DEPTH) {
          rows.push({ depth, key, display: JSON.stringify(val), valueKind: 'struct' })
          return
        }
        rows.push({ depth, key, display: '[', valueKind: 'struct' })
        for (let i = 0; i < val.length; i++) {
          if (rows.length >= MAX_JSON_ROWS) {
            truncated = true
            break
          }
          pushEntry(undefined, val[i], depth + 1)
        }
        if (rows.length < MAX_JSON_ROWS) rows.push({ depth, display: ']', valueKind: 'struct' })
        else truncated = true
        return
      }
      if (typeof val === 'object') {
        const entries = Object.entries(val as Record<string, unknown>)
        if (entries.length === 0 || depth >= MAX_JSON_DEPTH) {
          rows.push({ depth, key, display: JSON.stringify(val), valueKind: 'struct' })
          return
        }
        rows.push({ depth, key, display: '{', valueKind: 'struct' })
        const childParent = depth === 0 ? key : undefined
        for (const [k, v] of entries) {
          if (rows.length >= MAX_JSON_ROWS) {
            truncated = true
            break
          }
          pushEntry(k, v, depth + 1, childParent)
        }
        if (rows.length < MAX_JSON_ROWS) rows.push({ depth, display: '}', valueKind: 'struct' })
        else truncated = true
      }
    }

    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (rows.length >= MAX_JSON_ROWS) {
        truncated = true
        break
      }
      pushEntry(k, v, 0)
    }
    return rows.length > 0 ? { rows, truncated } : null
  } catch {
    return null
  }
}

function jsonValueColor(kind: JsonFieldRow['valueKind']): string {
  switch (kind) {
    case 'str':
      return 'var(--vl-tok-val)'
    case 'num':
      return 'var(--vl-warn)'
    case 'bool':
      return 'var(--vl-ctx)'
    default:
      return 'var(--vl-text-dim)'
  }
}

const JsonFieldList = memo(function JsonFieldList({
  rows,
  truncated,
  rawHeader,
  regex,
  pinnedFields,
  onTogglePinField,
  onPickFieldValue
}: {
  rows: readonly JsonFieldRow[]
  truncated: boolean
  rawHeader: string
  regex: RegExp | null
  pinnedFields: readonly string[]
  onTogglePinField?: (field: string) => void
  onPickFieldValue?: (value: string, mode: FieldPickMode) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const { copiedKey, copy } = useCopyFeedback<string>(1200)
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)
  const [showFullRaw, setShowFullRaw] = useState(false)

  const fullRawText = useMemo(
    () => (showFullRaw ? formatFullPrettyJson(rawHeader) : ''),
    [showFullRaw, rawHeader]
  )

  if (showFullRaw) {
    return (
      <pre className="mt-1.5 ml-2 max-h-[380px] overflow-auto rounded-md border border-[var(--vl-border-subtle)] bg-[var(--vl-code-bg)] px-3 py-2 font-mono text-vl-meta leading-[1.6] whitespace-pre-wrap break-words text-[var(--vl-text-secondary)] @[740px]:ml-[40px]">
        <LogMessageText text={fullRawText} regex={regex} />
      </pre>
    )
  }

  return (
    <div
      data-testid="json-field-list"
      className="mt-1.5 ml-2 max-h-[380px] overflow-auto rounded-md border border-[var(--vl-border-subtle)] bg-[var(--vl-code-bg)] py-1.5 font-mono text-vl-meta leading-[1.6] @[740px]:ml-[40px]"
      onMouseLeave={() => setHoveredIdx(null)}
    >
      {rows.map((row, idx) => {
        const actionValue = row.rawValue
        const rowKey = String(idx)
        const copied = copiedKey === rowKey
        const showActions = Boolean(actionValue && (hoveredIdx === idx || copied))
        const canSearch = Boolean(actionValue && onPickFieldValue && isSearchableText(actionValue))
        const pinnablePath =
          row.fieldPath && onTogglePinField && isPinnableField(row.fieldPath, actionValue)
            ? row.fieldPath
            : undefined
        const isPinned = Boolean(pinnablePath && pinnedFields.includes(pinnablePath))
        const pinDisabled = Boolean(pinnablePath && !isPinned && pinnedFields.length >= MAX_PINNED_FIELDS)
        return (
          <div
            key={idx}
            data-testid={actionValue ? 'json-field-row' : undefined}
            onMouseEnter={actionValue ? () => setHoveredIdx(idx) : undefined}
            className="relative flex items-baseline gap-1.5 px-3 py-[1px] hover:bg-[var(--vl-hover)]"
            style={{ paddingLeft: `${12 + row.depth * 14}px` }}
          >
            {row.key !== undefined && (
              <span className="shrink-0 text-[var(--vl-tok-key)]">
                &quot;{row.key}&quot;:
              </span>
            )}
            <span
              className="min-w-0 flex-1 break-all"
              style={{ color: jsonValueColor(row.valueKind) }}
            >
              {row.valueKind === 'str' ? (
                <LogMessageText text={row.display} regex={regex} />
              ) : (
                <HighlightedText text={row.display} regex={regex} />
              )}
            </span>
            {showActions && actionValue && (
              <span className="absolute top-1/2 right-2 z-10 flex -translate-y-1/2 items-center gap-1 rounded bg-[var(--vl-code-bg)] pl-1 font-sans shadow-sm select-none">
                {pinnablePath && (
                  <button
                    type="button"
                    data-testid="json-field-pin"
                    disabled={pinDisabled}
                    title={
                      isPinned
                        ? t('fieldStats.unpinField', { field: pinnablePath })
                        : pinDisabled
                          ? t('fieldStats.pinLimitHint', { max: MAX_PINNED_FIELDS })
                          : t('fieldStats.pinField', { field: pinnablePath })
                    }
                    onClick={() => onTogglePinField!(pinnablePath)}
                    className="flex h-[20px] items-center gap-0.5 rounded border px-1.5 text-vl-meta transition disabled:cursor-not-allowed disabled:opacity-45"
                    style={
                      isPinned
                        ? {
                            borderColor: 'var(--vl-accent)',
                            backgroundColor: 'var(--vl-accent-soft)',
                            color: 'var(--vl-accent-text)'
                          }
                        : {
                            borderColor: 'var(--vl-border)',
                            backgroundColor: 'var(--vl-surface)',
                            color: 'var(--vl-text-secondary)'
                          }
                    }
                  >
                    <PushPin size={10} weight={isPinned ? 'fill' : 'regular'} />
                    <span>{isPinned ? t('fieldStats.pinned') : t('fieldStats.pin')}</span>
                  </button>
                )}
                {canSearch && (
                  <>
                    <button
                      type="button"
                      data-testid="json-field-search"
                      title={t('selection.searchTitle')}
                      onClick={(e) => onPickFieldValue!(actionValue, e.shiftKey ? 'append' : 'replace')}
                      className="rounded border border-[var(--vl-border)] bg-[var(--vl-surface)] px-1.5 text-vl-meta leading-[18px] text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-accent)] hover:bg-[var(--vl-accent-soft)] hover:text-[var(--vl-accent-text)]"
                    >
                      {t('selection.search')}
                    </button>
                    <button
                      type="button"
                      data-testid="json-field-exclude"
                      onClick={() => onPickFieldValue!(actionValue, 'exclude')}
                      className="rounded border border-[var(--vl-border)] bg-[var(--vl-surface)] px-1.5 text-vl-meta leading-[18px] text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-erro)] hover:bg-[var(--vl-erro-bg)] hover:text-[var(--vl-erro)]"
                    >
                      {t('selection.exclude')}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => void copy(rowKey, actionValue)}
                  className="rounded border border-[var(--vl-border)] bg-[var(--vl-surface)] px-1.5 text-vl-meta leading-[18px] text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-accent)] hover:text-[var(--vl-text)]"
                >
                  {copied ? t('decode.copied') : t('decode.copy')}
                </button>
              </span>
            )}
          </div>
        )
      })}
      {truncated && (
        <div className="mt-1 flex items-center justify-between border-t border-[var(--vl-border-subtle)] px-3 pt-1.5 font-sans text-[11px] text-[var(--vl-text-dim)]">
          <span>{t('row.jsonTruncated', { max: MAX_JSON_ROWS })}</span>
          <button
            type="button"
            onClick={() => setShowFullRaw(true)}
            className="font-medium text-[var(--vl-accent-text)] hover:underline"
          >
            {t('row.jsonShowFull')}
          </button>
        </div>
      )}
    </div>
  )
})

function hasTextSelectionIn(el: Node): boolean {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || !sel.toString()) return false
  return sel.containsNode(el, true)
}

export const LogEntryRow = memo(function LogEntryRow({
  entry,
  highlightRegex = null,
  globalExpandStacks,
  showSourceBadge = false,
  isFocused = false,
  allowCrossFileTrace = true,
  onPickFieldValue,
  onViewContext,
  onOpenSourceFile
}: LogEntryRowProps): React.JSX.Element {
  const { t } = useI18n()
  const {
    canOpenInIde,
    preferredIdeLabel,
    pinnedFields,
    onTogglePinField,
    onToggleLevel,
    onOpenCodeLocation,
    onCrossFileTrace: viewerCrossFileTrace
  } = useLogViewerContext()
  const onCrossFileTrace = allowCrossFileTrace ? viewerCrossFileTrace : undefined
  const stackLines = entry.stackLines ?? EMPTY_STRINGS
  const hasStack = stackLines.length > 0
  const hasMultilineBody = Boolean(entry.multilineBody && entry.multilineBody.length > 1)
  const hasJsonDetail = Boolean(entry.isJson && entry.rawHeader)

  const matchedInsideStack = useMemo(
    () => Boolean(entry.matchedLines?.some((ln) => ln > entry.startLine)),
    [entry.matchedLines, entry.startLine]
  )

  const [localStackOpen, setLocalStackOpen] = useState<boolean | null>(null)
  const [jsonOpen, setJsonOpen] = useState(false)
  const [bodyOpen, setBodyOpen] = useState(false)
  const [showRaw, setShowRaw] = useState(false)
  const [hovered, setHovered] = useState(false)
  const { copiedKey, copy } = useCopyFeedback<'row'>(1400)
  const copied = copiedKey === 'row'
  const showActionBar = hovered || showRaw || copied

  useEffect(() => {
    setLocalStackOpen(null)
  }, [globalExpandStacks])

  const stackExpanded = localStackOpen ?? globalExpandStacks ?? matchedInsideStack

  const matchedLineSet = useMemo(
    () =>
      stackExpanded && entry.matchedLines && entry.matchedLines.length > 0
        ? new Set(entry.matchedLines)
        : null,
    [stackExpanded, entry.matchedLines]
  )

  const parsedStackMeta = useMemo(() => {
    if (!stackExpanded || stackLines.length === 0) return null
    return stackLines.map((line) => {
      const span = findStackLocationSpan(line)
      return {
        span,
        isFilePathLine: Boolean(span) || /\/[a-zA-Z0-9_.-]+\//.test(line)
      }
    })
  }, [stackExpanded, stackLines])

  const jsonData = useMemo(() => {
    if (!jsonOpen || !entry.isJson || !entry.rawHeader) return null
    return flattenJsonForDisplay(entry.rawHeader)
  }, [jsonOpen, entry.isJson, entry.rawHeader])

  const makeFieldPickProps = (value: string) =>
    onPickFieldValue && value
      ? {
          onMouseDown: (e: React.MouseEvent<HTMLElement>) => {
            // Prevent browser Shift+Click text range extension from triggering `hasTextSelectionIn`
            if (e.shiftKey) e.preventDefault()
          },
          onClick: (e: React.MouseEvent<HTMLElement>) => {
            if (!e.shiftKey && hasTextSelectionIn(e.currentTarget)) return
            onPickFieldValue(value, pickModeFromClick(e))
          },
          title: t('row.fieldClickTitle', { value })
        }
      : {}

  const handleCopy = (): void => {
    void copy('row', getEntryRawText(entry))
  }

  const rowBgClass = isFocused ? 'bg-[var(--vl-accent-soft)]' : 'hover:bg-[var(--vl-hover)]'

  return (
    <div
      data-entry-id={entry.id}
      data-focused-row={isFocused ? 'true' : undefined}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      className={`group relative select-text border-b border-[var(--vl-row-divider)] px-3 py-[7px] transition-colors @[740px]:px-3.5 ${rowBgClass}`}
    >
      <div
        className={`flex items-start gap-x-2 gap-y-1 font-mono text-vl-body leading-[1.5] ${
          showSourceBadge ? 'flex-wrap' : 'flex-wrap @[740px]:flex-nowrap'
        }`}
      >
        {/* Line number */}
        <span
          title={
            entry.startLine <= 0
              ? t('row.lineRangeApprox')
              : entry.endLine > entry.startLine
                ? t('row.lineRangeMulti', { start: entry.startLine, end: entry.endLine })
                : t('row.lineRange', { start: entry.startLine })
          }
          className="w-8 shrink-0 pt-[1px] text-right text-vl-meta tabular-nums text-[var(--vl-text-dim)] select-none"
        >
          {entry.startLine > 0 ? entry.startLine : '·'}
        </span>

        {/* Source file badge (cross-file TraceDrawer / GlobalSearchDrawer) */}
        {showSourceBadge && (
          <InteractiveTag
            interactive={Boolean(onOpenSourceFile)}
            onClick={onOpenSourceFile ? () => onOpenSourceFile(entry) : undefined}
            title={onOpenSourceFile ? t('row.openSourceFileTitle', { file: entry.sourceFile }) : undefined}
            className={SOURCE_BADGE_CLASS}
            interactiveClass="transition hover:bg-[var(--vl-accent-soft)] hover:text-[var(--vl-accent-text)]"
          >
            {entry.sourceFile}
          </InteractiveTag>
        )}

        {/* Time */}
        {entry.displayTime && (
          <span
            title={entry.timestamp}
            className="shrink-0 text-vl-meta tabular-nums text-[var(--vl-text-muted)]"
          >
            {entry.displayTime}
          </span>
        )}

        {/* Level */}
        <InteractiveTag
          interactive={Boolean(onToggleLevel && entry.level !== 'RAW')}
          data-testid="row-level-badge"
          onClick={onToggleLevel && entry.level !== 'RAW' ? () => onToggleLevel(entry.level) : undefined}
          title={
            onToggleLevel && entry.level !== 'RAW'
              ? t('row.levelClickTitle', { level: entry.level })
              : undefined
          }
          className="mt-[1px] inline-flex w-[38px] shrink-0 justify-center rounded px-1 text-vl-meta leading-[18px] font-semibold tracking-wide"
          interactiveClass="transition hover:opacity-80"
          style={getLevelStyle(entry.level)}
        >
          {entry.level}
        </InteractiveTag>

        {/* TraceId link (warm muted tone at rest, highlights on hover) */}
        {entry.traceId && (
          <InteractiveTag
            interactive={Boolean(onCrossFileTrace)}
            onClick={onCrossFileTrace ? () => onCrossFileTrace(entry.traceId!, entry.sourceFile) : undefined}
            title={onCrossFileTrace ? t('row.traceTitle', { id: entry.traceId }) : entry.traceId}
            className="inline-flex shrink-0 items-center rounded px-1 -mx-0.5 text-vl-meta text-[var(--vl-trace-muted)]"
            interactiveClass="transition hover:bg-[var(--vl-trace-bg)] hover:text-[var(--vl-trace)]"
          >
            {entry.traceId.slice(0, 8)}
          </InteractiveTag>
        )}

        {/* Context tag */}
        {entry.ctx && (
          <InteractiveTag
            interactive={Boolean(onPickFieldValue)}
            {...(onPickFieldValue ? makeFieldPickProps(entry.ctx) : {})}
            title={onPickFieldValue ? t('row.ctxTitle', { ctx: entry.ctx }) : entry.ctx}
            className="inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-vl-meta font-medium"
            interactiveClass="transition hover:opacity-85"
            style={{ color: 'var(--vl-ctx)', backgroundColor: 'var(--vl-ctx-bg)' }}
          >
            <HighlightedText text={entry.ctx} regex={highlightRegex} />
          </InteractiveTag>
        )}

        {/* Pinned dynamic field columns (compact table view without extra headers) */}
        {pinnedFields.length > 0 &&
          pinnedFields.map((field) => {
            const val = getEntryFieldValue(entry, field)
            if (!val) return null
            const clickable = Boolean(onPickFieldValue && isClickableDynamicValue(val))
            return (
              <InteractiveTag
                key={field}
                interactive={clickable}
                data-testid="pinned-field-cell"
                {...(clickable ? makeFieldPickProps(val) : {})}
                title={
                  clickable
                    ? t('row.fieldClickTitle', { value: `${field}=${val}` })
                    : `${field}=${val}`
                }
                className="inline-flex max-w-[150px] shrink-0 items-center gap-0.5 rounded border border-[var(--vl-border-subtle)] bg-[var(--vl-surface-2)] px-1.5 py-0.5 text-vl-meta leading-[16px]"
                interactiveClass="transition hover:border-[var(--vl-accent)] hover:bg-[var(--vl-accent-soft)]"
              >
                <span className="shrink-0 text-[var(--vl-text-dim)]">{field}=</span>
                <span className="truncate font-medium text-[var(--vl-text-secondary)]">
                  <HighlightedText text={val} regex={highlightRegex} />
                </span>
              </InteractiveTag>
            )
          })}

        {/* Message content */}
        <div
          className={`min-w-0 break-words text-[var(--vl-text)] ${
            showSourceBadge
              ? 'order-last mt-1 w-full pl-[40px]'
              : 'order-last w-full pl-2 @[740px]:order-none @[740px]:w-auto @[740px]:flex-1 @[740px]:pl-0'
          }`}
        >
          {showRaw ? (
            <span className="text-[var(--vl-text-secondary)]">
              <LogMessageText text={entry.rawHeader || entry.message} regex={highlightRegex} />
            </span>
          ) : entry.http ? (
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              {entry.http.method && (
                <span className="text-vl-meta font-semibold text-[var(--vl-text-muted)]">
                  {entry.http.method}
                </span>
              )}
              {(() => {
                const pathTerm = stripHttpQuery(entry.http.path) || entry.http.path
                const clickable = Boolean(onPickFieldValue && pathTerm)
                return (
                  <span
                    data-testid="http-field-path"
                    {...makeFieldPickProps(pathTerm)}
                    className={`font-medium ${
                      clickable
                        ? '-mx-1 cursor-pointer rounded px-1 transition hover:bg-[var(--vl-accent-soft)]'
                        : ''
                    }`}
                    style={{ color: 'var(--vl-path)' }}
                  >
                    <HighlightedText text={entry.http.path || entry.message} regex={highlightRegex} />
                  </span>
                )
              })()}
              {entry.http.statusCode > 0 && (!entry.http.bizCode || entry.http.statusCode >= 400) && (
                <span
                  data-testid="http-field-status"
                  className="rounded px-1.5 text-vl-meta leading-[18px] font-medium tabular-nums"
                  style={
                    entry.http.statusCode >= 500
                      ? { color: 'var(--vl-erro)', backgroundColor: 'var(--vl-surface-2)' }
                      : entry.http.statusCode >= 400
                        ? { color: 'var(--vl-warn)', backgroundColor: 'var(--vl-surface-2)' }
                        : { color: 'var(--vl-text-muted)', backgroundColor: 'var(--vl-surface-2)' }
                  }
                >
                  {entry.http.statusCode}
                </span>
              )}
              {entry.http.bizCode && (
                <span
                  data-testid="http-field-bizcode"
                  {...makeFieldPickProps(entry.http.bizCode)}
                  className={`rounded bg-[var(--vl-surface-2)] px-1.5 text-vl-meta leading-[18px] font-medium text-[var(--vl-text-secondary)] ${
                    onPickFieldValue ? 'cursor-pointer transition hover:text-[var(--vl-text)]' : ''
                  }`}
                >
                  {entry.http.bizCode}
                </span>
              )}
              {entry.http.bizMessage && (
                <span className="font-sans text-vl-body font-medium text-[var(--vl-text)]">
                  <HighlightedText text={entry.http.bizMessage} regex={highlightRegex} />
                </span>
              )}
              {entry.http.clientIp && (
                <span
                  data-testid="http-field-ip"
                  {...makeFieldPickProps(entry.http.clientIp)}
                  className={`text-vl-meta text-[var(--vl-text-dim)] transition-colors group-hover:text-[var(--vl-text-muted)] ${
                    onPickFieldValue
                      ? '-mx-1 cursor-pointer rounded px-1 hover:bg-[var(--vl-accent-soft)] hover:text-[var(--vl-accent-text)]'
                      : ''
                  }`}
                >
                  {entry.http.clientIp}
                </span>
              )}
            </div>
          ) : (
            <LogMessageText text={entry.message} regex={highlightRegex} syntaxHighlight />
          )}
        </div>

        {/* Right quiet persistent indicators (Full body / open JSON / compact Stack count) + hover action pill */}
        <div
          className={`relative flex shrink-0 items-center gap-1 select-none ${
            showSourceBadge ? 'ml-auto' : 'ml-auto @[740px]:ml-0'
          }`}
        >
          {/* Floating hover action bar: mounted only on hovered/active row to keep virtual row DOM lean */}
          {showActionBar && (
            <div
              className={`absolute top-1/2 z-10 flex -translate-y-1/2 items-center gap-0.5 rounded-md border border-[var(--vl-border)] bg-[var(--vl-surface)] p-0.5 shadow-sm select-none ${
                hasMultilineBody || (hasJsonDetail && jsonOpen) || hasStack
                  ? 'right-full mr-1.5'
                  : 'right-0'
              }`}
            >
              {hasJsonDetail && (
                <button
                  type="button"
                  onClick={() => setJsonOpen((v) => !v)}
                  title={jsonOpen ? t('row.collapseJson') : t('row.expandJson')}
                  className="flex h-6 items-center gap-1 rounded px-1.5 text-vl-meta whitespace-nowrap transition hover:bg-[var(--vl-surface-2)]"
                  style={
                    jsonOpen
                      ? { backgroundColor: 'var(--vl-accent-soft)', color: 'var(--vl-accent-text)' }
                      : { color: 'var(--vl-text-muted)' }
                  }
                >
                  <BracketsCurly size={12} />
                  <span>JSON</span>
                </button>
              )}

              {entry.http && !entry.isJson && (
                <button
                  type="button"
                  onClick={() => setShowRaw((v) => !v)}
                  title={showRaw ? t('row.summaryView') : t('row.rawView')}
                  className="flex h-6 items-center gap-1 rounded px-1.5 text-vl-meta whitespace-nowrap transition hover:bg-[var(--vl-surface-2)]"
                  style={
                    showRaw
                      ? { backgroundColor: 'var(--vl-accent-soft)', color: 'var(--vl-accent-text)' }
                      : { color: 'var(--vl-text-muted)' }
                  }
                >
                  <Code size={12} />
                  <span>{t('row.rawButton')}</span>
                </button>
              )}

              {entry.traceId && onPickFieldValue && (
                <button
                  type="button"
                  onClick={() => onPickFieldValue(entry.traceId!, 'replace')}
                  title={t('row.filterInFileTitle')}
                  className="flex h-6 items-center gap-1 rounded px-1.5 text-vl-meta whitespace-nowrap text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]"
                >
                  <FunnelSimple size={12} />
                  <span>{t('row.filterInFile')}</span>
                </button>
              )}

              {onViewContext && (
                <button
                  type="button"
                  onClick={() => onViewContext(entry)}
                  title={t('row.contextTitle')}
                  className="flex h-6 items-center gap-1 rounded px-1.5 text-vl-meta whitespace-nowrap text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]"
                >
                  <Rows size={12} />
                  <span>{t('row.contextButton')}</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleCopy}
                title={t('row.copyTitle')}
                className="flex h-6 w-6 items-center justify-center rounded text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]"
              >
                {copied ? (
                  <Check size={13} style={{ color: 'var(--vl-ctx)' }} />
                ) : (
                  <Copy size={13} />
                )}
              </button>
            </div>
          )}

          {hasMultilineBody && (
            <button
              type="button"
              onClick={() => setBodyOpen((v) => !v)}
              className={`flex items-center gap-1 rounded px-1.5 py-0.5 text-vl-meta font-medium transition ${
                bodyOpen
                  ? ''
                  : 'text-[var(--vl-text-muted)] hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]'
              }`}
              style={
                bodyOpen
                  ? { backgroundColor: 'var(--vl-accent-soft)', color: 'var(--vl-accent-text)' }
                  : undefined
              }
            >
              {bodyOpen ? <CaretDown size={11} /> : <CaretRight size={11} />}
              <span>{t('row.fullBody', { count: entry.multilineBody!.length })}</span>
            </button>
          )}

          {hasJsonDetail && jsonOpen && (
            <button
              type="button"
              onClick={() => setJsonOpen(false)}
              title={t('row.collapseJson')}
              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-vl-meta font-medium transition hover:opacity-85"
              style={{ backgroundColor: 'var(--vl-accent-soft)', color: 'var(--vl-accent-text)' }}
            >
              <BracketsCurly size={11} />
              <span>JSON</span>
            </button>
          )}

          {hasStack && (
            <button
              type="button"
              onClick={() => setLocalStackOpen(!stackExpanded)}
              title={t(stackExpanded ? 'row.collapseStackTitle' : 'row.expandStackTitle', {
                count: stackLines.length
              })}
              className={`flex items-center gap-1 rounded px-1.5 py-0.5 text-vl-meta font-medium tabular-nums transition ${
                matchedInsideStack || stackExpanded
                  ? ''
                  : 'text-[var(--vl-text-muted)] group-hover:text-[var(--vl-text-secondary)] hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]'
              }`}
              style={
                matchedInsideStack
                  ? { backgroundColor: 'var(--vl-warn-bg)', color: 'var(--vl-warn)' }
                  : stackExpanded
                    ? { backgroundColor: 'var(--vl-surface-2)', color: 'var(--vl-text)' }
                    : undefined
              }
            >
              {stackExpanded ? <CaretDown size={11} /> : <CaretRight size={11} />}
              <span>Stack {stackLines.length}</span>
            </button>
          )}
        </div>
      </div>

      {/* Expandable multi-line body */}
      {hasMultilineBody && bodyOpen && (
        <div className="mt-1.5 ml-2 max-h-[360px] overflow-auto rounded-md border border-[var(--vl-border-subtle)] bg-[var(--vl-code-bg)] px-3 py-2 font-mono text-vl-meta leading-[1.6] text-[var(--vl-text-secondary)] @[740px]:ml-[40px]">
          {entry.multilineBody!.map((line, idx) => (
            <div key={idx} className="whitespace-pre">
              <LogMessageText text={line} regex={highlightRegex} />
            </div>
          ))}
        </div>
      )}

      {/* Expandable JSON viewer */}
      {hasJsonDetail &&
        jsonOpen &&
        (jsonData ? (
          <JsonFieldList
            rows={jsonData.rows}
            truncated={jsonData.truncated}
            rawHeader={entry.rawHeader}
            regex={highlightRegex}
            pinnedFields={pinnedFields}
            onTogglePinField={onTogglePinField}
            onPickFieldValue={onPickFieldValue}
          />
        ) : (
          <pre className="mt-1.5 ml-2 max-h-[380px] overflow-auto rounded-md border border-[var(--vl-border-subtle)] bg-[var(--vl-code-bg)] px-3 py-2 font-mono text-vl-meta leading-[1.6] whitespace-pre-wrap break-words text-[var(--vl-text-secondary)] @[740px]:ml-[40px]">
            <LogMessageText text={entry.rawHeader} regex={highlightRegex} />
          </pre>
        ))}

      {/* Collapsible Stack block */}
      {hasStack && stackExpanded && (
        <div className="mt-1.5 ml-2 overflow-x-auto rounded-md border border-[var(--vl-border-subtle)] bg-[var(--vl-code-bg)] px-3 py-2 font-mono text-vl-meta leading-[1.6] @[740px]:ml-[40px]">
          {stackLines.map((line, idx) => {
            const hasPhysicalStackLines = !entry.isJson && entry.endLine > entry.startLine
            const lineNo = hasPhysicalStackLines
              ? entry.endLine - stackLines.length + 1 + idx
              : idx + 1
            const isMatchedLine =
              hasPhysicalStackLines && matchedLineSet ? matchedLineSet.has(lineNo) : false
            const meta = parsedStackMeta?.[idx]
            const span = meta?.span ?? null
            const isFilePathLine = meta?.isFilePathLine ?? false

            return (
              <div
                key={idx}
                className="flex gap-2.5 whitespace-pre rounded px-1 -mx-1"
                style={isMatchedLine ? { backgroundColor: 'var(--vl-warn-bg)' } : undefined}
              >
                <span className="w-8 shrink-0 text-right text-vl-meta text-[var(--vl-text-dim)] select-none">
                  {lineNo}
                </span>
                <span
                  style={{
                    color: isFilePathLine ? 'var(--vl-path)' : 'var(--vl-text-secondary)'
                  }}
                >
                  {span ? (
                    <>
                      <HighlightedText text={line.slice(0, span.index)} regex={highlightRegex} />
                      <button
                        type="button"
                        onClick={() => onOpenCodeLocation(span.loc)}
                        title={
                          canOpenInIde
                            ? t('row.openInIde', { ide: preferredIdeLabel, loc: span.loc })
                            : t('row.bindIdeFirst', { loc: span.loc })
                        }
                        className="inline-flex items-center gap-0.5 rounded px-0.5 underline decoration-dotted underline-offset-2 transition hover:bg-[var(--vl-accent-soft)] hover:text-[var(--vl-accent-text)] hover:decoration-solid"
                      >
                        <HighlightedText text={span.display} regex={highlightRegex} />
                        <ArrowSquareOut
                          size={11}
                          className={`shrink-0 ${canOpenInIde ? 'opacity-75' : 'opacity-40'}`}
                        />
                      </button>
                      <HighlightedText
                        text={line.slice(span.index + span.display.length)}
                        regex={highlightRegex}
                      />
                    </>
                  ) : (
                    <HighlightedText text={line} regex={highlightRegex} />
                  )}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
})
