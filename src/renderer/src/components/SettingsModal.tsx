import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import {
  ArrowSquareOut,
  Check,
  HardDrives,
  PlugsConnected,
  SlidersHorizontal,
  X
} from '@phosphor-icons/react'
import { clampFloatingDialogOffset, type DialogOffset } from '../../../shared/layout'
import type {
  AppUpdateState,
  DefaultDateRange,
  IdleDisconnectPolicy,
  IdleTimeoutMinutes,
  Locale,
  McpConfigPatch,
  McpRuntimeState,
  ThemeId,
  ThemeMode
} from '../../../shared/types'
import { useAnimatedPresence } from '../hooks/useAnimatedPresence'
import { useI18n, type MessageKey } from '../i18n'
import { THEME_OPTIONS, getThemeOption } from '../utils/themes'
import { McpSettingsPanel } from './McpSettingsPanel'
import { SwitchToggle } from './SlideOverDrawer'

export type SettingsTab = 'general' | 'connection' | 'mcp'

interface SettingsModalProps {
  open: boolean
  activeTab?: SettingsTab
  theme: ThemeId
  themeMode: ThemeMode
  resolvedMode: 'light' | 'dark'
  idlePolicy: IdleDisconnectPolicy
  defaultSortOrder: 'asc' | 'desc'
  defaultDateRange: DefaultDateRange
  logSyntaxHighlight: boolean
  mcpState: McpRuntimeState | null
  updateState: AppUpdateState | null
  onChangeTheme: (theme: ThemeId) => void
  onChangeThemeMode: (mode: ThemeMode) => void
  onUpdateIdlePolicy: (patch: Partial<IdleDisconnectPolicy>) => void
  onChangeDefaultSortOrder: (order: 'asc' | 'desc') => void
  onChangeDefaultDateRange: (range: DefaultDateRange) => void
  onChangeLogSyntaxHighlight: (enabled: boolean) => void
  onUpdateMcpConfig: (patch: McpConfigPatch) => Promise<void>
  onRegenerateMcpToken: () => Promise<void>
  onCheckForUpdates: () => Promise<void>
  onSetUpdateAutoCheck: (enabled: boolean) => Promise<void>
  onOpenUpdateDownload: () => Promise<void>
  onSelectTab: (tab: SettingsTab) => void
  onClose: () => void
}

const MODE_OPTIONS: { id: ThemeMode; labelKey: MessageKey }[] = [
  { id: 'system', labelKey: 'titlebar.mode.system' },
  { id: 'light', labelKey: 'titlebar.mode.light' },
  { id: 'dark', labelKey: 'titlebar.mode.dark' }
]

const IDLE_TIMEOUT_OPTIONS: { value: IdleTimeoutMinutes; labelKey: MessageKey }[] = [
  { value: 5, labelKey: 'settings.idle.5m' },
  { value: 15, labelKey: 'settings.idle.15m' },
  { value: 30, labelKey: 'settings.idle.30m' },
  { value: 60, labelKey: 'settings.idle.60m' },
  { value: 0, labelKey: 'settings.idle.never' }
]

const DATE_RANGE_OPTIONS: { value: DefaultDateRange; labelKey: MessageKey }[] = [
  { value: '7d', labelKey: 'sidebar.range.7d' },
  { value: '30d', labelKey: 'sidebar.range.30d' },
  { value: 'all', labelKey: 'sidebar.range.all' }
]

function ModeThumbnail({ mode }: { mode: ThemeMode }): React.JSX.Element {
  if (mode === 'system') {
    return (
      <div className="flex h-full w-full overflow-hidden rounded-[6px]">
        <div className="flex h-full w-1/2 flex-col gap-1 bg-[#f4f3ef] p-1.5">
          <span className="h-1 w-4 rounded bg-[#d2cec4]" />
          <span className="h-1 w-3 rounded bg-[#dfdcd4]" />
        </div>
        <div className="flex h-full w-1/2 flex-col gap-1 bg-[#1e1f23] p-1.5">
          <span className="h-1 w-4 rounded bg-[#464952]" />
          <span className="h-1 w-3 rounded bg-[#34363e]" />
        </div>
      </div>
    )
  }
  const isLight = mode === 'light'
  return (
    <div
      className={`flex h-full w-full overflow-hidden rounded-[6px] ${
        isLight ? 'bg-[#f7f6f2]' : 'bg-[#1e1f23]'
      }`}
    >
      <div
        className={`w-4 border-r p-1 ${
          isLight ? 'border-[#e4e1d8] bg-[#eeece6]' : 'border-[#2f3138] bg-[#17181c]'
        }`}
      >
        <span className={`block h-1 w-2 rounded ${isLight ? 'bg-[#ccc8bd]' : 'bg-[#3c3f4a]'}`} />
      </div>
      <div className="flex flex-1 flex-col gap-1 p-1.5">
        <span className={`h-1 w-6 rounded ${isLight ? 'bg-[#d6d2c8]' : 'bg-[#3b3e47]'}`} />
        <span className={`h-1 w-4 rounded ${isLight ? 'bg-[#e2dfd7]' : 'bg-[#2d3038]'}`} />
      </div>
    </div>
  )
}

