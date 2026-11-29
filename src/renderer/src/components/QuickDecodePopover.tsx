import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Copy } from '@phosphor-icons/react'
import type { Locale } from '../../../shared/locale'
import { tryQuickDecode, type QuickDecodeResult } from '../../../shared/quickDecode'
import { useCopyFeedback } from '../hooks/useCopyFeedback'
import { useI18n } from '../i18n'

interface QuickDecodePopoverProps {
  locale: Locale
}

interface FloatingDecodeState {
  result: QuickDecodeResult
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

export function QuickDecodePopover({ locale }: QuickDecodePopoverProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [state, setState] = useState<FloatingDecodeState | null>(null)
  const { copiedKey, copy, clear: clearCopy } = useCopyFeedback<'decode'>(1200)
  const copied = copiedKey === 'decode'
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const selTimerRef = useRef<number | null>(null)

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
    const text = sel.toString()
    const result = tryQuickDecode(text, { locale })
    if (!result) {
      setState((prev) => (prev ? null : prev))
      return
    }
    const rect = sel.getRangeAt(0).getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) {
      setState((prev) => (prev ? null : prev))
      return
    }
    const centerX = Math.min(Math.max(rect.left + rect.width / 2, 160), window.innerWidth - 160)
    const placement: 'above' | 'below' = rect.top > 56 ? 'above' : 'below'
    const top = placement === 'above' ? rect.top - 8 : rect.bottom + 8
    clearCopy()
    setState({ result, left: centerX, top, placement })
  }, [locale, clearCopy])

  // Selection detection listeners (skip scheduling timers outside log decode scope)
  useEffect(() => {
    const onMouseUp = (e: MouseEvent): void => {
      if (popoverRef.current?.contains(e.target as Node)) return
      if (!isInsideDecodeScope(e.target as Node)) return
      window.requestAnimationFrame(inspectSelection)
    }
    const onSelectionChange = (): void => {
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed) {
        if (selTimerRef.current !== null) {
          window.clearTimeout(selTimerRef.current)
          selTimerRef.current = null
        }
        setState((prev) => (prev ? null : prev))
        return
      }
      if (!isInsideDecodeScope(sel.anchorNode) || !isInsideDecodeScope(sel.focusNode)) {
        if (selTimerRef.current !== null) {
          window.clearTimeout(selTimerRef.current)
          selTimerRef.current = null
        }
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
      if (selTimerRef.current !== null) {
        window.clearTimeout(selTimerRef.current)
        selTimerRef.current = null
      }
    }
  }, [inspectSelection])

  // Dismissal listeners are only attached while the floating popover is visible
  const isOpen = state !== null
  useEffect(() => {
    if (!isOpen) return
    const onMouseDown = (e: MouseEvent): void => {
      if (popoverRef.current?.contains(e.target as Node)) return
      setState(null)
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        clearPopover()
      }
    }
    const onScroll = (): void => {
      setState(null)
    }

    document.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('scroll', onScroll, { capture: true })
    }
  }, [isOpen, clearPopover])

  if (!state) return null

  const handleCopy = (): void => {
    void copy('decode', state.result.copyValue)
  }

  return (
    <div
      ref={popoverRef}
      data-testid="quick-decode-popover"
      data-quick-decode-popover="true"
      data-decode-kind={state.result.kind}
      style={{
        left: `${state.left}px`,
        top: `${state.top}px`,
        transform: state.placement === 'above' ? 'translate(-50%, -100%)' : 'translate(-50%, 0)'
      }}
      className="fixed z-50 flex max-w-[min(520px,calc(100vw-24px))] items-center gap-2 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-surface)] px-2.5 py-1.5 text-[11.5px] shadow-xl backdrop-blur-md"
    >
      <span
        data-testid="quick-decode-badge"
        className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold"
        style={{ backgroundColor: 'var(--vl-accent-soft)', color: 'var(--vl-accent-text)' }}
      >
        {state.result.badge}
      </span>

      <span
        data-testid="quick-decode-preview"
        title={state.result.copyValue}
        className="min-w-0 truncate font-mono text-[11.5px] text-[var(--vl-text)]"
      >
        {state.result.preview}
      </span>

      <button
        type="button"
        data-testid="quick-decode-copy-btn"
        onMouseDown={(e) => e.preventDefault()}
        onClick={handleCopy}
        className="flex h-5 shrink-0 items-center gap-1 rounded border border-[var(--vl-border)] bg-[var(--vl-bg)] px-1.5 text-[10.5px] font-medium text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-accent)] hover:text-[var(--vl-text)]"
      >
        {copied ? (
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
  )
}
