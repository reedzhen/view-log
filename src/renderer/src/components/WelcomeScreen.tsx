import { useEffect, useMemo, useState } from 'react'
import {
  Folder,
  HardDrives,
  MagnifyingGlass,
  PencilSimple,
  PlugsConnected,
  Plus,
  Trash,
  X
} from '@phosphor-icons/react'
import {
  formatLogDirsSummary,
  matchesProfileQuery,
  type ConnectionStatus,
  type ServerProfile,
  type ThemeId
} from '../../../shared/types'
import { useI18n } from '../i18n'
import { AppLogo } from './AppLogo'
import { ConfirmDeleteButtons, SegmentedPicker, useConfirmDelete } from './SlideOverDrawer'
import { StarfieldBackdrop } from './StarfieldBackdrop'

interface WelcomeScreenProps {
  profiles: ServerProfile[]
  activeStatus: ConnectionStatus
  theme: ThemeId
  resolvedMode: 'light' | 'dark'
  quickConnectingId: string | null
  errorMsg: string | null
  onOpenConnect: () => void
  onQuickConnect: (profile: ServerProfile) => void
  onEditProfile: (profile: ServerProfile) => void
  onDeleteProfile: (profile: ServerProfile) => Promise<void>
  onResumeSession: () => void
  onDisconnectSession: () => void
}

type ModeFilter = 'all' | 'ssh' | 'local'

