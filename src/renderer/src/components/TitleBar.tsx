import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowCircleUp,
  ArrowsClockwise,
  GearSix,
  MagnifyingGlass,
  SidebarSimple,
  X
} from './icons'
import type {
  AppUpdateState,
  ConnectionStatus,
  LogFileItem,
  McpRuntimeState
} from '../../../shared/types'
import { useAnimatedPresence, usePopoverDismiss } from '../hooks/useAnimatedPresence'
import { useI18n } from '../i18n'
import { formatBytes } from '../utils/format'
import { AppLogo } from './AppLogo'
import { AnchoredPopoverPanel } from './SlideOverDrawer'
import {
  deriveUpdateView,
  runUpdateIpc,
  triggerUpdatePrimaryAction,
  UpdatePrimaryButton,
  UpdateProgressBar
} from './UpdateControls'

interface TitleBarProps {
  status: ConnectionStatus
  showingHome: boolean
  sidebarOpen: boolean
  isFullScreen: boolean
  refreshing: boolean
  selectedFile?: LogFileItem | null
  mcpState?: McpRuntimeState | null
  updateState?: AppUpdateState | null
  connectionSlot: ReactNode
  onGoHome: () => void
  onResumeSession?: () => void
  onDisconnectSession?: () => void
  onToggleSidebar: () => void
  onOpenGlobalSearch: () => void
  onRefresh: () => void
  onOpenSettings: () => void
  onOpenMcpSettings?: () => void
  showToast: (kind: 'info' | 'error', text: string) => void
}

const IS_TEST_BUILD = typeof __VIEWLOG_TEST_BUILD__ !== 'undefined' && __VIEWLOG_TEST_BUILD__

