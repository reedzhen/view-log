import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Copy, GlobeHemisphereWest, MagnifyingGlass, MinusCircle } from '@phosphor-icons/react'
import type { Locale } from '../../../shared/locale'
import { tryQuickDecode, type QuickDecodeResult } from '../../../shared/quickDecode'
import { isSearchableText, type FieldPickMode } from '../../../shared/searchQuery'
import { usePopoverDismiss } from '../hooks/useAnimatedPresence'
import { useCopyFeedback } from '../hooks/useCopyFeedback'
import { useI18n } from '../i18n'

interface QuickDecodePopoverProps {
  locale: Locale
  onPickInFile?: (text: string, mode: FieldPickMode) => void
  onGlobalSearch?: (text: string) => void
}

interface FloatingSelectionState {
  text: string
  canSearch: boolean
  decode: QuickDecodeResult | null
  left: number
  top: number
  placement: 'above' | 'below'
}

function toElement(node: Node | null): Element | null {
  if (!node) return null
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
}

function isInsideDecodeScope(node: Node | null): boolean {
  const el = toElement(node)
  if (!el) return false
  if (el.closest('input, textarea, [contenteditable="true"], [data-quick-decode-popover="true"]')) {
    return false
  }
  return Boolean(el.closest('[data-entry-id], [data-quick-decode-scope="true"]'))
}

