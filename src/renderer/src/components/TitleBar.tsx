import { useEffect, useRef, useState } from 'react'
import {
  ArrowCircleUp,
  ArrowSquareOut,
  GearSix,
  House,
  SidebarSimple
} from '@phosphor-icons/react'
import type {
  AppUpdateState,
  ConnectionStatus,
  LogFileItem,
  McpRuntimeState,
  ServerProfile
} from '../../../shared/types'
import { usePopoverDismiss } from '../hooks/useAnimatedPresence'
import { useI18n } from '../i18n'
import { formatBytes } from '../utils/format'
import { AppLogo } from './AppLogo'
import { ConnectionSwitcher } from './ConnectionSwitcher'

interface TitleBarProps {
  status: ConnectionStatus
  profiles: ServerProfile[]
  showingHome: boolean
  sidebarOpen: boolean
  isFullScreen: boolean
  refreshing: boolean
  switchingProfileId: string | null
  reconnecting: boolean
  selectedFile?: LogFileItem | null
  entryCount?: number
  mcpState?: McpRuntimeState | null
  updateState?: AppUpdateState | null
  onGoHome: () => void
  onToggleSidebar: () => void
  onSwitchProfile: (profile: ServerProfile) => void
  onReconnect: () => void
  onEditProfile: (profile: ServerProfile) => void
  onManageConnections: () => void
  onDisconnect: () => void
  onRefresh: () => void
  onOpenSettings: () => void
  onOpenMcpSettings?: () => void
  onOpenUpdateDownload?: () => void
  onDismissUpdate?: (version?: string) => void
}

function RefreshCycleIcon({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M4.6 10.2A7.7 7.7 0 0 1 18.4 7.6" />
      <path d="M18.9 4.4v3.4h-3.4" />
      <path d="M19.4 13.8A7.7 7.7 0 0 1 5.6 16.4" />
      <path d="M5.1 19.6v-3.4h3.4" />
    </svg>
  )
}

