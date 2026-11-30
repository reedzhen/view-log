import { memo, useEffect, useMemo, useState } from 'react'
import {
  ArrowSquareOut,
  BracketsCurly,
  CaretDown,
  CaretRight,
  Check,
  Code,
  Copy,
  FunnelSimple,
  Rows
} from '@phosphor-icons/react'
import { findStackLocationSpan } from '../../../shared/codeLocation'
import { getEntryRawText, splitHighlightWithRegex } from '../../../shared/logEntry'
import {
  overlayMessageHighlights,
  tokenizeLogMessage,
  type MessageTokenKind
} from '../../../shared/messageTokens'
import type { LogEntry, LogLevel } from '../../../shared/types'
import { useCopyFeedback } from '../hooks/useCopyFeedback'
import { useI18n } from '../i18n'

const EMPTY_STRINGS: readonly string[] = []
const SOURCE_BADGE_CLASS =
  'shrink-0 rounded bg-[var(--vl-surface-2)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--vl-text-secondary)]'

interface LogEntryRowProps {
  entry: LogEntry
  highlightRegex?: RegExp | null
  /** `true` / `false`: expand / collapse every stack; `null`: expand only stacks containing a search hit. */
  globalExpandStacks: boolean | null
  syntaxHighlight: boolean
  showSourceBadge?: boolean
  isFocused?: boolean
  canOpenInIde?: boolean
  preferredIdeLabel?: string
  onOpenCodeLocation?: (codeLocation: string) => void
  onFilterKeywordInFile?: (keyword: string) => void
  onCrossFileTrace?: (traceId: string, sourceFile: string) => void
  onViewContext?: (entry: LogEntry) => void
  onOpenSourceFile?: (entry: LogEntry) => void
}

