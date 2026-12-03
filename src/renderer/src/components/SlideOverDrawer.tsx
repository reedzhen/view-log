import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { Check, X } from '@phosphor-icons/react'
import { useAnimatedPresence } from '../hooks/useAnimatedPresence'
import { useI18n } from '../i18n'

interface SlideOverDrawerProps {
  open: boolean
  widthClass?: string
  headerLeft: ReactNode
  headerRight?: ReactNode
  headerAlign?: 'center' | 'start'
  bodyClassName?: string
  onClose: () => void
  children: ReactNode
}

/**
 * Shared animated slide-over drawer shell used by Context, Trace, and Issue Summary drawers.
 */
export function SlideOverDrawer({
  open,
  widthClass = 'w-[760px] max-w-[90vw]',
  headerLeft,
  headerRight,
  headerAlign = 'center',
  bodyClassName = '@container flex-1 overflow-y-auto bg-[var(--vl-bg)]',
  onClose,
  children
}: SlideOverDrawerProps): React.JSX.Element | null {
  const { mounted, visible } = useAnimatedPresence(open, 240)

  if (!mounted) return null

  return (
    <div className="app-no-drag fixed inset-0 z-40">
      <div
        onClick={onClose}
        className={`app-no-drag absolute inset-0 bg-black/35 backdrop-blur-[1px] transition-opacity duration-200 ${
          visible ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      />

      <div
        className={`app-no-drag vl-ease-spring absolute inset-y-0 right-0 flex ${widthClass} flex-col border-l border-[var(--vl-border)] bg-[var(--vl-surface)] shadow-2xl transition-transform duration-240 ${
          visible ? 'translate-x-0' : 'translate-x-full'
        }`}
      >
        <div
          className={`flex ${headerAlign === 'start' ? 'items-start gap-3' : 'items-center'} justify-between border-b border-[var(--vl-border)] px-4 py-3`}
        >
          <div className="min-w-0 flex-1">{headerLeft}</div>

          <div className="flex shrink-0 items-center gap-1.5">
            {headerRight}
            <button
              type="button"
              onClick={onClose}
              className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--vl-text-muted)] hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div data-quick-decode-scope="true" className={bodyClassName}>
          {children}
        </div>
      </div>
    </div>
  )
}

export function SwitchToggle({
  checked,
  disabled,
  activeColor = 'var(--vl-accent)',
  ariaLabel,
  testId,
  onChange
}: {
  checked: boolean
  disabled?: boolean
  activeColor?: string
  ariaLabel?: string
  testId?: string
  onChange: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      data-testid={testId}
      disabled={disabled}
      onClick={onChange}
      className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50"
      style={{ backgroundColor: checked ? activeColor : 'var(--vl-border)' }}
    >
      <span
        className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
          checked ? 'translate-x-[18px]' : 'translate-x-[3px]'
        }`}
      />
    </button>
  )
}

