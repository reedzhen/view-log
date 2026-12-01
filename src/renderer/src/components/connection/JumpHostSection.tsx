import { useState } from 'react'
import { CaretDown, CaretRight, Eye, EyeSlash } from '@phosphor-icons/react'
import type { AuthType } from '../../../../shared/types'
import { useI18n } from '../../i18n'
import { SegmentedPicker, SwitchToggle } from '../SlideOverDrawer'
import { COMPACT_MONO_INPUT_CLASS } from './formHelpers'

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
  onToggleOpen: () => void
  onChange: (patch: Partial<JumpHostFields>) => void
  onBrowseKeyFile: () => void
}

export function JumpHostSection({
  fields,
  open,
  onToggleOpen,
  onChange,
  onBrowseKeyFile
}: JumpHostSectionProps): React.JSX.Element {
  const { t } = useI18n()
  const [showPassword, setShowPassword] = useState(false)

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
              className={`col-span-6 ${COMPACT_MONO_INPUT_CLASS}`}
            />
            <input
              type="number"
              value={fields.jumpPort}
              onChange={(e) => onChange({ jumpPort: e.target.value })}
              placeholder="22"
              className={`col-span-2 ${COMPACT_MONO_INPUT_CLASS} px-2`}
            />
            <input
              type="text"
              value={fields.jumpUsername}
              onChange={(e) => onChange({ jumpUsername: e.target.value })}
              placeholder={t('conn.jumpUsernamePlaceholder')}
              className={`col-span-4 ${COMPACT_MONO_INPUT_CLASS}`}
            />
          </div>

          <div className="flex items-center gap-2">
            <SegmentedPicker
              value={fields.jumpAuthType}
              elevatedActive
              className="shrink-0 gap-0.5 text-[11px]"
              buttonClassName="px-2.5 py-0.5"
              options={[
                { id: 'privateKey', label: t('conn.jumpAuthKey') },
                { id: 'password', label: t('conn.jumpAuthPassword') }
              ]}
              onSelect={(jumpAuthType) => onChange({ jumpAuthType })}
            />

            {fields.jumpAuthType === 'privateKey' ? (
              <div className="flex min-w-0 flex-1 gap-1.5">
                <input
                  type="text"
                  value={fields.jumpPrivateKeyPath}
                  onChange={(e) => onChange({ jumpPrivateKeyPath: e.target.value })}
                  placeholder="~/.ssh/id_ed25519"
                  className={`min-w-0 flex-1 ${COMPACT_MONO_INPUT_CLASS}`}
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
                  className={`w-full pr-8 ${COMPACT_MONO_INPUT_CLASS}`}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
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