export function TitleBar({
  status,
  profiles,
  showingHome,
  sidebarOpen,
  isFullScreen,
  refreshing,
  switchingProfileId,
  reconnecting,
  selectedFile,
  entryCount,
  mcpState,
  updateState,
  onGoHome,
  onToggleSidebar,
  onSwitchProfile,
  onReconnect,
  onEditProfile,
  onManageConnections,
  onDisconnect,
  onRefresh,
  onOpenSettings,
  onOpenMcpSettings,
  onOpenUpdateDownload,
  onDismissUpdate
}: TitleBarProps): React.JSX.Element {
  const { t } = useI18n()
  const platform = window.viewLog?.platform
  const isMac = platform === 'darwin'
  const isWin = platform === 'win32'
  const refreshShortcut = isMac ? 'Cmd+R' : 'Ctrl+R'

  const [updatePopoverOpen, setUpdatePopoverOpen] = useState(false)
  const updateMenuRef = useRef<HTMLDivElement | null>(null)

  const latestVersion = updateState?.latestVersion
  const showUpdateBadge = Boolean(
    updateState?.status === 'available' &&
      latestVersion &&
      updateState.dismissedVersion !== latestVersion
  )

  useEffect(() => {
    if (!showUpdateBadge && updatePopoverOpen) {
      setUpdatePopoverOpen(false)
    }
  }, [showUpdateBadge, updatePopoverOpen])

  usePopoverDismiss(updatePopoverOpen, [updateMenuRef], () => setUpdatePopoverOpen(false))

  return (
    <header
      className={`app-drag relative z-30 flex h-10 shrink-0 items-center justify-between px-3 transition-[padding,background-color,border-color] duration-200 vl-ease-spring ${
        showingHome
          ? 'border-b border-transparent bg-transparent'
          : 'border-b border-[var(--vl-border)] bg-[var(--vl-surface)]'
      } ${isMac && !isFullScreen ? 'pl-[78px]' : 'pl-3'} ${isWin ? 'pr-[142px]' : 'pr-3'}`}
    >
      <div className="mr-2 flex min-w-0 flex-1 items-center gap-2">
        {showingHome ? (
          <div className="flex select-none items-center gap-2">
            {(isFullScreen || !isMac) && <AppLogo size={18} />}
            <span className="text-[12.5px] font-medium tracking-tight text-[var(--vl-text-muted)]">
              ViewLog
            </span>
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={onGoHome}
              title={t('titlebar.goHome')}
              data-testid="go-home-btn"
              className="app-no-drag group flex h-7 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-[var(--vl-text)] transition hover:bg-[var(--vl-hover)]"
            >
              {isFullScreen || !isMac ? (
                <AppLogo size={20} />
              ) : (
                <House
                  size={15}
                  className="text-[var(--vl-text-muted)] transition group-hover:text-[var(--vl-accent-text)]"
                />
              )}
              <span className="text-[13px] font-semibold tracking-tight">ViewLog</span>
            </button>

            <button
              type="button"
              onClick={onToggleSidebar}
              title={sidebarOpen ? t('titlebar.collapseSidebar') : t('titlebar.expandSidebar')}
              className="app-no-drag flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
            >
              <SidebarSimple size={16} weight={sidebarOpen ? 'fill' : 'regular'} />
            </button>

            <ConnectionSwitcher
              status={status}
              profiles={profiles}
              switchingProfileId={switchingProfileId}
              reconnecting={reconnecting}
              onSwitchProfile={onSwitchProfile}
              onReconnect={onReconnect}
              onEditProfile={onEditProfile}
              onManageConnections={onManageConnections}
              onDisconnect={onDisconnect}
            />

            {selectedFile && (
              <div
                className="flex min-w-0 items-center gap-1.5 select-none"
                title={`${selectedFile.relativePath} · ${formatBytes(selectedFile.size)}`}
              >
                <span className="shrink-0 text-xs text-[var(--vl-text-dim)]">/</span>
                {selectedFile.directory && (
                  <span className="hidden shrink-0 font-mono text-[11.5px] text-[var(--vl-text-muted)] md:inline">
                    {selectedFile.directory} /
                  </span>
                )}
                <span className="truncate font-mono text-[12px] font-medium text-[var(--vl-text)]">
                  {selectedFile.name}
                </span>
                <span className="hidden shrink-0 font-mono text-[11px] tabular-nums text-[var(--vl-text-dim)] lg:inline">
                  {formatBytes(selectedFile.size)}
                  {typeof entryCount === 'number'
                    ? ` · ${t('toolbar.entriesCount', { count: entryCount })}`
                    : ''}
                </span>
              </div>
            )}
          </>
        )}
      </div>

      <div className="app-no-drag flex shrink-0 items-center gap-1">
        {showUpdateBadge && latestVersion && (
          <div ref={updateMenuRef} className="relative mr-0.5">
            <button
              type="button"
              data-testid="titlebar-update-pill"
              onClick={() => setUpdatePopoverOpen((v) => !v)}
              title={t('titlebar.updateTitle', { version: latestVersion })}
              className="inline-flex h-6 items-center gap-1 rounded-full border px-2 font-mono text-[10.5px] font-medium transition hover:opacity-90"
              style={{
                borderColor: 'color-mix(in srgb, var(--vl-accent) 38%, transparent)',
                backgroundColor: 'var(--vl-accent-soft)',
                color: 'var(--vl-accent-text)'
              }}
            >
              <ArrowCircleUp size={12} weight="fill" className="shrink-0" />
              <span>{t('titlebar.updatePill', { version: latestVersion })}</span>
            </button>

            {updatePopoverOpen && (
              <div
                data-testid="titlebar-update-popover"
                role="dialog"
                aria-label={t('titlebar.updatePopoverTitle', { version: latestVersion })}
                className="absolute top-full right-0 z-50 mt-2 w-[312px] rounded-xl border border-[var(--vl-border)] bg-[var(--vl-bg)] p-3.5 shadow-2xl"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--vl-text)]">
                    <ArrowCircleUp
                      size={15}
                      weight="fill"
                      style={{ color: 'var(--vl-accent-text)' }}
                    />
                    <span>{t('titlebar.updatePopoverTitle', { version: latestVersion })}</span>
                  </div>
                  {updateState?.currentVersion && (
                    <span className="font-mono text-[10.5px] text-[var(--vl-text-dim)]">
                      {t('titlebar.updateCurrentVersion', { version: updateState.currentVersion })}
                    </span>
                  )}
                </div>

                <div className="mt-2.5 max-h-40 overflow-y-auto rounded-lg border border-[var(--vl-border-subtle)] bg-[var(--vl-surface)] px-2.5 py-2 text-[11.5px] leading-relaxed whitespace-pre-wrap text-[var(--vl-text-secondary)]">
                  {updateState?.releaseNotes || t('titlebar.updateNotesFallback')}
                </div>

                <div className="mt-3 flex items-center justify-between gap-2">
                  <button
                    type="button"
                    data-testid="titlebar-update-dismiss-btn"
                    onClick={() => {
                      onDismissUpdate?.(latestVersion)
                      setUpdatePopoverOpen(false)
                    }}
                    className="rounded-md px-2 py-1 text-[11.5px] text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
                  >
                    {t('titlebar.updateDismiss')}
                  </button>
                  <button
                    type="button"
                    data-testid="titlebar-update-download-btn"
                    onClick={() => {
                      onOpenUpdateDownload?.()
                      setUpdatePopoverOpen(false)
                    }}
                    className="inline-flex items-center gap-1.5 rounded-md bg-[var(--vl-accent)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--vl-accent-fg)] transition hover:opacity-90"
                  >
                    <span>{t('titlebar.updateDownload')}</span>
                    <ArrowSquareOut size={13} />
                  </button>
                </div>
              </div>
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
            className="mr-0.5 inline-flex h-6 items-center gap-1.5 rounded-full border px-2 font-mono text-[10.5px] font-medium transition hover:opacity-90"
            style={{
              borderColor: 'color-mix(in srgb, var(--vl-ctx) 35%, transparent)',
              backgroundColor: 'var(--vl-ctx-bg)',
              color: 'var(--vl-ctx)'
            }}
          >
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{ backgroundColor: 'var(--vl-ctx)' }}
            />
            <span>MCP</span>
          </button>
        )}

        {!showingHome && status.connected && !status.idleDisconnected && (
          <button
            type="button"
            data-testid="refresh-btn"
            aria-busy={refreshing}
            onClick={onRefresh}
            disabled={refreshing}
            title={t('titlebar.refresh', { shortcut: refreshShortcut })}
            className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)] disabled:opacity-45"
          >
            <RefreshCycleIcon className={refreshing ? 'animate-spin' : ''} />
          </button>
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
    </header>
  )
}
