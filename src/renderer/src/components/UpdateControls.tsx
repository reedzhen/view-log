import { ArrowsClockwise, ArrowSquareOut, DownloadSimple } from '@phosphor-icons/react'
import type { UpdateInstallMode } from '../../../shared/types'
import { useI18n } from '../i18n'
import { formatBytes } from '../utils/format'

export function formatUpdateTransfer(
  downloadedBytes?: number,
  totalBytes?: number
): string | null {
  if (typeof downloadedBytes !== 'number' || typeof totalBytes !== 'number' || totalBytes <= 0) {
    return null
  }
  return `${formatBytes(downloadedBytes)} / ${formatBytes(totalBytes)}`
}

export function UpdateProgressBar({
  percent,
  testId
}: {
  percent: number
  testId?: string
}): React.JSX.Element {
  return (
    <div
      data-testid={testId}
      className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--vl-surface-2)]"
    >
      <div
        className="h-full rounded-full bg-[var(--vl-accent)] transition-[width] duration-150"
        style={{ width: `${percent}%` }}
      />
    </div>
  )
}

export function UpdatePrimaryButton({
  downloaded,
  installMode,
  testId,
  className,
  onClick
}: {
  downloaded: boolean
  installMode: UpdateInstallMode
  testId: string
  className: string
  onClick: () => void
}): React.JSX.Element {
  const { t } = useI18n()

  const label = downloaded
    ? installMode === 'auto'
      ? t('settings.update.restartAndInstall')
      : t('settings.update.openInstaller')
    : installMode === 'manual'
      ? t('settings.update.download')
      : installMode === 'auto'
        ? t('settings.update.downloadAndUpdate')
        : t('settings.update.downloadInstaller')

  const isExternalManual = !downloaded && installMode === 'manual'

  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className={`inline-flex items-center rounded-md bg-[var(--vl-accent)] font-medium text-[var(--vl-accent-fg)] transition hover:opacity-90 ${className}`}
    >
      {!isExternalManual &&
        (downloaded ? (
          installMode === 'auto' ? (
            <ArrowsClockwise size={13} />
          ) : (
            <ArrowSquareOut size={13} />
          )
        ) : (
          <DownloadSimple size={13} />
        ))}
      <span>{label}</span>
      {isExternalManual && <ArrowSquareOut size={13} />}
    </button>
  )
}