function levelBadgeStyle(level: LogLevel): { color: string; backgroundColor: string } {
  switch (level) {
    case 'ERRO':
      return { color: 'var(--vl-erro)', backgroundColor: 'var(--vl-erro-bg)' }
    case 'WARN':
      return { color: 'var(--vl-warn)', backgroundColor: 'var(--vl-warn-bg)' }
    case 'INFO':
      return { color: 'var(--vl-info)', backgroundColor: 'var(--vl-info-bg)' }
    case 'HTTP':
      return { color: 'var(--vl-ctx)', backgroundColor: 'var(--vl-ctx-bg)' }
    default:
      return { color: 'var(--vl-debu)', backgroundColor: 'var(--vl-debu-bg)' }
  }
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

const SyntaxHighlightedMessage = memo(function SyntaxHighlightedMessage({
  text,
  regex
}: {
  text: string
  regex: RegExp | null
}): React.JSX.Element {
  const tokens = useMemo(() => tokenizeLogMessage(text), [text])
  const runs = useMemo(() => overlayMessageHighlights(tokens, text, regex), [tokens, text, regex])

  if (runs.length === 0) {
    return <></>
  }
  if (runs.length === 1 && !runs[0].highlighted && !tokenColor(runs[0].kind)) {
    return <>{runs[0].text}</>
  }

  return (
    <>
      {runs.map((run, i) => {
        if (run.highlighted) {
          return (
            <mark
              key={i}
              className="rounded-xs px-0.5"
              style={{ backgroundColor: 'var(--vl-mark-bg)', color: 'var(--vl-mark-fg)' }}
            >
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
          <mark
            key={i}
            className="rounded-xs px-0.5"
            style={{ backgroundColor: 'var(--vl-mark-bg)', color: 'var(--vl-mark-fg)' }}
          >
            {seg.text}
          </mark>
        ) : (
          <span key={i}>{seg.text}</span>
        )
      )}
    </>
  )
})

function formatRawJsonLine(rawLine: string): string {
  try {
    const parsed = JSON.parse(rawLine.trim()) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return rawLine
    }
    const enhanced: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (
          (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
          (trimmed.startsWith('[') && trimmed.endsWith(']'))
        ) {
          try {
            enhanced[key] = JSON.parse(trimmed)
            continue
          } catch {
            // keep string
          }
        }
      }
      enhanced[key] = value
    }
    return JSON.stringify(enhanced, null, 2)
  } catch {
    return rawLine
  }
}

export const LogEntryRow = memo(function LogEntryRow({
  entry,
  highlightRegex = null,
  globalExpandStacks,
  syntaxHighlight,
  showSourceBadge = false,
  isFocused = false,
  canOpenInIde = false,
  preferredIdeLabel = 'IDE',
  onOpenCodeLocation,
  onFilterKeywordInFile,
  onCrossFileTrace,
  onViewContext,
  onOpenSourceFile
}: LogEntryRowProps): React.JSX.Element {
  const { t } = useI18n()
  const stackLines = entry.stackLines ?? EMPTY_STRINGS
  const hasStack = stackLines.length > 0
  const hasMultilineBody = Boolean(entry.multilineBody && entry.multilineBody.length > 1)
  const hasJsonDetail = Boolean(entry.isJson && entry.rawHeader)
  const resolvedRegex = highlightRegex

  const matchedLineSet = useMemo(
    () => (entry.matchedLines && entry.matchedLines.length > 0 ? new Set(entry.matchedLines) : null),
    [entry.matchedLines]
  )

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

  const prettyJson = useMemo(() => {
    if (!jsonOpen || !entry.isJson || !entry.rawHeader) return ''
    return formatRawJsonLine(entry.rawHeader)
  }, [jsonOpen, entry.isJson, entry.rawHeader])

  const handleCopy = (): void => {
    void copy('row', getEntryRawText(entry))
  }

  // Thin level bar keeps ERRO/WARN rows easy to spot while scrolling, without tinting the whole row
  const borderLeftColor = isFocused
    ? 'var(--vl-accent)'
    : entry.level === 'ERRO'
      ? 'color-mix(in srgb, var(--vl-erro) 75%, transparent)'
      : entry.level === 'WARN'
        ? 'color-mix(in srgb, var(--vl-warn) 65%, transparent)'
        : 'transparent'

  const rowBgClass = isFocused ? 'bg-[var(--vl-accent-soft)]' : 'hover:bg-[var(--vl-hover)]'

  return (
    <div
      data-entry-id={entry.id}
      data-focused-row={isFocused ? 'true' : undefined}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      className={`group relative select-text border-b border-l-2 border-[var(--vl-border-subtle)] px-3 py-[7px] transition-colors @[740px]:px-3.5 ${rowBgClass}`}
      style={{ borderLeftColor }}
    >
      <div
        className={`flex items-start gap-x-2 gap-y-1 font-mono text-[12px] leading-[1.5] ${
          showSourceBadge ? 'flex-wrap' : 'flex-wrap @[740px]:flex-nowrap'
        }`}
      >
        {/* Line number */}
        <span
          title={
            entry.endLine > entry.startLine
              ? t('row.lineRangeMulti', { start: entry.startLine, end: entry.endLine })
              : t('row.lineRange', { start: entry.startLine })
          }
          className="w-10 shrink-0 pt-[1px] text-right text-[11px] tabular-nums text-[var(--vl-text-dim)] select-none"
        >
          {entry.startLine}
        </span>

        {/* Source file badge (cross-file TraceDrawer / GlobalSearchDrawer) */}
        {showSourceBadge &&
          (onOpenSourceFile ? (
            <button
              type="button"
              onClick={() => onOpenSourceFile(entry)}
              title={t('row.openSourceFileTitle', { file: entry.sourceFile })}
              className={`${SOURCE_BADGE_CLASS} transition hover:bg-[var(--vl-accent-soft)] hover:text-[var(--vl-accent-text)]`}
            >
              {entry.sourceFile}
            </button>
          ) : (
            <span className={SOURCE_BADGE_CLASS}>{entry.sourceFile}</span>
          ))}

        {/* Time */}
        {entry.displayTime && (
          <span
            title={entry.timestamp}
            className="shrink-0 text-[11.5px] tabular-nums text-[var(--vl-text-muted)]"
          >
            {entry.displayTime}
          </span>
        )}

        {/* Level */}
        <span
          className="mt-[1px] inline-flex w-[38px] shrink-0 justify-center rounded px-1 text-[10px] leading-[18px] font-semibold tracking-wide"
          style={levelBadgeStyle(entry.level)}
        >
          {entry.level}
        </span>

        {/* TraceId link (stable width on hover -- no inline text shift) */}
        {entry.traceId &&
          (onCrossFileTrace ? (
            <button
              type="button"
              onClick={() => onCrossFileTrace(entry.traceId!, entry.sourceFile)}
              title={t('row.traceTitle', { id: entry.traceId })}
              className="inline-flex shrink-0 items-center rounded px-1 -mx-0.5 text-[11px] transition hover:bg-[var(--vl-trace-bg)]"
              style={{ color: 'var(--vl-trace)' }}
            >
              <span>{entry.traceId.slice(0, 10)}</span>
            </button>
          ) : (
            <span
              title={entry.traceId}
              className="inline-flex shrink-0 items-center rounded px-1 -mx-0.5 text-[11px]"
              style={{ color: 'var(--vl-trace)' }}
            >
              {entry.traceId.slice(0, 10)}
            </span>
          ))}

        {/* Context tag */}
        {entry.ctx &&
          (onFilterKeywordInFile ? (
            <button
              type="button"
              onClick={() => onFilterKeywordInFile(entry.ctx!)}
              title={t('row.ctxTitle', { ctx: entry.ctx })}
              className="inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[11px] font-medium transition hover:opacity-85"
              style={{ color: 'var(--vl-ctx)', backgroundColor: 'var(--vl-ctx-bg)' }}
            >
              <HighlightedText text={entry.ctx} regex={resolvedRegex} />
            </button>
          ) : (
            <span
              title={entry.ctx}
              className="inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[11px] font-medium"
              style={{ color: 'var(--vl-ctx)', backgroundColor: 'var(--vl-ctx-bg)' }}
            >
              <HighlightedText text={entry.ctx} regex={resolvedRegex} />
            </span>
          ))}

        {/* Message content */}
        <div
          className={`min-w-0 break-words text-[var(--vl-text)] ${
            showSourceBadge
              ? 'order-last mt-1 w-full pl-[48px]'
              : 'order-last w-full pl-2 @[740px]:order-none @[740px]:w-auto @[740px]:flex-1 @[740px]:pl-0'
          }`}
        >
          {showRaw ? (
            <span className="text-[var(--vl-text-secondary)]">
              <HighlightedText text={entry.rawHeader || entry.message} regex={resolvedRegex} />
            </span>
          ) : entry.http ? (
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              {entry.http.method && (
                <span className="text-[11px] font-semibold text-[var(--vl-text-muted)]">
                  {entry.http.method}
                </span>
              )}
              <span className="font-medium" style={{ color: 'var(--vl-path)' }}>
                <HighlightedText text={entry.http.path || entry.message} regex={resolvedRegex} />
              </span>
              {entry.http.statusCode > 0 && (!entry.http.bizCode || entry.http.statusCode >= 400) && (
                <span
                  className="rounded px-1.5 text-[11px] leading-[18px] font-semibold tabular-nums"
                  style={
                    entry.http.statusCode >= 500
                      ? { color: 'var(--vl-erro)', backgroundColor: 'var(--vl-erro-bg)' }
                      : entry.http.statusCode >= 400
                        ? { color: 'var(--vl-warn)', backgroundColor: 'var(--vl-warn-bg)' }
                        : { color: 'var(--vl-text-muted)', backgroundColor: 'var(--vl-surface-2)' }
                  }
                >
                  {entry.http.statusCode}
                </span>
              )}
              {entry.http.bizCode && (
                <span
                  className="rounded px-1.5 text-[11px] leading-[18px] font-semibold"
                  style={{ color: 'var(--vl-erro)', backgroundColor: 'var(--vl-erro-bg)' }}
                >
                  {entry.http.bizCode}
                </span>
              )}
              {entry.http.bizMessage && (
                <span className="font-sans text-[12.5px] font-medium text-[var(--vl-text)]">
                  <HighlightedText text={entry.http.bizMessage} regex={resolvedRegex} />
                </span>
              )}
              {entry.http.clientIp && (
                <span className="text-[11px] text-[var(--vl-text-dim)]">{entry.http.clientIp}</span>
              )}
            </div>
          ) : syntaxHighlight ? (
            <SyntaxHighlightedMessage text={entry.message} regex={resolvedRegex} />
          ) : (
            <HighlightedText text={entry.message} regex={resolvedRegex} />
          )}
        </div>

        {/* Right persistent controls (Full body / JSON / Stack) + non-overlapping hover action pill */}
        <div
          className={`relative flex shrink-0 items-center gap-1 select-none ${
            showSourceBadge ? 'ml-auto' : 'ml-auto @[740px]:ml-0'
          }`}
        >
          {/* Floating hover action bar: mounted only on hovered/active row to keep virtual row DOM lean */}
          {showActionBar && (
            <div
              className={`absolute top-1/2 z-10 flex -translate-y-1/2 items-center gap-0.5 rounded-md border border-[var(--vl-border)] bg-[var(--vl-surface)] p-0.5 shadow-sm select-none ${
                hasMultilineBody || hasJsonDetail || hasStack ? 'right-full mr-1.5' : 'right-0'
              }`}
            >
              {entry.http && !entry.isJson && (
                <button
                  type="button"
                  onClick={() => setShowRaw((v) => !v)}
                  title={showRaw ? t('row.summaryView') : t('row.rawView')}
                  className="flex h-6 items-center gap-1 rounded px-1.5 text-[11px] whitespace-nowrap transition hover:bg-[var(--vl-surface-2)]"
                  style={
                    showRaw
                      ? { backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }
                      : { color: 'var(--vl-text-muted)' }
                  }
                >
                  <Code size={12} />
                  <span>{t('row.rawButton')}</span>
                </button>
              )}

              {entry.traceId && onFilterKeywordInFile && (
                <button
                  type="button"
                  onClick={() => onFilterKeywordInFile(entry.traceId!)}
                  title={t('row.filterInFileTitle')}
                  className="flex h-6 items-center gap-1 rounded px-1.5 text-[11px] whitespace-nowrap text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]"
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
                  className="flex h-6 items-center gap-1 rounded px-1.5 text-[11px] whitespace-nowrap text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]"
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
              className={`flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium transition ${
                bodyOpen
                  ? ''
                  : 'text-[var(--vl-text-muted)] hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]'
              }`}
              style={
                bodyOpen
                  ? { backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }
                  : undefined
              }
            >
              {bodyOpen ? <CaretDown size={11} /> : <CaretRight size={11} />}
              <span>{t('row.fullBody', { count: entry.multilineBody!.length })}</span>
            </button>
          )}

          {hasJsonDetail && (
            <button
              type="button"
              onClick={() => setJsonOpen((v) => !v)}
              title={jsonOpen ? t('row.collapseJson') : t('row.expandJson')}
              className={`flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium transition ${
                jsonOpen
                  ? ''
                  : 'text-[var(--vl-text-muted)] hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]'
              }`}
              style={
                jsonOpen
                  ? { backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }
                  : undefined
              }
            >
              <BracketsCurly size={12} />
              <span>JSON</span>
            </button>
          )}

          {hasStack && (
            <button
              type="button"
              onClick={() => setLocalStackOpen(!stackExpanded)}
              className={`flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium transition ${
                matchedInsideStack || stackExpanded
                  ? ''
                  : 'text-[var(--vl-text-muted)] hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]'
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
        <div className="mt-1.5 ml-2 max-h-[360px] overflow-auto rounded-md border border-[var(--vl-border)] bg-[var(--vl-code-bg)] px-3 py-2 font-mono text-[11.5px] leading-[1.55] text-[var(--vl-text-secondary)] @[740px]:ml-[48px]">
          {entry.multilineBody!.map((line, idx) => (
            <div key={idx} className="whitespace-pre">
              <HighlightedText text={line} regex={resolvedRegex} />
            </div>
          ))}
        </div>
      )}

      {/* Expandable JSON viewer */}
      {hasJsonDetail && jsonOpen && (
        <pre className="mt-1.5 ml-2 max-h-[380px] overflow-auto rounded-md border border-[var(--vl-border)] bg-[var(--vl-code-bg)] px-3 py-2 font-mono text-[11.5px] leading-[1.55] whitespace-pre-wrap break-words text-[var(--vl-text-secondary)] @[740px]:ml-[48px]">
          <HighlightedText text={prettyJson} regex={resolvedRegex} />
        </pre>
      )}

      {/* Collapsible Stack block */}
      {hasStack && stackExpanded && (
        <div className="mt-1.5 ml-2 overflow-x-auto rounded-md border border-[var(--vl-border)] bg-[var(--vl-code-bg)] px-3 py-2 font-mono text-[11.5px] leading-[1.55] @[740px]:ml-[48px]">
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
                <span className="w-8 shrink-0 text-right text-[10.5px] text-[var(--vl-text-dim)] select-none">
                  {lineNo}
                </span>
                <span
                  style={{
                    color: isFilePathLine ? 'var(--vl-path)' : 'var(--vl-text-secondary)'
                  }}
                >
                  {onOpenCodeLocation && span ? (
                    <>
                      <HighlightedText text={line.slice(0, span.index)} regex={resolvedRegex} />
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
                        <HighlightedText text={span.display} regex={resolvedRegex} />
                        <ArrowSquareOut
                          size={11}
                          className={`shrink-0 ${canOpenInIde ? 'opacity-75' : 'opacity-40'}`}
                        />
                      </button>
                      <HighlightedText
                        text={line.slice(span.index + span.display.length)}
                        regex={resolvedRegex}
                      />
                    </>
                  ) : (
                    <HighlightedText text={line} regex={resolvedRegex} />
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
