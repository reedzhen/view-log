import type { RefObject } from 'react'
import { CaretDown, CaretRight } from '@phosphor-icons/react'
import type { IdeType } from '../../../../shared/types'
import { useI18n } from '../../i18n'
import { IDE_DESCRIPTORS } from '../../utils/constants'
import { IdeIcon } from '../IdeIcon'

interface IdeMappingSectionProps {
  sectionRef: RefObject<HTMLDivElement | null>
  highlighted: boolean
  open: boolean
  localProjectDir: string
  preferredIde: IdeType
  customIdeUrl: string
  onToggleOpen: () => void
  onChangeProjectDir: (dir: string) => void
  onChangePreferredIde: (ide: IdeType) => void
  onChangeCustomIdeUrl: (url: string) => void
  onBrowseProjectDir: () => void
}

export function IdeMappingSection({
  sectionRef,
  highlighted,
  open,
  localProjectDir,
  preferredIde,
  customIdeUrl,
  onToggleOpen,
  onChangeProjectDir,
  onChangePreferredIde,
  onChangeCustomIdeUrl,
  onBrowseProjectDir
}: IdeMappingSectionProps): React.JSX.Element {
  const { t } = useI18n()
  const ideOptions = IDE_DESCRIPTORS.map((opt) => ({
    value: opt.value,
    label:
      opt.shortLabel ??
      (opt.value === 'system' ? t('conn.ideOptionSystem') : t('conn.ideOptionCustom'))
  }))

  return (
    <div
      ref={sectionRef}
      className="rounded-xl border bg-[var(--vl-elevated)] shadow-[var(--vl-elevated-shadow)] transition-colors"
      style={{
        borderColor: highlighted ? 'var(--vl-accent)' : 'var(--vl-border)'
      }}
    >
      <button
        type="button"
        onClick={onToggleOpen}
        className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-medium text-[var(--vl-text-secondary)] transition hover:text-[var(--vl-text)]"
      >
        <div className="flex items-center gap-1.5">
          {open ? <CaretDown size={12} /> : <CaretRight size={12} />}
          <span>{t('conn.ideSectionTitle')}</span>
        </div>
        {localProjectDir && (
          <span className="inline-flex max-w-[230px] items-center gap-1.5 truncate font-mono text-[10.5px] text-[var(--vl-accent-text)]">
            <IdeIcon ide={preferredIde} size={13} />
            <span className="truncate">
              {ideOptions.find((i) => i.value === preferredIde)?.label} ·{' '}
              {localProjectDir.split(/[/\\]/).filter(Boolean).pop()}
            </span>
          </span>
        )}
      </button>

      {open && (
        <div className="space-y-2.5 border-t border-[var(--vl-border-subtle)] px-3.5 py-3">
          <div className="flex gap-2">
            <input
              type="text"
              value={localProjectDir}
              onChange={(e) => onChangeProjectDir(e.target.value)}
              placeholder={t('conn.localProjectPlaceholder')}
              className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2.5 font-mono text-xs text-[var(--vl-text)] placeholder:font-sans placeholder:text-[var(--vl-text-dim)] transition focus:border-[var(--vl-accent)] focus:shadow-[0_0_0_3px_var(--vl-focus-ring)] focus:outline-none"
            />
            <button
              type="button"
              onClick={onBrowseProjectDir}
              className="h-8 shrink-0 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2.5 text-xs text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
            >
              {t('conn.browse')}
            </button>
          </div>
          <div className="space-y-1.5">
            <span className="block text-[11px] text-[var(--vl-text-muted)]">
              {t('conn.targetIdeHint')}
            </span>
            <div className="flex flex-wrap gap-1.5">
              {ideOptions.map((opt) => {
                const active = preferredIde === opt.value
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => onChangePreferredIde(opt.value)}
                    className={`inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-[11.5px] transition ${
                      active
                        ? 'border-[var(--vl-accent)] bg-[var(--vl-elevated)] font-medium text-[var(--vl-text)] shadow-[var(--vl-elevated-shadow)]'
                        : 'border-[var(--vl-border)] bg-[var(--vl-bg)] text-[var(--vl-text-muted)] hover:border-[var(--vl-text-dim)] hover:text-[var(--vl-text)]'
                    }`}
                  >
                    <IdeIcon ide={opt.value} size={14} />
                    <span>{opt.label}</span>
                  </button>
                )
              })}
            </div>
          </div>

          {preferredIde === 'custom' && (
            <div className="space-y-1">
              <input
                type="text"
                value={customIdeUrl}
                onChange={(e) => onChangeCustomIdeUrl(e.target.value)}
                placeholder={t('conn.customIdePlaceholder')}
                className="h-8 w-full rounded-lg border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2.5 font-mono text-[11px] text-[var(--vl-text)] placeholder:font-sans placeholder:text-[var(--vl-text-dim)] transition focus:border-[var(--vl-accent)] focus:shadow-[0_0_0_3px_var(--vl-focus-ring)] focus:outline-none"
              />
              <p className="text-[10px] text-[var(--vl-text-dim)]">
                {t('conn.customIdeVarsPrefix')}
                <code>{'{file}'}</code>
                {t('conn.customIdeVarsFile')}
                <code>{'{rawFile}'}</code>
                {t('conn.customIdeVarsRawFile')}
                <code>{'{line}'}</code>
                {t('conn.customIdeVarsLine')}
                <code>{'{col}'}</code>
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