export function WelcomeScreen({
  profiles,
  activeStatus,
  theme,
  resolvedMode,
  quickConnectingId,
  errorMsg,
  onOpenConnect,
  onQuickConnect,
  onEditProfile,
  onDeleteProfile,
  onResumeSession,
  onDisconnectSession
}: WelcomeScreenProps): React.JSX.Element {
  const { t } = useI18n()
  const [search, setSearch] = useState('')
  const [modeFilter, setModeFilter] = useState<ModeFilter>('all')
  const { confirmDeleteId, setConfirmDeleteId } = useConfirmDelete()
  const [deletingId, setDeletingId] = useState<string | null>(null)

  useEffect(() => {
    if (profiles.length === 0) {
      setSearch('')
      setModeFilter('all')
    }
  }, [profiles.length])

  const filteredProfiles = useMemo(() => {
    return profiles.filter((p) => {
      if (modeFilter !== 'all' && p.mode !== modeFilter) return false
      return matchesProfileQuery(p, search)
    })
  }, [profiles, search, modeFilter])

  const formatRelativeTime = (iso?: string): string => {
    if (!iso) return ''
    const ts = Date.parse(iso)
    if (Number.isNaN(ts)) return ''
    const diffMs = Math.max(0, Date.now() - ts)
    const mins = Math.floor(diffMs / 60_000)
    if (mins < 1) return t('welcome.timeJustNow')
    if (mins < 60) return t('welcome.timeMinutesAgo', { count: mins })
    const hours = Math.floor(mins / 60)
    if (hours < 24) return t('welcome.timeHoursAgo', { count: hours })
    const days = Math.floor(hours / 24)
    if (days < 30) return t('welcome.timeDaysAgo', { count: days })
    return iso.slice(0, 10)
  }

  const handleConfirmDelete = async (profile: ServerProfile): Promise<void> => {
    setDeletingId(profile.id)
    try {
      await onDeleteProfile(profile)
    } finally {
      setDeletingId(null)
      setConfirmDeleteId(null)
    }
  }

  const cardBg =
    resolvedMode === 'light'
      ? 'color-mix(in srgb, #ffffff 84%, var(--vl-bg))'
      : 'color-mix(in srgb, var(--vl-surface) 82%, transparent)'

  const cardShadow =
    resolvedMode === 'light'
      ? '0 12px 32px -18px rgba(15, 23, 42, 0.12), 0 1px 3px rgba(15, 23, 42, 0.04)'
      : '0 16px 40px -18px rgba(0, 0, 0, 0.56)'

  const isUnfiltered = !search.trim() && modeFilter === 'all'

  return (
    <main className="relative -mt-10 flex flex-1 items-center justify-center overflow-hidden bg-[var(--vl-bg)] px-5 pt-15 pb-8 sm:px-8">
      {/* Seamless zenith daylight wash flowing from window top edge */}
      <div aria-hidden="true" className="vl-home-zenith pointer-events-none absolute inset-0" />
      {/* Deep-space starfield & accent shooting stars (dark mode only) */}
      <StarfieldBackdrop theme={theme} resolvedMode={resolvedMode} />
      {/* Ultra-subtle paper film grain */}
      <div
        aria-hidden="true"
        className="vl-home-grain pointer-events-none absolute inset-0"
        style={{ opacity: resolvedMode === 'light' ? 0.026 : 0.032 }}
      />

      <div className="relative z-10 flex w-full max-w-[680px] flex-col">
        {/* Active Session Return Banner */}
        {activeStatus.connected && (
          <div
            data-testid="active-session-banner"
            className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3.5 py-2 text-xs"
            style={{
              borderColor: 'var(--vl-accent)',
              backgroundColor: 'var(--vl-accent-soft)'
            }}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{
                  backgroundColor: activeStatus.idleDisconnected
                    ? 'var(--vl-warn)'
                    : 'var(--vl-ctx)'
                }}
              />
              <span className="truncate font-medium text-[var(--vl-text)]">
                {t(
                  activeStatus.idleDisconnected ? 'welcome.idleSession' : 'welcome.activeSession',
                  { label: activeStatus.label ?? '' }
                )}
              </span>
              {activeStatus.logDirs && activeStatus.logDirs.length > 0 && (
                <span
                  title={activeStatus.logDirs.join('\n')}
                  className="hidden truncate font-mono text-[11px] text-[var(--vl-text-muted)] sm:inline"
                >
                  {formatLogDirsSummary(activeStatus.logDirs)}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={onResumeSession}
                data-testid="resume-session-btn"
                className="rounded-lg px-2.5 py-1 text-[11px] font-medium transition hover:opacity-90 active:scale-[0.98]"
                style={{ backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }}
              >
                {t('welcome.returnSession')}
              </button>
              <button
                type="button"
                onClick={onDisconnectSession}
                data-testid="banner-disconnect-btn"
                className="rounded-lg border border-[var(--vl-border)] px-2.5 py-1 text-[11px] text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-erro)] hover:text-[var(--vl-erro)]"
                style={{ backgroundColor: cardBg }}
              >
                {activeStatus.idleDisconnected
                  ? t('switcher.closeSession')
                  : t('welcome.disconnectSession')}
              </button>
            </div>
          </div>
        )}

        {/* Horizontal Brand Header (bare AppLogo, single crisp CTA) */}
        <header className="mb-5 flex flex-wrap items-center justify-between gap-4 px-1">
          <div className="flex min-w-0 items-center gap-3.5">
            <div className="shrink-0 drop-shadow-[0_2px_6px_rgba(0,0,0,0.14)]">
              <AppLogo size={40} />
            </div>
            <div className="min-w-0">
              <h1 className="text-[22px] leading-tight font-semibold tracking-tight text-[var(--vl-text)]">
                ViewLog
              </h1>
              <p className="mt-0.5 truncate text-[12.5px] text-[var(--vl-text-muted)]">
                {t('welcome.tagline')}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onOpenConnect}
            data-testid="welcome-new-connect-btn"
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg px-3.5 text-xs font-medium shadow-2xs transition hover:opacity-90 active:scale-[0.985]"
            style={{ backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }}
          >
            <Plus size={14} weight="bold" />
            <span>{t('welcome.connectButton')}</span>
          </button>
        </header>

        {errorMsg && (
          <p
            className="mb-3.5 break-words rounded-xl border px-3.5 py-2 text-xs"
            style={{
              borderColor: 'var(--vl-erro)',
              backgroundColor: 'var(--vl-erro-bg)',
              color: 'var(--vl-erro)'
            }}
          >
            {errorMsg}
          </p>
        )}

        {/* Unified Crisp Launchpad Panel */}
        <section
          className={`flex flex-col overflow-hidden rounded-2xl border border-[var(--vl-border)] ${
            resolvedMode === 'dark' ? 'backdrop-blur-[6px]' : ''
          }`}
          style={{
            backgroundColor: cardBg,
            boxShadow: cardShadow
          }}
        >
          {/* Integrated Command Search & Mode Filter Bar */}
          {profiles.length > 0 && (
            <div className="flex h-11 shrink-0 items-center gap-2.5 border-b border-[var(--vl-border-subtle)] px-3.5">
              <MagnifyingGlass
                size={14}
                className="pointer-events-none shrink-0 text-[var(--vl-text-dim)]"
              />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('welcome.searchPlaceholder')}
                data-testid="welcome-search-input"
                className="min-w-0 flex-1 bg-transparent text-[13px] text-[var(--vl-text)] placeholder:text-[var(--vl-text-dim)] focus:outline-none"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--vl-text-dim)] transition hover:text-[var(--vl-text)]"
                >
                  <X size={12} />
                </button>
              )}

              <SegmentedPicker
                value={modeFilter}
                className="shrink-0 text-[11px]"
                buttonClassName="px-2 py-0.5 font-medium"
                options={[
                  { id: 'all', label: t('welcome.filterAll') },
                  { id: 'ssh', label: t('welcome.filterSsh') },
                  { id: 'local', label: t('welcome.filterLocal') }
                ]}
                onSelect={setModeFilter}
              />
            </div>
          )}

          {/* Hairline-Divided Connection List */}
          <div className="h-[min(340px,calc(100vh-260px))] min-h-[200px] overflow-y-auto divide-y divide-[var(--vl-border-subtle)]">
            {profiles.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center px-6 text-center">
                <div
                  className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl"
                  style={{
                    backgroundColor: 'var(--vl-accent-soft)',
                    color: 'var(--vl-accent-text)'
                  }}
                >
                  <PlugsConnected size={20} />
                </div>
                <div className="text-[13px] font-medium text-[var(--vl-text)]">
                  {t('welcome.emptyTitle')}
                </div>
                <p className="mt-1.5 max-w-[290px] text-xs leading-relaxed text-[var(--vl-text-muted)]">
                  {t('welcome.emptyHint')}
                </p>
              </div>
            ) : filteredProfiles.length === 0 ? (
              <div className="flex h-full items-center justify-center text-xs text-[var(--vl-text-muted)]">
                {t('welcome.noMatches')}
              </div>
            ) : (
              filteredProfiles.map((p, idx) => {
                const busy = quickConnectingId === p.id
                const confirming = confirmDeleteId === p.id
                const deleting = deletingId === p.id
                const isLastOpened = isUnfiltered && idx === 0 && Boolean(p.lastConnectedAt)
                const isCurrentActive = activeStatus.connected && activeStatus.profileId === p.id
                const relativeTime = formatRelativeTime(p.lastConnectedAt ?? p.updatedAt)

                return (
                  <div
                    key={p.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      if (!quickConnectingId && !deleting && !confirming) {
                        onQuickConnect(p)
                      }
                    }}
                    onKeyDown={(e) => {
                      if (
                        e.target === e.currentTarget &&
                        (e.key === 'Enter' || e.key === ' ') &&
                        !quickConnectingId &&
                        !deleting &&
                        !confirming
                      ) {
                        e.preventDefault()
                        onQuickConnect(p)
                      }
                    }}
                    data-testid={`welcome-profile-row-${p.id}`}
                    className={`group flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-[var(--vl-hover)] focus:bg-[var(--vl-hover)] focus:outline-none ${
                      quickConnectingId && !busy ? 'pointer-events-none opacity-55' : ''
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
                        style={
                          p.mode === 'ssh'
                            ? {
                                backgroundColor: 'var(--vl-accent-soft)',
                                color: 'var(--vl-accent-text)'
                              }
                            : {
                                backgroundColor: 'var(--vl-surface)',
                                color: 'var(--vl-text-secondary)'
                              }
                        }
                      >
                        {p.mode === 'local' ? (
                          <Folder size={15} />
                        ) : (
                          <HardDrives size={15} />
                        )}
                      </div>

                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          {isCurrentActive && (
                            <span
                              className="h-1.5 w-1.5 shrink-0 rounded-full"
                              style={{
                                backgroundColor: activeStatus.idleDisconnected
                                  ? 'var(--vl-warn)'
                                  : 'var(--vl-ctx)'
                              }}
                            />
                          )}
                          <span className="truncate text-[13px] font-medium text-[var(--vl-text)]">
                            {p.name}
                          </span>
                          {isLastOpened && (
                            <span
                              className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium"
                              style={{
                                backgroundColor: 'var(--vl-accent-soft)',
                                color: 'var(--vl-accent-text)'
                              }}
                            >
                              {t('welcome.lastOpened')}
                            </span>
                          )}
                          {p.jumpHost?.enabled && (
                            <span className="shrink-0 rounded bg-[var(--vl-surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--vl-text-muted)]">
                              {t('conn.jumpBadge')}
                            </span>
                          )}
                        </div>

                        <div className="mt-0.5 flex items-center gap-1.5 truncate font-mono text-[11px] text-[var(--vl-text-muted)]">
                          {p.mode === 'ssh' && (
                            <>
                              <span className="shrink-0 opacity-85">
                                {p.username}@{p.host}
                              </span>
                              <span className="opacity-40">·</span>
                            </>
                          )}
                          <span title={p.logDirs.join('\n')} className="truncate">
                            {formatLogDirsSummary(p.logDirs)}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div
                      className="flex shrink-0 items-center gap-1.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {busy ? (
                        <span className="text-[11px] font-medium text-[var(--vl-accent-text)]">
                          {t('welcome.connecting')}
                        </span>
                      ) : confirming ? (
                        <ConfirmDeleteButtons
                          disabled={deleting}
                          confirmTestId={`welcome-confirm-delete-${p.id}`}
                          onConfirm={() => void handleConfirmDelete(p)}
                          onCancel={() => setConfirmDeleteId(null)}
                        />
                      ) : (
                        <>
                          {relativeTime && (
                            <span className="text-[11px] text-[var(--vl-text-dim)] group-hover:hidden group-focus-within:hidden">
                              {relativeTime}
                            </span>
                          )}
                          <div className="hidden items-center gap-1 group-hover:flex group-focus-within:flex">
                            <button
                              type="button"
                              onClick={() => onEditProfile(p)}
                              title={t('welcome.editAction')}
                              data-testid={`welcome-edit-${p.id}`}
                              className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]"
                            >
                              <PencilSimple size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(p.id)}
                              title={t('welcome.deleteAction')}
                              data-testid={`welcome-delete-${p.id}`}
                              className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-erro-bg)] hover:text-[var(--vl-erro)]"
                            >
                              <Trash size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() => onQuickConnect(p)}
                              className="flex h-7 items-center rounded-md px-2.5 text-[11px] font-medium transition hover:opacity-90"
                              style={{
                                backgroundColor: 'var(--vl-accent)',
                                color: 'var(--vl-accent-fg)'
                              }}
                            >
                              {t('welcome.connectAction')}
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </section>

        <p className="mt-3 text-center text-[11px] text-[var(--vl-text-dim)]">
          {t('welcome.dropHint')}
        </p>
      </div>
    </main>
  )
}
