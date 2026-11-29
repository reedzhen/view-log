import { CaretDown, CaretRight, Eye, EyeSlash } from '@phosphor-icons/react'
import type { AuthType } from '../../../../shared/types'
import { useI18n } from '../../i18n'
import { SwitchToggle } from '../SlideOverDrawer'

export interface JumpHostFields {
  jumpEnabled: boolean
  jumpHost: string
  jumpPort: string
  jumpUsername: string
  jumpAuthType: AuthType
  jumpPrivateKeyPath: string
  jumpPassword: string
  jumpHasSavedPassword: boolean
}

interface JumpHostSectionProps {
  fields: JumpHostFields
  open: boolean
  showPassword: boolean
  onToggleOpen: () => void
  onToggleShowPassword: () => void
  onChange: (patch: Partial<JumpHostFields>) => void
  onBrowseKeyFile: () => void
}

export function JumpHostSection({
  fields,
  open,
  showPassword,
  onToggleOpen,
  onToggleShowPassword,
  onChange,
  onBrowseKeyFile
}: JumpHostSectionProps): React.JSX.Element {
  const { t } = useI18n()

  return (
    <div className="rounded-xl border border-[var(--vl-border)] bg-[var(--vl-elevated)] shadow-[var(--vl-elevated-shadow)]">
      <div className="flex items-center justify-between px-3.5 py-2.5">
        <button
          type="button"
          onClick={onToggleOpen}
          className="flex items-center gap-1.5 text-xs font-medium text-[var(--vl-text-secondary)] transition hover:text-[var(--vl-text)]"
        >
          {open ? <CaretDown size={12} /> : <CaretRight size={12} />}
          <span>{t('conn.jumpHostTitle')}</span>
          {fields.jumpEnabled && fields.jumpHost && (
            <span className="font-mono text-[10.5px] text-[var(--vl-accent-text)]">
              {fields.jumpHost}
            </span>
          )}
        </button>
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-[var(--vl-text-muted)]">{t('conn.enable')}</span>
          <SwitchToggle
            checked={fields.jumpEnabled}
            ariaLabel={t('conn.jumpHostTitle')}
            onChange={() => {
              const checked = !fields.jumpEnabled
              onChange({ jumpEnabled: checked })
              if (checked && !open) onToggleOpen()
            }}
          />
        </div>
      </div>

      {open && (
        <div className="space-y-2.5 border-t border-[var(--vl-border-subtle)] px-3.5 py-3">
          <div className="grid grid-cols-12 gap-2">
            <input
              type="text"
              value={fields.jumpHost}
              onChange={(e) => onChange({ jumpEnabled: true, jumpHost: e.target.value })}
              placeholder={t('conn.jumpHostPlaceholder')}
              className="col-span-6 h-8 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2.5 font-mono text-xs text-[var(--vl-text)] placeholder:font-sans placeholder:text-[var(--vl-text-dim)] transition focus:border-[var(--vl-accent)] focus:shadow-[0_0_0_3px_var(--vl-focus-ring)] focus:outline-none"
            />
            <input
              type="number"
              value={fields.jumpPort}
              onChange={(e) => onChange({ jumpPort: e.target.value })}
              placeholder="22"
              className="col-span-2 h-8 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2 font-mono text-xs text-[var(--vl-text)] transition focus:border-[var(--vl-accent)] focus:shadow-[0_0_0_3px_var(--vl-focus-ring)] focus:outline-none"
            />
            <input
              type="text"
              value={fields.jumpUsername}
              onChange={(e) => onChange({ jumpUsername: e.target.value })}
              placeholder={t('conn.jumpUsernamePlaceholder')}
              className="col-span-4 h-8 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2.5 font-mono text-xs text-[var(--vl-text)] placeholder:font-sans placeholder:text-[var(--vl-text-dim)] transition focus:border-[var(--vl-accent)] focus:shadow-[0_0_0_3px_var(--vl-focus-ring)] focus:outline-none"
            />
          </div>

          <div className="flex items-center gap-2">
            <div className="flex shrink-0 gap-0.5 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-surface)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => onChange({ jumpAuthType: 'privateKey' })}
                className={`rounded-md px-2.5 py-0.5 transition ${
                  fields.jumpAuthType === 'privateKey'
                    ? 'bg-[var(--vl-elevated)] font-medium text-[var(--vl-text)] shadow-[var(--vl-elevated-shadow)]'
                    : 'text-[var(--vl-text-muted)] hover:text-[var(--vl-text)]'
                }`}
              >
                {t('conn.jumpAuthKey')}
              </button>
              <button
                type="button"
                onClick={() => onChange({ jumpAuthType: 'password' })}
                className={`rounded-md px-2.5 py-0.5 transition ${
                  fields.jumpAuthType === 'password'
                    ? 'bg-[var(--vl-elevated)] font-medium text-[var(--vl-text)] shadow-[var(--vl-elevated-shadow)]'
                    : 'text-[var(--vl-text-muted)] hover:text-[var(--vl-text)]'
                }`}
              >
                {t('conn.jumpAuthPassword')}
              </button>
            </div>

            {fields.jumpAuthType === 'privateKey' ? (
              <div className="flex min-w-0 flex-1 gap-1.5">
                <input
                  type="text"
                  value={fields.jumpPrivateKeyPath}
                  onChange={(e) => onChange({ jumpPrivateKeyPath: e.target.value })}
                  placeholder="~/.ssh/id_ed25519"
                  className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2.5 font-mono text-xs text-[var(--vl-text)] transition focus:border-[var(--vl-accent)] focus:shadow-[0_0_0_3px_var(--vl-focus-ring)] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={onBrowseKeyFile}
                  className="h-8 shrink-0 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2.5 text-[11px] text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
                >
                  {t('conn.browse')}
                </button>
              </div>
            ) : (
              <div className="relative flex-1">
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={fields.jumpPassword}
                  onChange={(e) => onChange({ jumpPassword: e.target.value })}
                  placeholder={
                    fields.jumpHasSavedPassword
                      ? t('conn.passwordSavedPlaceholder')
                      : t('conn.jumpPasswordPlaceholder')
                  }
                  className="h-8 w-full rounded-lg border border-[var(--vl-border)] bg-[var(--vl-bg)] pr-8 pl-2.5 font-mono text-xs text-[var(--vl-text)] placeholder:font-sans placeholder:text-[var(--vl-text-dim)] transition focus:border-[var(--vl-accent)] focus:shadow-[0_0_0_3px_var(--vl-focus-ring)] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={onToggleShowPassword}
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 text-[var(--vl-text-muted)] transition hover:text-[var(--vl-text)]"
                >
                  {showPassword ? <EyeSlash size={13} /> : <Eye size={13} />}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
