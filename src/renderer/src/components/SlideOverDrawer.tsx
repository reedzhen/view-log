import { useEffect, useRef, type ReactNode } from 'react'
import { X } from '@phosphor-icons/react'
import { useAnimatedPresence } from '../hooks/useAnimatedPresence'

interface SlideOverDrawerProps {
  open: boolean
  widthClass?: string
  headerLeft: ReactNode
  headerRight?: ReactNode
  headerAlign?: 'center' | 'start'
  bodyClassName?: string
  onClose: () => void
  onAfterClose?: () => void
  children: ReactNode
}

/**
 * Shared animated slide-over drawer shell used by Context, Trace, and Issue Summary drawers.
 * Invokes `onAfterClose` once the exit animation finishes so callers can release cached payload data.
 */
export function SlideOverDrawer({
  open,
  widthClass = 'w-[760px] max-w-[90vw]',
  headerLeft,
  headerRight,
  headerAlign = 'center',
  bodyClassName = '@container flex-1 overflow-y-auto bg-[var(--vl-bg)]',
  onClose,
  onAfterClose,
  children
}: SlideOverDrawerProps): React.JSX.Element | null {
  const { mounted, visible } = useAnimatedPresence(open, 240)
  const wasMountedRef = useRef(false)
  const onAfterCloseRef = useRef(onAfterClose)

  useEffect(() => {
    onAfterCloseRef.current = onAfterClose
  }, [onAfterClose])

  useEffect(() => {
    if (mounted) {
      wasMountedRef.current = true
    } else if (wasMountedRef.current) {
      wasMountedRef.current = false
      onAfterCloseRef.current?.()
    }
  }, [mounted])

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
      style={{ backgroundColor: checked ? activeColor : 'var(--vl-surface-3)' }}
    >
      <span
        className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
          checked ? 'translate-x-[18px]' : 'translate-x-[3px]'
        }`}
      />
    </button>
  )
}