export function QuickDecodePopover({
  locale,
  onPickInFile,
  onGlobalSearch
}: QuickDecodePopoverProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [state, setState] = useState<FloatingSelectionState | null>(null)
  const { copiedKey, copy, clear: clearCopy } = useCopyFeedback<'decode' | 'raw'>(1200)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const selTimerRef = useRef<number | null>(null)
  const rafRef = useRef<number | null>(null)

  const clearPopover = useCallback(() => {
    setState(null)
    clearCopy()
  }, [clearCopy])

  const inspectSelection = useCallback(() => {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setState((prev) => (prev ? null : prev))
      return
    }
    if (!isInsideDecodeScope(sel.anchorNode) || !isInsideDecodeScope(sel.focusNode)) {
      setState((prev) => (prev ? null : prev))
      return
    }
    const raw = sel.toString()
    const trimmed = raw.trim()
    if (!trimmed) {
      setState((prev) => (prev ? null : prev))
      return
    }
    const decode = tryQuickDecode(raw, { locale })
    const canSearch = isSearchableText(trimmed)
    if (!decode && !canSearch) {
      setState((prev) => (prev ? null : prev))
      return
    }
    const rect = sel.getRangeAt(0).getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) {
      setState((prev) => (prev ? null : prev))
      return
    }
    const margin = Math.min(260, Math.floor(window.innerWidth / 2) - 12)
    const centerX = Math.min(Math.max(rect.left + rect.width / 2, margin), window.innerWidth - margin)
    // Top rows sit right under the titlebar + toolbar (~108px); open below there so the toolbar stays unobstructed
    const placement: 'above' | 'below' = rect.top > (decode ? 185 : 145) ? 'above' : 'below'
    const top = placement === 'above' ? rect.top - 8 : rect.bottom + 8
    clearCopy()
    setState({ text: trimmed, canSearch, decode, left: centerX, top, placement })
  }, [locale, clearCopy])

  // Selection detection listeners (skip scheduling timers outside log decode scope)
  useEffect(() => {
    const cancelPending = (): void => {
      if (selTimerRef.current !== null) {
        window.clearTimeout(selTimerRef.current)
        selTimerRef.current = null
      }
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    }
    const onMouseUp = (e: MouseEvent): void => {
      if (popoverRef.current?.contains(e.target as Node)) return
      if (!isInsideDecodeScope(e.target as Node)) return
      cancelPending()
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null
        inspectSelection()
      })
    }
    const onSelectionChange = (): void => {
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed) {
        cancelPending()
        setState((prev) => (prev ? null : prev))
        return
      }
      if (!isInsideDecodeScope(sel.anchorNode) || !isInsideDecodeScope(sel.focusNode)) {
        cancelPending()
        setState((prev) => (prev ? null : prev))
        return
      }
      if (selTimerRef.current !== null) window.clearTimeout(selTimerRef.current)
      selTimerRef.current = window.setTimeout(() => {
        selTimerRef.current = null
        inspectSelection()
      }, 90)
    }

    document.addEventListener('mouseup', onMouseUp)
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      document.removeEventListener('mouseup', onMouseUp)
      document.removeEventListener('selectionchange', onSelectionChange)
      cancelPending()
    }
  }, [inspectSelection])

  // Dismissal listeners are only attached while the floating popover is visible
  const isOpen = state !== null
  usePopoverDismiss(isOpen, [popoverRef], clearPopover)
  useEffect(() => {
    if (!isOpen) return
    const onScroll = (): void => setState(null)
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    return () => window.removeEventListener('scroll', onScroll, { capture: true })
  }, [isOpen])

  if (!state) return null

  const runSelectionAction = (fn: (text: string) => void): void => {
    const text = state.text
    window.getSelection()?.removeAllRanges()
    clearPopover()
    fn(text)
  }

  return (
    <div
      ref={popoverRef}
      data-testid="quick-decode-popover"
      data-quick-decode-popover="true"
      data-decode-kind={state.decode?.kind}
      onMouseDown={(e) => e.preventDefault()}
      style={{
        left: `${state.left}px`,
        top: `${state.top}px`,
        transform: state.placement === 'above' ? 'translate(-50%, -100%)' : 'translate(-50%, 0)'
      }}
      className="fixed z-50 flex max-w-[min(520px,calc(100vw-24px))] flex-col gap-1.5 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-surface)] p-1.5 text-[11.5px] shadow-xl backdrop-blur-md select-none"
    >
      {state.decode && (
        <div className="flex items-center gap-2 rounded-md bg-[var(--vl-bg)] px-2 py-1">
          <span
            data-testid="quick-decode-badge"
            className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold"
            style={{ backgroundColor: 'var(--vl-accent-soft)', color: 'var(--vl-accent-text)' }}
          >
            {state.decode.badge}
          </span>

          <span
            data-testid="quick-decode-preview"
            title={state.decode.copyValue}
            className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--vl-text)]"
          >
            {state.decode.preview}
          </span>

          <button
            type="button"
            data-testid="quick-decode-copy-btn"
            onClick={() => void copy('decode', state.decode!.copyValue)}
            className="flex h-5 shrink-0 items-center gap-1 rounded border border-[var(--vl-border)] bg-[var(--vl-surface)] px-1.5 text-[10.5px] font-medium text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-accent)] hover:text-[var(--vl-text)]"
          >
            {copiedKey === 'decode' ? (
              <>
                <Check size={11} weight="bold" style={{ color: 'var(--vl-ctx)' }} />
                <span>{t('decode.copied')}</span>
              </>
            ) : (
              <>
                <Copy size={11} />
                <span>{state.canSearch ? t('selection.copyDecoded') : t('decode.copy')}</span>
              </>
            )}
          </button>
        </div>
      )}

      {state.canSearch && (
        <div className="flex items-center gap-1">
          <span
            title={state.text}
            className="max-w-[140px] truncate px-1 font-mono text-[11px] text-[var(--vl-text-muted)]"
          >
            {state.text}
          </span>
          <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-[var(--vl-border)]" />
          {onPickInFile && (
            <>
              <button
                type="button"
                data-testid="quick-sel-search"
                title={t('selection.searchTitle')}
                onClick={(e) => {
                  const mode: FieldPickMode = e.shiftKey ? 'append' : 'replace'
                  runSelectionAction((text) => onPickInFile(text, mode))
                }}
                className="flex h-6 shrink-0 items-center gap-1 rounded px-2 text-[11px] font-medium transition hover:opacity-90"
                style={{ backgroundColor: 'var(--vl-accent-soft)', color: 'var(--vl-accent-text)' }}
              >
                <MagnifyingGlass size={12} />
                <span>{t('selection.search')}</span>
              </button>
              <button
                type="button"
                data-testid="quick-sel-exclude"
                onClick={() => runSelectionAction((text) => onPickInFile(text, 'exclude'))}
                className="flex h-6 shrink-0 items-center gap-1 rounded px-2 text-[11px] text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-erro-bg)] hover:text-[var(--vl-erro)]"
              >
                <MinusCircle size={12} />
                <span>{t('selection.exclude')}</span>
              </button>
            </>
          )}
          {onGlobalSearch && (
            <button
              type="button"
              data-testid="quick-sel-global"
              onClick={() => runSelectionAction(onGlobalSearch)}
              className="flex h-6 shrink-0 items-center gap-1 rounded px-2 text-[11px] text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
            >
              <GlobeHemisphereWest size={12} />
              <span>{t('selection.globalSearch')}</span>
            </button>
          )}
          <button
            type="button"
            data-testid="quick-sel-copy"
            onClick={() => void copy('raw', state.text)}
            className="flex h-6 shrink-0 items-center gap-1 rounded px-2 text-[11px] text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
          >
            {copiedKey === 'raw' ? (
              <>
                <Check size={11} weight="bold" style={{ color: 'var(--vl-ctx)' }} />
                <span>{t('decode.copied')}</span>
              </>
            ) : (
              <>
                <Copy size={11} />
                <span>{t('decode.copy')}</span>
              </>
            )}
          </button>
        </div>
      )}
    </div>
  )
}
