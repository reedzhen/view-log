import { GearSix, House, SidebarSimple } from '@phosphor-icons/react'
import type { ConnectionStatus, McpRuntimeState, ServerProfile } from '../../../shared/types'
import { useI18n } from '../i18n'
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
  mcpState?: McpRuntimeState | null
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
  mcpState,
  onGoHome,
  onToggleSidebar,
  onSwitchProfile,
  onReconnect,
  onEditProfile,
  onManageConnections,
  onDisconnect,
  onRefresh,
  onOpenSettings,
  onOpenMcpSettings
}: TitleBarProps): React.JSX.Element {
  const { t } = useI18n()
  const platform = window.viewLog?.platform
  const isMac = platform === 'darwin'
  const isWin = platform === 'win32'
  const refreshShortcut = isMac ? 'Cmd+R' : 'Ctrl+R'

  return (
    <header
      className={`app-drag relative z-30 flex h-11 shrink-0 items-center justify-between px-3 transition-[padding,background-color,border-color] duration-200 vl-ease-spring ${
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
              className="app-no-drag group flex h-7 items-center gap-1.5 rounded-md px-1.5 text-[var(--vl-text)] transition hover:bg-[var(--vl-hover)]"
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
              className="app-no-drag flex h-7 w-7 items-center justify-center rounded-md text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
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
          </>
        )}
      </div>

      <div className="app-no-drag flex shrink-0 items-center gap-1">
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