function TestBuildBadge({ testId }: { testId: string }): React.JSX.Element | null {
  const { t } = useI18n()
  if (!IS_TEST_BUILD) return null
  return (
    <span
      data-testid={testId}
      className="inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[10px] leading-none font-medium select-none"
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

export function TitleBar({
  status,
  showingHome,
  sidebarOpen,
  isFullScreen,
  refreshing,
  selectedFile,
  mcpState,
  updateState,
  connectionSlot,
  onGoHome,
  onResumeSession,
  onDisconnectSession,
  onToggleSidebar,
  onOpenGlobalSearch,
  onRefresh,
  onOpenSettings,
  onOpenMcpSettings,
  showToast
}: TitleBarProps): React.JSX.Element {
  const { t } = useI18n()
  const platform = window.viewLog?.platform
  const isMac = platform === 'darwin'
  const isWin = platform === 'win32'
  const refreshShortcut = isMac ? 'Cmd+R' : 'Ctrl+R'
  const globalSearchShortcut = isMac ? 'Cmd+Shift+F' : 'Ctrl+Shift+F'

  const [updatePopoverOpen, setUpdatePopoverOpen] = useState(false)
  const { mounted: updatePopoverMounted, visible: updatePopoverVisible } = useAnimatedPresence(
    updatePopoverOpen,
    160
  )
  const updateMenuRef = useRef<HTMLDivElement | null>(null)

  const upd = deriveUpdateView(updateState)
  const { latestVersion, mode: updateMode, downloading: updateDownloading, downloaded: updateDownloaded, downloadPercent, transferText, showBadge: showUpdateBadge } = upd
  const updatePillLabel =
    updateDownloading
      ? t('titlebar.updateDownloadingPill', { progress: downloadPercent })
      : updateDownloaded
        ? updateMode === 'auto'
          ? t('titlebar.updateReadyPill')
          : t('titlebar.updateInstallerReadyPill')
        : latestVersion
          ? t('titlebar.updatePill', { version: latestVersion })
          : ''

  useEffect(() => {
    if (!showUpdateBadge && updatePopoverOpen) {
      setUpdatePopoverOpen(false)
    }
  }, [showUpdateBadge, updatePopoverOpen])

  usePopoverDismiss(updatePopoverOpen, [updateMenuRef], () => setUpdatePopoverOpen(false))

  const homeSessionTooltip = status.connected
    ? [
        t(status.idleDisconnected ? 'welcome.idleSession' : 'welcome.activeSession', {
          label: status.label ?? ''
        }),
        ...(status.logDirs ?? [])
      ].join('\n')
    : undefined

  return (
    <header
      className={`app-drag relative z-30 flex h-10 shrink-0 items-center justify-between px-3 transition-[padding,background-color,border-color] duration-200 vl-ease-spring ${
        showingHome
          ? 'border-b border-transparent bg-transparent'
          : 'border-b border-[var(--vl-border-subtle)] bg-[var(--vl-surface)]'
      } ${isMac && !isFullScreen ? 'pl-[78px]' : 'pl-3'} ${isWin ? 'pr-[142px]' : 'pr-3'}`}
    >
      <div className="mr-2 flex min-w-0 flex-1 items-center gap-1.5">
        {showingHome ? (
          <div className="flex select-none items-center gap-2">
            {(isFullScreen || !isMac) && <AppLogo size={18} />}
            <span className="text-vl-body font-medium tracking-tight text-[var(--vl-text-muted)]">
              ViewLog
            </span>
            <TestBuildBadge testId="titlebar-test-badge" />
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={onGoHome}
              title={t('titlebar.goHome')}
              aria-label={t('titlebar.goHome')}
              data-testid="go-home-btn"
              className="app-no-drag group flex h-7 shrink-0 items-center gap-1.5 rounded-md px-1 text-[var(--vl-text)] transition hover:bg-[var(--vl-hover)]"
            >
              <AppLogo size={18} />
              <TestBuildBadge testId="titlebar-test-badge" />
            </button>

            <button
              type="button"
              onClick={onToggleSidebar}
              title={sidebarOpen ? t('titlebar.collapseSidebar') : t('titlebar.expandSidebar')}
              className="app-no-drag flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
            >
              <SidebarSimple size={16} weight={sidebarOpen ? 'fill' : 'regular'} />
            </button>

            {connectionSlot}

            {!sidebarOpen && selectedFile && (
              <div
                className="ml-0.5 flex min-w-0 items-center gap-1.5 border-l border-[var(--vl-border-subtle)] pl-2.5 select-none"
                title={`${selectedFile.relativePath} · ${formatBytes(selectedFile.size)}`}
              >
                {selectedFile.directory && (
                  <>
                    <span className="hidden shrink-0 text-vl-meta text-[var(--vl-text-muted)] md:inline">
                      {selectedFile.directory}
                    </span>
                    <span className="hidden shrink-0 text-vl-meta text-[var(--vl-text-dim)] opacity-60 md:inline">
                      ·
                    </span>
                  </>
                )}
                <span className="truncate font-mono text-vl-body font-medium text-[var(--vl-text)]">
                  {selectedFile.name}
                </span>
              </div>
            )}
          </>
        )}
      </div>

      {showingHome && status.connected && onResumeSession && onDisconnectSession && (
        <div
          data-testid="active-session-banner"
          className="app-no-drag mx-2 flex min-w-0 max-w-[52%] shrink items-center rounded-full border backdrop-blur-md transition"
          style={{
            borderColor: 'color-mix(in srgb, var(--vl-border) 85%, transparent)',
            backgroundColor: 'color-mix(in srgb, var(--vl-surface-2) 72%, transparent)'
          }}
        >
          <button
            type="button"
            onClick={onResumeSession}
            title={homeSessionTooltip}
            data-testid="resume-session-btn"
            className="flex min-w-0 items-center gap-1.5 rounded-l-full py-1 pr-2 pl-2.5 text-vl-meta transition hover:bg-[var(--vl-hover)]"
          >
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{
                backgroundColor: status.idleDisconnected ? 'var(--vl-warn)' : 'var(--vl-ctx)'
              }}
            />
            <span className="truncate font-medium text-[var(--vl-text)]">
              {status.label || status.mode}
            </span>
            <span className="shrink-0 text-[var(--vl-text-dim)]">·</span>
            <span className="shrink-0 font-medium" style={{ color: 'var(--vl-accent-text)' }}>
              {t('welcome.returnSession')}
            </span>
          </button>
          <span className="h-3 w-px shrink-0 bg-[var(--vl-border)]" />
          <button
            type="button"
            onClick={onDisconnectSession}
            title={
              status.idleDisconnected
                ? t('switcher.closeSession')
                : t('welcome.disconnectSession')
            }
            aria-label={
              status.idleDisconnected
                ? t('switcher.closeSession')
                : t('welcome.disconnectSession')
            }
            data-testid="banner-disconnect-btn"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-r-full text-[var(--vl-text-muted)] transition hover:text-[var(--vl-erro)]"
          >
            <X size={11} weight="bold" />
          </button>
        </div>
      )}

      <div className={`flex items-center ${showingHome ? 'flex-1 justify-end' : 'shrink-0'}`}>
        <div className="app-no-drag flex shrink-0 items-center gap-1">
          {showUpdateBadge && latestVersion && (
          <div ref={updateMenuRef} className="relative mr-0.5">
            <button
              type="button"
              data-testid="titlebar-update-pill"
              onClick={() => setUpdatePopoverOpen((v) => !v)}
              title={t('titlebar.updateTitle', { version: latestVersion })}
              className="inline-flex h-6 items-center gap-1 rounded-full border px-2 font-mono text-vl-meta font-medium transition hover:opacity-90"
              style={{
                borderColor: 'color-mix(in srgb, var(--vl-accent) 38%, transparent)',
                backgroundColor: 'var(--vl-accent-soft)',
                color: 'var(--vl-accent-text)'
              }}
            >
              <ArrowCircleUp size={13} className="shrink-0" />
              <span>{updatePillLabel}</span>
            </button>

            {updatePopoverMounted && (
              <AnchoredPopoverPanel
                visible={updatePopoverVisible}
                widthClass="w-[260px]"
                testId="titlebar-update-popover"
                className="bg-[var(--vl-bg)] p-3"
              >
                <div
                  role="dialog"
                  aria-label={t('titlebar.updatePopoverTitle', { version: latestVersion })}
                >
                  {updateDownloading ? (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-vl-body font-medium text-[var(--vl-text)]">
                          {t('titlebar.updateDownloadingTitle', { version: latestVersion })}
                        </span>
                        <span
                          className="font-mono text-vl-meta tabular-nums"
                          style={{ color: 'var(--vl-accent-text)' }}
                        >
                          {downloadPercent}%
                        </span>
                      </div>

                      <UpdateProgressBar percent={downloadPercent} />

                      <div className="flex items-center justify-between gap-2 pt-0.5">
                        <span className="font-mono text-vl-meta tabular-nums text-[var(--vl-text-dim)]">
                          {transferText ?? ''}
                        </span>
                        <button
                          type="button"
                          data-testid="titlebar-update-cancel-btn"
                          onClick={() =>
                            runUpdateIpc(() => window.viewLog.cancelUpdateDownload(), showToast)
                          }
                          className="-mr-1.5 rounded-md px-1.5 py-0.5 text-vl-meta text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
                        >
                          {t('settings.update.cancelDownload')}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 text-vl-body font-semibold text-[var(--vl-text)]">
                          <ArrowCircleUp size={14} style={{ color: 'var(--vl-accent-text)' }} />
                          <span>
                            {t(
                              updateDownloaded
                                ? 'titlebar.updateReadyTitle'
                                : 'titlebar.updatePopoverTitle',
                              { version: latestVersion }
                            )}
                          </span>
                        </div>
                        {updateState?.currentVersion && (
                          <span className="font-mono text-vl-meta text-[var(--vl-text-dim)]">
                            {t('titlebar.updateCurrentVersion', {
                              version: updateState.currentVersion
                            })}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          data-testid={
                            updateDownloaded
                              ? 'titlebar-update-later-btn'
                              : 'titlebar-update-dismiss-btn'
                          }
                          onClick={() => {
                            if (!updateDownloaded) {
                              void window.viewLog.dismissUpdateVersion(latestVersion).catch(() => {})
                            }
                            setUpdatePopoverOpen(false)
                          }}
                          className="-ml-1.5 rounded-md px-1.5 py-1 text-vl-meta text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
                        >
                          {updateDownloaded
                            ? t('titlebar.updateLater')
                            : t('titlebar.updateDismiss')}
                        </button>
                        <UpdatePrimaryButton
                          downloaded={updateDownloaded}
                          installMode={updateMode}
                          testId={
                            updateDownloaded
                              ? 'titlebar-update-install-btn'
                              : 'titlebar-update-download-btn'
                          }
                          className="gap-1.5 px-2.5 py-1 text-vl-meta"
                          onClick={() =>
                            triggerUpdatePrimaryAction(upd, showToast, {
                              onClosePopover: () => setUpdatePopoverOpen(false),
                              toastDownloadError: true
                            })
                          }
                        />
                      </div>
                    </div>
                  )}
                </div>
              </AnchoredPopoverPanel>
            )}
          </div>
        )}

        {mcpState?.running && (
          <button
            type="button"
            data-testid="titlebar-mcp-pill"
            onClick={onOpenMcpSettings ?? onOpenSettings}
            title={t('titlebar.mcpActiveTitle', {
              endpoint: mcpState.endpoint.replace(/^http:\/\//, ''),
              count: mcpState.totalCalls
            })}
            className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 font-mono text-vl-meta font-medium text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
          >
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{ backgroundColor: 'var(--vl-ctx)' }}
            />
            <span>MCP</span>
          </button>
        )}

        {!showingHome && status.connected && !status.idleDisconnected && (
          <>
            <button
              type="button"
              data-testid="global-search-btn"
              onClick={onOpenGlobalSearch}
              title={t('titlebar.globalSearch', { shortcut: globalSearchShortcut })}
              aria-label={t('titlebar.globalSearch', { shortcut: globalSearchShortcut })}
              className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
            >
              <MagnifyingGlass size={15} />
            </button>

            <button
              type="button"
              data-testid="refresh-btn"
              aria-busy={refreshing}
              onClick={onRefresh}
              disabled={refreshing}
              title={t('titlebar.refresh', { shortcut: refreshShortcut })}
              className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)] disabled:opacity-45"
            >
              <ArrowsClockwise size={15} className={refreshing ? 'animate-spin' : ''} />
            </button>
          </>
        )}

        <button
          type="button"
          data-testid="open-settings-btn"
          onClick={onOpenSettings}
          title={t('settings.title')}
          aria-label={t('settings.title')}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
        >
          <GearSix size={16} />
        </button>
        </div>
      </div>
    </header>
  )
}