export function SegmentedPicker<T extends string | number>({
  colsClass,
  value,
  accentActive = false,
  elevatedActive = false,
  className = '',
  buttonClassName = 'px-3 py-1 text-xs',
  options,
  onSelect
}: {
  colsClass?: string
  value: T
  accentActive?: boolean
  elevatedActive?: boolean
  className?: string
  buttonClassName?: string
  options: Array<{ id: T; label: ReactNode; testId?: string; title?: string; disabled?: boolean }>
  onSelect: (id: T) => void
}): React.JSX.Element {
  const activeClass = accentActive
    ? 'bg-[var(--vl-accent)] font-medium text-[var(--vl-accent-fg)] shadow-2xs'
    : elevatedActive
      ? 'bg-[var(--vl-elevated)] font-medium text-[var(--vl-text)] shadow-[var(--vl-elevated-shadow)]'
      : 'bg-[var(--vl-bg)] font-medium text-[var(--vl-text)] shadow-2xs'

  return (
    <div
      className={`${colsClass ? `inline-grid ${colsClass} gap-0.5` : 'inline-flex'} rounded-lg border border-[var(--vl-border)] bg-[var(--vl-surface)] p-0.5 ${className}`}
    >
      {options.map((opt) => {
        const active = opt.id === value
        return (
          <button
            key={String(opt.id)}
            type="button"
            data-testid={opt.testId}
            title={opt.title}
            disabled={opt.disabled}
            onClick={() => onSelect(opt.id)}
            className={`rounded-md transition disabled:opacity-50 ${buttonClassName} ${
              active ? activeClass : 'text-[var(--vl-text-muted)] hover:text-[var(--vl-text)]'
            }`}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}

export function useConfirmDelete(timeoutMs = 3500): {
  confirmDeleteId: string | null
  setConfirmDeleteId: (id: string | null) => void
} {
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  useEffect(() => {
    if (!confirmDeleteId) return
    const timer = window.setTimeout(() => setConfirmDeleteId(null), timeoutMs)
    return () => window.clearTimeout(timer)
  }, [confirmDeleteId, timeoutMs])
  return { confirmDeleteId, setConfirmDeleteId }
}

export function ConfirmDeleteButtons({
  disabled,
  compact = false,
  confirmTestId,
  onConfirm,
  onCancel
}: {
  disabled?: boolean
  compact?: boolean
  confirmTestId?: string
  onConfirm: () => void
  onCancel: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const padClass = compact ? 'px-1.5 py-0.5 text-[10px]' : 'px-2 py-1 text-[11px]'
  return (
    <div className="flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        disabled={disabled}
        onClick={onConfirm}
        data-testid={confirmTestId}
        className={`rounded-md font-medium text-white transition hover:opacity-90 disabled:opacity-50 ${padClass}`}
        style={{ backgroundColor: 'var(--vl-erro)' }}
      >
        {t('welcome.confirmDelete')}
      </button>
      <button
        type="button"
        disabled={disabled}
        onClick={onCancel}
        className={`rounded-md border border-[var(--vl-border)] text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] ${padClass}`}
      >
        {t('welcome.cancelDelete')}
      </button>
    </div>
  )
}

export interface LevelBadgeItem {
  lvl: 'ERRO' | 'WARN'
  other: 'ERRO' | 'WARN'
  count: number
  label?: string
  canToggle: boolean
  title?: string
  testId?: string
}

export function LevelCountBadges({
  items,
  activeFilter,
  onToggle
}: {
  items: readonly LevelBadgeItem[]
  activeFilter: 'ALL' | 'ERRO' | 'WARN'
  onToggle: (lvl: 'ERRO' | 'WARN') => void
}): React.JSX.Element {
  return (
    <>
      {items.map((b) => {
        const isErr = b.lvl === 'ERRO'
        const style = {
          backgroundColor: isErr ? 'var(--vl-erro-bg)' : 'var(--vl-warn-bg)',
          color: isErr ? 'var(--vl-erro)' : 'var(--vl-warn)'
        }
        const ring = isErr ? 'ring-[var(--vl-erro)]' : 'ring-[var(--vl-warn)]'
        const text = b.label ?? `${b.lvl} ${b.count}`
        return b.canToggle ? (
          <button
            key={b.lvl}
            type="button"
            data-testid={b.testId}
            onClick={() => onToggle(b.lvl)}
            title={b.title}
            className={`rounded px-1.5 py-0.5 font-mono font-semibold transition ${
              activeFilter === b.other ? 'opacity-45 hover:opacity-80' : ''
            } ${activeFilter === b.lvl ? `ring-1 ${ring}` : ''}`}
            style={style}
          >
            {text}
          </button>
        ) : (
          <span
            key={b.lvl}
            data-testid={b.testId}
            title={b.title}
            className="rounded px-1.5 py-0.5 font-mono font-semibold"
            style={style}
          >
            {text}
          </span>
        )
      })}
    </>
  )
}

export function CopyFeedbackButton({
  copied,
  icon,
  label,
  copiedLabel,
  checkSize = 13,
  checkColor,
  disabled,
  title,
  testId,
  className,
  style,
  onClick
}: {
  copied: boolean
  icon: ReactNode
  label: string
  copiedLabel: string
  checkSize?: number
  checkColor?: string
  disabled?: boolean
  title?: string
  testId?: string
  className: string
  style?: CSSProperties
  onClick: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      data-testid={testId}
      disabled={disabled}
      onClick={onClick}
      title={title}
      className={className}
      style={style}
    >
      {copied ? (
        <>
          <Check size={checkSize} weight="bold" style={checkColor ? { color: checkColor } : undefined} />
          <span>{copiedLabel}</span>
        </>
      ) : (
        <>
          {icon}
          <span>{label}</span>
        </>
      )}
    </button>
  )
}

export function AnchoredPopoverPanel({
  visible,
  widthClass,
  testId,
  className = '',
  children
}: {
  visible: boolean
  widthClass: string
  testId?: string
  className?: string
  children: ReactNode
}): React.JSX.Element {
  return (
    <div
      data-testid={testId}
      className={`vl-ease-spring absolute top-full right-0 z-50 mt-1.5 max-w-[calc(100vw-2rem)] origin-top-right rounded-xl border border-[var(--vl-border)] bg-[var(--vl-surface)] font-sans shadow-2xl transition-all duration-160 ${widthClass} ${className} ${
        visible ? 'translate-y-0 scale-100 opacity-100' : '-translate-y-1 scale-95 opacity-0'
      }`}
    >
      {children}
    </div>
  )
}

export function SettingSwitchRow({
  title,
  description,
  checked,
  disabled,
  testId,
  onChange
}: {
  title: string
  description?: string
  checked: boolean
  disabled?: boolean
  testId?: string
  onChange: () => void
}): React.JSX.Element {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0">
        <div className="text-xs font-medium text-[var(--vl-text)]">{title}</div>
        {description && (
          <p className="mt-0.5 text-[11.5px] text-[var(--vl-text-muted)]">{description}</p>
        )}
      </div>
      <SwitchToggle checked={checked} disabled={disabled} testId={testId} onChange={onChange} />
    </div>
  )
}

const IS_TEST_BUILD = typeof __VIEWLOG_TEST_BUILD__ !== 'undefined' && __VIEWLOG_TEST_BUILD__

export function TestBuildBadge({
  testId,
  compact = false
}: {
  testId: string
  compact?: boolean
}): React.JSX.Element | null {
  const { t } = useI18n()
  if (!IS_TEST_BUILD) return null
  return (
    <span
      data-testid={testId}
      className={
        compact
          ? 'rounded border px-1 py-0.5 font-sans text-[9.5px] leading-none font-medium select-none'
          : 'inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[10px] leading-none font-medium select-none'
      }
      style={{
        borderColor: 'color-mix(in srgb, var(--vl-warn) 38%, transparent)',
        backgroundColor: 'var(--vl-warn-bg)',
        color: 'var(--vl-warn)'
      }}
    >
      {t('titlebar.testBuildBadge')}
    </span>
  )
}
