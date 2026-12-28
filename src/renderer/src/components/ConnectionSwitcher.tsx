import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  CaretDown,
  Check,
  CircleNotch,
  Folder,
  HardDrives,
  LockSimple,
  MagnifyingGlass,
  PencilSimple,
  PlugsConnected,
  Plus,
  SignOut,
  X
} from './icons'
import {
  formatLogDirsSummary,
  matchesProfileQuery,
  profileNeedsPasswordPrompt,
  type ConnectionStatus,
  type ServerProfile
} from '../../../shared/types'
import { useAnimatedPresence, usePopoverDismiss } from '../hooks/useAnimatedPresence'
import { useI18n } from '../i18n'

interface ConnectionSwitcherProps {
  status: ConnectionStatus
  profiles: ServerProfile[]
  switchingProfileId: string | null
  reconnecting: boolean
  onSwitchProfile: (profile: ServerProfile) => void
  onReconnect: () => void
  onEditProfile: (profile: ServerProfile) => void
  onManageConnections: () => void
  onDisconnect: () => void
}

export function ConnectionSwitcher({
  status,
  profiles,
  switchingProfileId,
  reconnecting,
  onSwitchProfile,
  onReconnect,
  onEditProfile,
  onManageConnections,
  onDisconnect
}: ConnectionSwitcherProps): React.JSX.Element {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [highlightedIdx, setHighlightedIdx] = useState(0)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const { mounted, visible } = useAnimatedPresence(open, 150)

  const showSearch = profiles.length > 6
  const busy = Boolean(switchingProfileId) || reconnecting
  const isIdleDisconnected = Boolean(status.connected && status.idleDisconnected)

  const filteredProfiles = useMemo(() => {
    if (!showSearch || !search.trim()) return profiles
    return profiles.filter((p) => matchesProfileQuery(p, search))
  }, [profiles, search, showSearch])

  const safeHighlightedIdx =
    filteredProfiles.length === 0 ? 0 : Math.min(highlightedIdx, filteredProfiles.length - 1)

  useEffect(() => {
    if (!open) {
      setSearch('')
      setHighlightedIdx(0)
      return
    }
    const activeIndex = filteredProfiles.findIndex((p) => p.id === status.profileId)
    setHighlightedIdx(activeIndex >= 0 ? activeIndex : 0)
    if (!showSearch) return
    const timer = window.setTimeout(() => searchInputRef.current?.focus(), 30)
    return () => window.clearTimeout(timer)
  }, [open, showSearch, status.profileId])

  usePopoverDismiss(open, [containerRef], () => setOpen(false))

  const handleSelectProfile = useCallback(
    (profile: ServerProfile): void => {
      if (busy) return
      const isCurrent = status.connected && status.profileId === profile.id
      setOpen(false)
      if (isCurrent) {
        if (isIdleDisconnected) {
          onReconnect()
        }
        return
      }
      onSwitchProfile(profile)
    },
    [busy, status.connected, status.profileId, isIdleDisconnected, onReconnect, onSwitchProfile]
  )

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'ArrowDown' && filteredProfiles.length > 0) {
        e.preventDefault()
        setHighlightedIdx((prev) => (prev + 1) % filteredProfiles.length)
      } else if (e.key === 'ArrowUp' && filteredProfiles.length > 0) {
        e.preventDefault()
        setHighlightedIdx((prev) => (prev - 1 + filteredProfiles.length) % filteredProfiles.length)
      } else if (e.key === 'Enter' && filteredProfiles.length > 0 && !busy) {
        if ((e.target as HTMLElement | null)?.closest('button')) return
        const target = filteredProfiles[safeHighlightedIdx]
        if (target) {
          e.preventDefault()
          handleSelectProfile(target)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, filteredProfiles, safeHighlightedIdx, busy, handleSelectProfile])

  const dotColor = !status.connected
    ? 'var(--vl-text-dim)'
    : isIdleDisconnected
      ? 'var(--vl-warn)'
      : 'var(--vl-ctx)'

  const dirTooltipText = status.logDirs?.join('\n') ?? ''
  const pillTooltip = status.connected
    ? isIdleDisconnected
      ? t('switcher.idleTooltip', { label: status.label ?? '' })
      : status.mode === 'ssh'
        ? `${status.username}@${status.host}:${status.port} · ${formatLogDirsSummary(status.logDirs)}${t('titlebar.switchConnection')}${status.logDirs && status.logDirs.length > 1 ? `\n${dirTooltipText}` : ''}`
        : `${formatLogDirsSummary(status.logDirs)}${t('titlebar.switchConnection')}${status.logDirs && status.logDirs.length > 1 ? `\n${dirTooltipText}` : ''}`
    : t('titlebar.connectHint')

  return (
    <div className="app-no-drag relative flex min-w-0 items-center gap-0.5" ref={containerRef}>
      <button
        type="button"
        data-testid="connection-switcher-trigger"
        onClick={() => setOpen((v) => !v)}
        title={pillTooltip}
        className={`flex h-7 min-w-0 max-w-[220px] items-center gap-1.5 rounded-md border px-2 text-vl-body text-[var(--vl-text)] transition ${
          open
            ? 'border-[var(--vl-border)] bg-[var(--vl-bg)]'
            : 'border-transparent bg-transparent hover:bg-[var(--vl-hover)]'
        }`}
      >
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: dotColor }}
        />
        {status.connected ? (
          <>
            {busy && (
              <CircleNotch
                size={12}
                className="shrink-0 animate-spin text-[var(--vl-accent-text)]"
              />
            )}
            <span className="min-w-0 truncate font-medium">{status.label}</span>
            {!isIdleDisconnected && (
              <CaretDown
                size={10}
                className={`shrink-0 text-[var(--vl-text-dim)] transition-transform duration-150 ${
                  open ? 'rotate-180' : ''
                }`}
              />
            )}
          </>
        ) : (
          <>
            <PlugsConnected size={13} className="shrink-0 text-[var(--vl-text-muted)]" />
            <span className="text-[var(--vl-text-muted)]">
              {t('titlebar.selectOrNewConnection')}
            </span>
          </>
        )}
      </button>

      {/* Quiet inline reconnect trigger when SSH auto-disconnected on idle */}
      {isIdleDisconnected && (
        <button
          type="button"
          data-testid="reconnect-btn"
          disabled={busy}
          onClick={onReconnect}
          title={t('switcher.reconnectTitle')}
          className="flex h-6 shrink-0 items-center gap-1 rounded px-1.5 text-vl-meta font-medium transition hover:bg-[var(--vl-warn-bg)] disabled:opacity-55"
          style={{ color: 'var(--vl-warn)' }}
        >
          {reconnecting && <CircleNotch size={11} className="animate-spin" />}
          <span>{reconnecting ? t('switcher.reconnecting') : t('switcher.reconnectShort')}</span>
        </button>
      )}

      {/* Dropdown Popover */}
      {mounted && (
        <div
          data-testid="connection-switcher-popover"
          className={`vl-ease-spring absolute top-full left-0 z-50 mt-1.5 w-[360px] max-w-[calc(100vw-24px)] origin-top-left rounded-xl border border-[var(--vl-border)] bg-[var(--vl-surface)] shadow-2xl transition-[opacity,transform] duration-150 ${
            visible
              ? 'translate-y-0 scale-100 opacity-100'
              : '-translate-y-1 scale-[0.97] opacity-0 pointer-events-none'
          }`}
        >
          {/* Optional search bar when more than 6 saved profiles */}
          {showSearch && (
            <div className="border-b border-[var(--vl-border-subtle)] p-2">
              <div className="flex items-center gap-1.5 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2 py-1 focus-within:border-[var(--vl-accent)]">
                <MagnifyingGlass size={13} className="shrink-0 text-[var(--vl-text-dim)]" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value)
                    setHighlightedIdx(0)
                  }}
                  placeholder={t('switcher.searchPlaceholder')}
                  data-testid="switcher-search-input"
                  className="min-w-0 flex-1 bg-transparent text-xs text-[var(--vl-text)] placeholder:text-[var(--vl-text-dim)] focus:outline-none"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => setSearch('')}
                    className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--vl-text-dim)] hover:text-[var(--vl-text)]"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            </div>
          )}

          {/* List header */}
          <div className="flex items-center justify-between px-3 pt-2 pb-1">
            <span className="text-vl-meta font-medium text-[var(--vl-text-muted)]">
              {t('switcher.header')}
            </span>
            <span className="font-mono text-vl-meta text-[var(--vl-text-dim)]">
              {t('switcher.count', { count: filteredProfiles.length })}
            </span>
          </div>

          {/* Scrollable profiles list */}
          <div className="max-h-[248px] space-y-0.5 overflow-y-auto px-1.5 pb-1.5">
            {filteredProfiles.length === 0 ? (
              <div className="py-6 text-center text-xs text-[var(--vl-text-muted)]">
                {profiles.length === 0 ? t('switcher.empty') : t('switcher.noMatches')}
              </div>
            ) : (
              filteredProfiles.map((p, idx) => {
                const isCurrent = status.connected && status.profileId === p.id
                const isSwitchingThis = switchingProfileId === p.id
                const needsPassword = profileNeedsPasswordPrompt(p)
                const isHighlighted = idx === safeHighlightedIdx
                const dirSummary = formatLogDirsSummary(p.logDirs)
                const subtitle =
                  p.mode === 'ssh' ? `${p.username}@${p.host} · ${dirSummary}` : dirSummary

                return (
                  <div
                    key={p.id}
                    role="button"
                    tabIndex={0}
                    data-testid={`switcher-item-${p.id}`}
                    onMouseEnter={() => setHighlightedIdx(idx)}
                    onClick={() => handleSelectProfile(p)}
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault()
                        handleSelectProfile(p)
                      }
                    }}
                    className={`group flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
                      isCurrent
                        ? 'bg-[var(--vl-accent-soft)]'
                        : isHighlighted
                          ? 'bg-[var(--vl-hover)]'
                          : 'hover:bg-[var(--vl-hover)]'
                    } ${busy && !isSwitchingThis ? 'opacity-60' : ''}`}
                  >
                    <span
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md"
                      style={{
                        backgroundColor: isCurrent
                          ? 'color-mix(in srgb, var(--vl-accent) 18%, transparent)'
                          : 'var(--vl-surface-2)',
                        color: isCurrent
                          ? isIdleDisconnected
                            ? 'var(--vl-warn)'
                            : 'var(--vl-accent-text)'
                          : 'var(--vl-text-muted)'
                      }}
                    >
                      {isSwitchingThis || (isCurrent && reconnecting) ? (
                        <CircleNotch size={13} className="animate-spin" />
                      ) : p.mode === 'local' ? (
                        <Folder size={13} />
                      ) : (
                        <HardDrives size={13} />
                      )}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`truncate text-xs font-medium ${
                            isCurrent
                              ? 'text-[var(--vl-accent-text)]'
                              : 'text-[var(--vl-text)]'
                          }`}
                        >
                          {p.name}
                        </span>
                        {needsPassword && (
                          <span
                            title={t('switcher.passwordRequired')}
                            className="inline-flex shrink-0 text-[var(--vl-text-dim)]"
                          >
                            <LockSimple size={11} />
                          </span>
                        )}
                        {isCurrent && isIdleDisconnected && (
                          <span
                            className="shrink-0 rounded px-1 py-0.5 text-vl-meta font-medium"
                            style={{
                              backgroundColor: 'var(--vl-warn-bg)',
                              color: 'var(--vl-warn)'
                            }}
                          >
                            {t('switcher.idleTag')}
                          </span>
                        )}
                      </div>
                      <div className="truncate font-mono text-vl-meta text-[var(--vl-text-muted)]">
                        {subtitle}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        data-testid={`switcher-edit-${p.id}`}
                        title={t('switcher.editProfile')}
                        onClick={(e) => {
                          e.stopPropagation()
                          setOpen(false)
                          onEditProfile(p)
                        }}
                        className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--vl-text-muted)] opacity-0 transition hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)] group-hover:opacity-100 focus:opacity-100"
                      >
                        <PencilSimple size={12} />
                      </button>
                      {isCurrent && (
                        <Check
                          size={13}
                          weight="bold"
                          className="shrink-0"
                          style={{
                            color: isIdleDisconnected
                              ? 'var(--vl-warn)'
                              : 'var(--vl-accent-text)'
                          }}
                        />
                      )}
                    </div>
                  </div>
                )
              })
            )}
          </div>

          {/* Footer actions */}
          <div className="flex items-center justify-between gap-2 border-t border-[var(--vl-border-subtle)] px-1.5 py-1.5">
            <button
              type="button"
              data-testid="switcher-manage-btn"
              onClick={() => {
                setOpen(false)
                onManageConnections()
              }}
              className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
            >
              <Plus size={13} weight="bold" className="text-[var(--vl-accent-text)]" />
              <span>{t('switcher.manageConnections')}</span>
            </button>

            {status.connected && (
              <button
                type="button"
                data-testid="switcher-disconnect-btn"
                onClick={() => {
                  setOpen(false)
                  onDisconnect()
                }}
                className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-erro-bg)] hover:text-[var(--vl-erro)]"
              >
                <SignOut size={13} />
                <span>
                  {isIdleDisconnected
                    ? t('switcher.closeSession')
                    : t('switcher.disconnectCurrent')}
                </span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
