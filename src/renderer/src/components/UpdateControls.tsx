import { ArrowsClockwise, ArrowSquareOut, DownloadSimple } from '@phosphor-icons/react'
import type { AppUpdateState, UpdateCheckStatus, UpdateInstallMode } from '../../../shared/types'
import { useI18n } from '../i18n'
import { cleanIpcError, formatBytes } from '../utils/format'

export interface DerivedUpdateView {
  currentVersion: string
  latestVersion: string | undefined
  status: UpdateCheckStatus
  mode: UpdateInstallMode
  checking: boolean
  downloading: boolean
  downloaded: boolean
  available: boolean
  downloadPercent: number
  transferText: string | null
  showBadge: boolean
}

export function deriveUpdateView(updateState?: AppUpdateState | null): DerivedUpdateView {
  const currentVersion = updateState?.currentVersion ?? ''
  const latestVersion = updateState?.latestVersion
  const status: UpdateCheckStatus = updateState?.status ?? 'idle'
  const mode: UpdateInstallMode = updateState?.installMode ?? 'manual'
  const checking = status === 'checking'
  const downloading = status === 'downloading'
  const downloaded = status === 'downloaded' && Boolean(latestVersion)
  const available = Boolean(latestVersion && (status === 'available' || downloading || downloaded))
  const downloadPercent = updateState?.downloadProgress ?? 0
  const transferText =
    downloading &&
    typeof updateState?.downloadedBytes === 'number' &&
    typeof updateState?.totalBytes === 'number' &&
    updateState.totalBytes > 0
      ? `${formatBytes(updateState.downloadedBytes)} / ${formatBytes(updateState.totalBytes)}`
      : null
  const showBadge = Boolean(
    latestVersion &&
      (downloading ||
        downloaded ||
        (status === 'available' && updateState?.dismissedVersion !== latestVersion))
  )
  return {
    currentVersion,
    latestVersion,
    status,
    mode,
    checking,
    downloading,
    downloaded,
    available,
    downloadPercent,
    transferText,
    showBadge
  }
}

export function runUpdateIpc(
  fn: () => Promise<unknown>,
  showToast: (kind: 'info' | 'error', text: string) => void
): void {
  void fn().catch((err) => showToast('error', cleanIpcError(err)))
}

export function triggerUpdatePrimaryAction(
  view: Pick<DerivedUpdateView, 'downloaded' | 'mode'>,
  showToast: (kind: 'info' | 'error', text: string) => void,
  opts?: { onClosePopover?: () => void; toastDownloadError?: boolean }
): void {
  if (view.downloaded) {
    runUpdateIpc(() => window.viewLog.installUpdate(), showToast)
    opts?.onClosePopover?.()
    return
  }
  if (view.mode === 'manual') {
    runUpdateIpc(() => window.viewLog.openUpdateDownload(), showToast)
    opts?.onClosePopover?.()
    return
  }
  runUpdateIpc(async () => {
    const next = await window.viewLog.downloadUpdate()
    if (opts?.toastDownloadError && next.status === 'error' && next.error) {
      showToast('error', next.error)
    }
  }, showToast)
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