function SegmentedPicker<T extends string | number>({
  colsClass,
  value,
  accentActive = false,
  options,
  onSelect
}: {
  colsClass: string
  value: T
  accentActive?: boolean
  options: Array<{ id: T; label: string; testId: string }>
  onSelect: (id: T) => void
}): React.JSX.Element {
  return (
    <div
      className={`inline-grid ${colsClass} gap-1 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-surface)] p-0.5`}
    >
      {options.map((opt) => {
        const active = opt.id === value
        return (
          <button
            key={String(opt.id)}
            type="button"
            data-testid={opt.testId}
            onClick={() => onSelect(opt.id)}
            className={`rounded-md px-3 py-1 text-xs transition ${
              active
                ? accentActive
                  ? 'bg-[var(--vl-accent)] font-medium text-[var(--vl-accent-fg)] shadow-2xs'
                  : 'bg-[var(--vl-bg)] font-medium text-[var(--vl-text)] shadow-2xs'
                : 'text-[var(--vl-text-muted)] hover:text-[var(--vl-text)]'
            }`}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}

export function SettingsModal({
  open,
  activeTab = 'general',
  theme,
  themeMode,
  resolvedMode,
  idlePolicy,
  defaultSortOrder,
  defaultDateRange,
  logSyntaxHighlight,
  mcpState,
  updateState,
  onChangeTheme,
  onChangeThemeMode,
  onUpdateIdlePolicy,
  onChangeDefaultSortOrder,
  onChangeDefaultDateRange,
  onChangeLogSyntaxHighlight,
  onUpdateMcpConfig,
  onRegenerateMcpToken,
  onCheckForUpdates,
  onSetUpdateAutoCheck,
  onOpenUpdateDownload,
  onSelectTab,
  onClose
}: SettingsModalProps): React.JSX.Element | null {
  const { locale, setLocale, t } = useI18n()
  const { mounted, visible } = useAnimatedPresence(open, 180)
  const [offset, setOffset] = useState<DialogOffset>({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{
    startX: number
    startY: number
    origin: DialogOffset
    size: { width: number; height: number }
  } | null>(null)

  useEffect(() => {
    if (open) return
    dragRef.current = null
    setDragging(false)
  }, [open])

  useEffect(() => {
    if (!mounted) return
    const handleWindowResize = (): void => {
      const rect = dialogRef.current?.getBoundingClientRect()
      if (!rect) return
      setOffset((prev) =>
        clampFloatingDialogOffset(
          prev,
          { width: rect.width, height: rect.height },
          { width: window.innerWidth, height: window.innerHeight }
        )
      )
    }
    window.addEventListener('resize', handleWindowResize)
    return () => window.removeEventListener('resize', handleWindowResize)
  }, [mounted])

  // Pointer capture keeps move/up events on the handle, so no window listeners are needed
  const dragHandleProps = {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0) return
      if ((e.target as HTMLElement).closest('button, a, input, select, textarea')) return
      const rect = dialogRef.current?.getBoundingClientRect()
      if (!rect) return
      e.preventDefault()
      e.currentTarget.setPointerCapture(e.pointerId)
      dragRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        origin: offset,
        size: { width: rect.width, height: rect.height }
      }
      setDragging(true)
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      const drag = dragRef.current
      if (!drag) return
      setOffset(
        clampFloatingDialogOffset(
          { x: drag.origin.x + e.clientX - drag.startX, y: drag.origin.y + e.clientY - drag.startY },
          drag.size,
          { width: window.innerWidth, height: window.innerHeight }
        )
      )
    },
    onLostPointerCapture: () => {
      dragRef.current = null
      setDragging(false)
    },
    onDoubleClick: () => setOffset({ x: 0, y: 0 })
  }

  if (!mounted) return null

  const navItems: { id: SettingsTab; labelKey: MessageKey; Icon: typeof SlidersHorizontal }[] = [
    { id: 'general', labelKey: 'settings.tab.general', Icon: SlidersHorizontal },
    { id: 'connection', labelKey: 'settings.tab.connection', Icon: HardDrives },
    { id: 'mcp', labelKey: 'settings.tab.mcp', Icon: PlugsConnected }
  ]

  const activeNav = navItems.find((item) => item.id === activeTab) ?? navItems[0]
  const currentTheme = getThemeOption(theme)
  const idleEnabled = idlePolicy.timeoutMinutes > 0
  const displayVersion = updateState?.currentVersion ?? ''
  const updateAvailable = Boolean(updateState?.status === 'available' && updateState.latestVersion)
  const checkingUpdate = updateState?.status === 'checking'

  const translateY = offset.y + (visible ? 0 : 8)

  return (
    <div
      data-testid="settings-modal"
      className="app-no-drag pointer-events-none fixed inset-0 z-[45] flex items-center justify-center p-4"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="false"
        aria-label={t('settings.title')}
        className={`vl-ease-spring flex h-[624px] max-h-[90vh] w-full max-w-[704px] overflow-hidden rounded-2xl border border-[var(--vl-border)] bg-[var(--vl-bg)] ${
          dragging ? 'transition-opacity duration-180' : 'transition-[opacity,transform] duration-180'
        } ${visible ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0'}`}
        style={{
          transform: `translate3d(${offset.x}px, ${translateY}px, 0) scale(${visible ? 1 : 0.98})`,
          boxShadow: 'var(--vl-dialog-shadow)'
        }}
      >
        <aside className="flex w-[168px] shrink-0 flex-col border-r border-[var(--vl-border)] bg-[var(--vl-surface)] p-3">
          <div
            data-testid="settings-drag-handle-side"
            {...dragHandleProps}
            className={`px-2.5 pt-1 pb-2 text-[11px] font-medium text-[var(--vl-text-dim)] select-none ${
              dragging ? 'cursor-grabbing' : 'cursor-grab'
            }`}
          >
            {t('settings.navGroup')}
          </div>
          <nav className="space-y-0.5">
            {navItems.map(({ id, labelKey, Icon }) => {
              const active = activeTab === id
              return (
                <button
                  key={id}
                  type="button"
                  data-testid={`settings-tab-${id}`}
                  onClick={() => onSelectTab(id)}
                  className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[12.5px] transition ${
                    active
                      ? 'bg-[var(--vl-surface-2)] font-medium text-[var(--vl-text)]'
                      : 'text-[var(--vl-text-muted)] hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]'
                  }`}
                >
                  <Icon size={15} weight={active ? 'fill' : 'regular'} className="shrink-0 opacity-85" />
                  <span className="min-w-0 flex-1 truncate">{t(labelKey)}</span>
                  {id === 'mcp' && mcpState?.running && (
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: 'var(--vl-ctx)' }}
                    />
                  )}
                </button>
              )
            })}
          </nav>
          {displayVersion && (
            <div
              data-testid="settings-app-version"
              className="mt-auto flex items-center gap-1.5 px-2.5 pt-2 font-mono text-[11px] text-[var(--vl-text-dim)] select-all"
            >
              <span>ViewLog v{displayVersion}</span>
              {updateAvailable && (
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: 'var(--vl-accent)' }}
                />
              )}
            </div>
          )}
        </aside>

        <div className="flex min-w-0 flex-1 flex-col px-7 py-4">
          <div
            data-testid="settings-drag-handle"
            {...dragHandleProps}
            className={`mb-3.5 flex shrink-0 items-center justify-between select-none ${
              dragging ? 'cursor-grabbing' : 'cursor-grab'
            }`}
          >
            <h2 className="text-[15px] font-semibold tracking-tight text-[var(--vl-text)]">
              {t(activeNav.labelKey)}
            </h2>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('settings.close')}
              data-testid="settings-close-btn"
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
            >
              <X size={15} />
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {activeTab === 'general' && (
              <div className="space-y-4">
                <div>
                  <div className="mb-2 text-xs text-[var(--vl-text-muted)]">
                    {t('titlebar.mode')}
                  </div>
                  <div className="flex items-center gap-3.5">
                    {MODE_OPTIONS.map(({ id, labelKey }) => {
                      const active = themeMode === id
                      return (
                        <button
                          key={id}
                          type="button"
                          data-testid={`settings-mode-${id}`}
                          onClick={() => onChangeThemeMode(id)}
                          className="group flex flex-col items-center gap-1"
                        >
                          <div
                            className="h-10 w-[64px] overflow-hidden rounded-lg p-[1px] transition"
                            style={{
                              border: active
                                ? '2px solid var(--vl-accent)'
                                : '1px solid var(--vl-border)'
                            }}
                          >
                            <ModeThumbnail mode={id} />
                          </div>
                          <span
                            className={`text-[11px] transition ${
                              active
                                ? 'font-medium text-[var(--vl-text)]'
                                : 'text-[var(--vl-text-muted)] group-hover:text-[var(--vl-text)]'
                            }`}
                          >
                            {t(labelKey)}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-xs text-[var(--vl-text-muted)]">
                      {t('titlebar.themePalette')}
                    </span>
                    <span className="text-xs font-medium text-[var(--vl-text)]">
                      {currentTheme.name}
                    </span>
                  </div>
                  <div className="flex flex-nowrap items-center justify-between gap-1 px-1.5 py-1">
                    {THEME_OPTIONS.map((opt) => {
                      const active = opt.id === theme
                      const swatchAccent = resolvedMode === 'dark' ? opt.darkAccent : opt.lightAccent
                      const swatchBg = resolvedMode === 'dark' ? opt.darkBg : opt.lightBg
                      const checkColor =
                        resolvedMode === 'dark' && (opt.id === 'notion' || opt.id === 'vercel')
                          ? '#111113'
                          : '#ffffff'
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          title={opt.name}
                          aria-label={opt.name}
                          data-testid={`settings-theme-${opt.id}`}
                          onClick={() => onChangeTheme(opt.id)}
                          className="relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-transform duration-150 hover:scale-108"
                          style={{
                            backgroundColor: swatchAccent,
                            boxShadow: active
                              ? `0 0 0 2px var(--vl-bg), 0 0 0 4px ${swatchAccent}`
                              : `inset 0 0 0 2px ${swatchBg}40`
                          }}
                        >
                          {active && <Check size={13} weight="bold" style={{ color: checkColor }} />}
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="space-y-3 border-t border-[var(--vl-border-subtle)] pt-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <span className="text-xs text-[var(--vl-text-muted)]">
                      {t('settings.reading.sortTitle')}
                    </span>
                    <SegmentedPicker<'desc' | 'asc'>
                      colsClass="grid-cols-2"
                      value={defaultSortOrder}
                      options={[
                        {
                          id: 'desc',
                          label: t('settings.reading.sortDescOpt'),
                          testId: 'settings-sort-desc'
                        },
                        {
                          id: 'asc',
                          label: t('settings.reading.sortAscOpt'),
                          testId: 'settings-sort-asc'
                        }
                      ]}
                      onSelect={onChangeDefaultSortOrder}
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <span className="text-xs text-[var(--vl-text-muted)]">
                      {t('settings.reading.rangeTitle')}
                    </span>
                    <SegmentedPicker<DefaultDateRange>
                      colsClass="grid-cols-3"
                      value={defaultDateRange}
                      options={DATE_RANGE_OPTIONS.map(({ value, labelKey }) => ({
                        id: value,
                        label: t(labelKey),
                        testId: `settings-range-${value}`
                      }))}
                      onSelect={onChangeDefaultDateRange}
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <span className="text-xs text-[var(--vl-text-muted)]">
                      {t('settings.language.title')}
                    </span>
                    <SegmentedPicker<Locale>
                      colsClass="grid-cols-2"
                      value={locale}
                      options={[
                        { id: 'zh-CN', label: '简体中文', testId: 'settings-locale-zh-CN' },
                        { id: 'en-US', label: 'English', testId: 'settings-locale-en-US' }
                      ]}
                      onSelect={setLocale}
                    />
                  </div>

                  <div className="flex items-center justify-between gap-4 pt-0.5">
                    <div className="min-w-0">
                      <div className="text-xs text-[var(--vl-text-muted)]">
                        {t('settings.reading.syntaxTitle')}
                      </div>
                      <p className="mt-0.5 text-[11px] text-[var(--vl-text-dim)]">
                        {t('settings.reading.syntaxDesc')}
                      </p>
                    </div>
                    <SwitchToggle
                      checked={logSyntaxHighlight}
                      testId="settings-log-syntax-toggle"
                      onChange={() => onChangeLogSyntaxHighlight(!logSyntaxHighlight)}
                    />
                  </div>
                </div>

                <div className="space-y-3 border-t border-[var(--vl-border-subtle)] pt-4">
                  <div className="flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-[var(--vl-text)]">
                        {t('settings.update.title')}
                      </div>
                      <p
                        data-testid="settings-update-status"
                        className="mt-0.5 text-[11.5px]"
                        style={{
                          color:
                            updateState?.status === 'error'
                              ? 'var(--vl-erro)'
                              : updateAvailable
                                ? 'var(--vl-accent-text)'
                                : 'var(--vl-text-muted)'
                        }}
                      >
                        {checkingUpdate
                          ? t('settings.update.checking')
                          : updateAvailable && updateState?.latestVersion
                            ? t('settings.update.available', {
                                latest: updateState.latestVersion,
                                current: displayVersion || '?'
                              })
                            : updateState?.status === 'up-to-date'
                              ? t('settings.update.upToDate', { version: displayVersion || '?' })
                              : updateState?.status === 'error' && updateState.error
                                ? updateState.error
                                : t('settings.update.current', { version: displayVersion || '?' })}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {updateAvailable && (
                        <button
                          type="button"
                          data-testid="settings-update-download-btn"
                          onClick={() => void onOpenUpdateDownload()}
                          className="inline-flex items-center gap-1 rounded-md bg-[var(--vl-accent)] px-2.5 py-1.5 text-xs font-medium text-[var(--vl-accent-fg)] transition hover:opacity-90"
                        >
                          <span>{t('settings.update.download')}</span>
                          <ArrowSquareOut size={13} />
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid="settings-update-check-btn"
                        disabled={checkingUpdate}
                        onClick={() => void onCheckForUpdates()}
                        className="rounded-md border border-[var(--vl-border)] bg-[var(--vl-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--vl-text)] transition hover:bg-[var(--vl-hover)] disabled:opacity-50"
                      >
                        {checkingUpdate
                          ? t('settings.update.checkingBtn')
                          : t('settings.update.checkNow')}
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-[var(--vl-text)]">
                        {t('settings.update.autoTitle')}
                      </div>
                      <p className="mt-0.5 text-[11.5px] text-[var(--vl-text-muted)]">
                        {t('settings.update.autoDesc')}
                      </p>
                    </div>
                    <SwitchToggle
                      checked={updateState?.autoCheck ?? true}
                      testId="settings-update-auto-toggle"
                      onChange={() => void onSetUpdateAutoCheck(!(updateState?.autoCheck ?? true))}
                    />
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'connection' && (
              <div className="space-y-6">
                <div>
                  <div className="text-xs font-medium text-[var(--vl-text)]">
                    {t('settings.idle.title')}
                  </div>
                  <p className="mt-1 mb-3 text-[11.5px] text-[var(--vl-text-muted)]">
                    {t('settings.idle.desc')}
                  </p>
                  <SegmentedPicker<IdleTimeoutMinutes>
                    colsClass="grid-cols-5"
                    value={idlePolicy.timeoutMinutes}
                    accentActive
                    options={IDLE_TIMEOUT_OPTIONS.map(({ value, labelKey }) => ({
                      id: value,
                      label: t(labelKey),
                      testId: `settings-idle-${value}`
                    }))}
                    onSelect={(timeoutMinutes) => onUpdateIdlePolicy({ timeoutMinutes })}
                  />
                </div>

                <div
                  className={`flex items-center justify-between gap-4 border-t border-[var(--vl-border-subtle)] pt-5 transition ${
                    idleEnabled ? '' : 'opacity-45'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-[var(--vl-text)]">
                      {t('settings.idle.tailTitle')}
                    </div>
                    <p className="mt-0.5 text-[11.5px] text-[var(--vl-text-muted)]">
                      {t('settings.idle.tailDesc')}
                    </p>
                  </div>
                  <SwitchToggle
                    checked={idlePolicy.disconnectDuringTail}
                    disabled={!idleEnabled}
                    testId="settings-idle-tail-toggle"
                    onChange={() =>
                      onUpdateIdlePolicy({ disconnectDuringTail: !idlePolicy.disconnectDuringTail })
                    }
                  />
                </div>
              </div>
            )}

            {activeTab === 'mcp' && (
              <McpSettingsPanel
                state={mcpState}
                onUpdateConfig={onUpdateMcpConfig}
                onRegenerateToken={onRegenerateMcpToken}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
