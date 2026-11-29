import { useEffect, useMemo, useState } from 'react'
import {
  ArrowsClockwise,
  CaretDown,
  CaretRight,
  Check,
  Copy,
  Eye,
  EyeSlash,
  ShieldCheck,
  WarningCircle
} from '@phosphor-icons/react'
import { DEFAULT_MCP_PORT, type McpConfigPatch, type McpRuntimeState } from '../../../shared/types'
import { MCP_TOOL_NAMES, formatLocalHms } from '../../../shared/utils'
import { useCopyFeedback } from '../hooks/useCopyFeedback'
import { useI18n } from '../i18n'
import { SwitchToggle } from './SlideOverDrawer'

type McpClientId = 'cursor' | 'claude' | 'antigravity' | 'generic'

interface McpSettingsPanelProps {
  state: McpRuntimeState | null
  onUpdateConfig: (patch: McpConfigPatch) => Promise<void>
  onRegenerateToken: () => Promise<void>
}

function buildClientSnippet(client: McpClientId, endpoint: string, token: string): string {
  if (client === 'claude') {
    return `claude mcp add --transport http viewlog \\\n  ${endpoint} \\\n  --header "Authorization: Bearer ${token}"`
  }
  return JSON.stringify(
    { mcpServers: { viewlog: { url: endpoint, headers: { Authorization: `Bearer ${token}` } } } },
    null,
    2
  )
}

export function McpSettingsPanel({
  state,
  onUpdateConfig,
  onRegenerateToken
}: McpSettingsPanelProps): React.JSX.Element {
  const { t } = useI18n()
  const [portDraft, setPortDraft] = useState(String(state?.config.port ?? DEFAULT_MCP_PORT))
  const [tokenVisible, setTokenVisible] = useState(false)
  const [activeClient, setActiveClient] = useState<McpClientId>('cursor')
  const { copiedKey, copy } = useCopyFeedback<'config'>(1600)
  const [toolsExpanded, setToolsExpanded] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (state?.config.port !== undefined) setPortDraft(String(state.config.port))
  }, [state?.config.port])

  const enabled = Boolean(state?.config.enabled)
  const running = Boolean(state?.running)
  const endpoint = state?.endpoint ?? `http://127.0.0.1:${state?.config.port ?? DEFAULT_MCP_PORT}/mcp`
  const token = state?.config.token ?? ''
  const maskSensitive = state?.config.maskSensitive ?? true
  const allowWakeIdle = state?.config.allowWakeIdleSession ?? false
  const recentCalls = state?.recentCalls ?? []

  const maskedToken = token ? `${token.slice(0, 11)}••••••••••••••••` : ''
  const previewSnippet = useMemo(
    () => buildClientSnippet(activeClient, endpoint, tokenVisible ? token : maskedToken),
    [activeClient, endpoint, token, maskedToken, tokenVisible]
  )

  const parsedDraftPort = Number(portDraft)
  const isValidPort =
    Number.isInteger(parsedDraftPort) && parsedDraftPort >= 1024 && parsedDraftPort <= 65535
  const portDirty = Boolean(state && isValidPort && parsedDraftPort !== state.config.port)

  const runAction = async (fn: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await fn()
    } finally {
      setBusy(false)
    }
  }

  const clientTabs: Array<{ id: McpClientId; label: string }> = [
    { id: 'cursor', label: 'Cursor' },
    { id: 'claude', label: 'Claude Code' },
    { id: 'antigravity', label: 'Antigravity' },
    { id: 'generic', label: t('settings.mcp.clientGeneric') }
  ]

  const securitySwitches = [
    {
      key: 'mask',
      title: t('settings.mcp.maskTitle'),
      desc: t('settings.mcp.maskDesc'),
      checked: maskSensitive,
      testId: 'settings-mcp-mask-toggle',
      withShield: true,
      onToggle: () => void runAction(() => onUpdateConfig({ maskSensitive: !maskSensitive }))
    },
    {
      key: 'wake',
      title: t('settings.mcp.wakeTitle'),
      desc: t('settings.mcp.wakeDesc'),
      checked: allowWakeIdle,
      testId: 'settings-mcp-wake-toggle',
      withShield: false,
      onToggle: () => void runAction(() => onUpdateConfig({ allowWakeIdleSession: !allowWakeIdle }))
    }
  ]

  return (
    <div className="space-y-3 pb-1">
      <div className="flex items-center justify-between gap-4 rounded-xl border border-[var(--vl-border)] bg-[var(--vl-elevated)] px-3.5 py-3 shadow-[var(--vl-elevated-shadow)]">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-[var(--vl-text)]">
              {t('settings.mcp.enableTitle')}
            </span>
            <span
              data-testid="mcp-status-badge"
              className="rounded px-1.5 py-0.5 font-mono text-[10.5px] font-medium"
              style={
                running
                  ? { backgroundColor: 'var(--vl-ctx-bg)', color: 'var(--vl-ctx)' }
                  : { backgroundColor: 'var(--vl-surface-2)', color: 'var(--vl-text-muted)' }
              }
            >
              {running
                ? t('settings.mcp.statusRunning', { endpoint: endpoint.replace(/^http:\/\//, '') })
                : t('settings.mcp.statusStopped')}
            </span>
          </div>
          <p className="mt-1 text-[11.5px] text-[var(--vl-text-muted)]">
            {t('settings.mcp.enableDesc')}
          </p>
        </div>

        <SwitchToggle
          checked={enabled}
          disabled={busy}
          testId="settings-mcp-enable-toggle"
          onChange={() => void runAction(() => onUpdateConfig({ enabled: !enabled }))}
        />
      </div>

      {state?.error && (
        <div
          data-testid="mcp-error-banner"
          className="flex items-center gap-2 rounded-lg border px-3 py-2 text-xs"
          style={{
            borderColor: 'var(--vl-erro)',
            backgroundColor: 'var(--vl-erro-bg)',
            color: 'var(--vl-erro)'
          }}
        >
          <WarningCircle size={14} weight="fill" className="shrink-0" />
          <span className="min-w-0 break-words">{state.error}</span>
        </div>
      )}

      <div className={`space-y-3 transition-opacity ${enabled ? '' : 'opacity-50'}`}>
        <div className="grid grid-cols-12 gap-2.5">
          <div className="col-span-4">
            <label className="mb-1 block text-[11px] text-[var(--vl-text-muted)]">
              {t('settings.mcp.portLabel')}
            </label>
            <div className="flex items-center gap-1.5">
              <input
                type="number"
                min={1024}
                max={65535}
                data-testid="settings-mcp-port-input"
                value={portDraft}
                onChange={(e) => setPortDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && portDirty) {
                    void runAction(() => onUpdateConfig({ port: parsedDraftPort }))
                  }
                }}
                className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-elevated)] px-2.5 font-mono text-xs text-[var(--vl-text)] shadow-[var(--vl-elevated-shadow)] outline-none transition focus:border-[var(--vl-accent)] focus:shadow-[0_0_0_3px_var(--vl-focus-ring)]"
              />
              {portDirty && (
                <button
                  type="button"
                  disabled={busy}
                  data-testid="settings-mcp-apply-port"
                  onClick={() => void runAction(() => onUpdateConfig({ port: parsedDraftPort }))}
                  className="h-8 shrink-0 rounded-lg px-2.5 text-xs font-medium transition hover:opacity-90 disabled:opacity-50"
                  style={{ backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }}
                >
                  {t('settings.mcp.applyPort')}
                </button>
              )}
            </div>
          </div>

          <div className="col-span-8">
            <label className="mb-1 block text-[11px] text-[var(--vl-text-muted)]">
              {t('settings.mcp.tokenLabel')}
            </label>
            <div className="flex items-center gap-1.5">
              <input
                type={tokenVisible ? 'text' : 'password'}
                readOnly
                data-testid="settings-mcp-token-input"
                value={token}
                className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-elevated)] px-2.5 font-mono text-xs text-[var(--vl-text)] shadow-[var(--vl-elevated-shadow)] outline-none"
              />
              <button
                type="button"
                data-testid="settings-mcp-token-eye"
                onClick={() => setTokenVisible((v) => !v)}
                title={tokenVisible ? t('settings.mcp.hideToken') : t('settings.mcp.showToken')}
                className="flex h-8 items-center gap-1 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-elevated)] px-2 text-xs text-[var(--vl-text-secondary)] shadow-[var(--vl-elevated-shadow)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
              >
                {tokenVisible ? <EyeSlash size={13} /> : <Eye size={13} />}
              </button>
              <button
                type="button"
                disabled={busy}
                data-testid="settings-mcp-token-reset"
                onClick={() => void runAction(onRegenerateToken)}
                title={t('settings.mcp.regenerateToken')}
                className="flex h-8 items-center gap-1 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-elevated)] px-2 text-xs text-[var(--vl-text-secondary)] shadow-[var(--vl-elevated-shadow)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)] disabled:opacity-50"
              >
                <ArrowsClockwise size={13} />
                <span>{t('settings.mcp.regenerateToken')}</span>
              </button>
            </div>
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex rounded-lg border border-[var(--vl-border)] bg-[var(--vl-surface)] p-0.5">
              {clientTabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  data-testid={`settings-mcp-client-${tab.id}`}
                  onClick={() => setActiveClient(tab.id)}
                  className={`rounded-md px-2.5 py-1 text-[11px] transition ${
                    activeClient === tab.id
                      ? 'bg-[var(--vl-elevated)] font-medium text-[var(--vl-text)] shadow-2xs'
                      : 'text-[var(--vl-text-muted)] hover:text-[var(--vl-text)]'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              data-testid="settings-mcp-copy-config"
              onClick={() => void copy('config', buildClientSnippet(activeClient, endpoint, token))}
              className="flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition hover:opacity-90"
              style={{ backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }}
            >
              {copiedKey === 'config' ? <Check size={12} weight="bold" /> : <Copy size={12} />}
              <span>
                {copiedKey === 'config' ? t('settings.mcp.copiedConfig') : t('settings.mcp.copyConfig')}
              </span>
            </button>
          </div>

          <pre
            data-testid="settings-mcp-snippet"
            className="max-h-[168px] overflow-x-auto overflow-y-auto rounded-xl border border-[var(--vl-border)] bg-[var(--vl-code-bg)] px-3 py-2 font-mono text-[11px] leading-[1.4] text-[var(--vl-text-secondary)] select-text"
          >
            {previewSnippet}
          </pre>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          {securitySwitches.map((sw) => (
            <div
              key={sw.key}
              className="flex items-center justify-between gap-3 rounded-xl border border-[var(--vl-border)] bg-[var(--vl-elevated)] px-3 py-2.5 shadow-[var(--vl-elevated-shadow)]"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1 text-xs font-medium text-[var(--vl-text)]">
                  {sw.withShield && (
                    <ShieldCheck size={13} style={{ color: 'var(--vl-ctx)' }} className="shrink-0" />
                  )}
                  <span className="truncate">{sw.title}</span>
                </div>
                <p className="mt-0.5 text-[10.5px] leading-snug text-[var(--vl-text-muted)]">
                  {sw.desc}
                </p>
              </div>
              <SwitchToggle
                checked={sw.checked}
                disabled={busy}
                testId={sw.testId}
                onChange={sw.onToggle}
              />
            </div>
          ))}
        </div>

        <div className="rounded-xl border border-[var(--vl-border)] bg-[var(--vl-surface)] p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11.5px] font-medium text-[var(--vl-text)]">
              {t('settings.mcp.auditTitle')}
            </span>
            <button
              type="button"
              onClick={() => setToolsExpanded((v) => !v)}
              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
            >
              {toolsExpanded ? <CaretDown size={11} /> : <CaretRight size={11} />}
              <span>{t('settings.mcp.toolsSummary')}</span>
            </button>
          </div>

          {toolsExpanded && (
            <div className="mt-2 flex flex-wrap gap-1.5 border-b border-[var(--vl-border-subtle)] pb-2.5">
              {MCP_TOOL_NAMES.map((name) => (
                <span
                  key={name}
                  className="rounded border border-[var(--vl-border-subtle)] bg-[var(--vl-bg)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--vl-text-secondary)]"
                >
                  {name}
                </span>
              ))}
            </div>
          )}

          {recentCalls.length === 0 ? (
            <div
              data-testid="mcp-audit-empty"
              className="mt-2 py-2 text-center text-[11px] text-[var(--vl-text-dim)]"
            >
              {t('settings.mcp.auditEmpty')}
            </div>
          ) : (
            <div data-testid="mcp-audit-list" className="mt-2 max-h-[116px] space-y-1 overflow-y-auto">
              {recentCalls.slice(0, 8).map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-2 rounded-md border border-[var(--vl-border-subtle)] bg-[var(--vl-bg)] px-2 py-1 font-mono text-[10.5px]"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: item.ok ? 'var(--vl-ctx)' : 'var(--vl-erro)' }}
                    />
                    <span className="shrink-0 text-[var(--vl-text-dim)]">
                      {formatLocalHms(new Date(item.timestamp))}
                    </span>
                    <span className="shrink-0 font-medium" style={{ color: 'var(--vl-accent-text)' }}>
                      {item.tool}
                    </span>
                    <span className="truncate text-[var(--vl-text-muted)]">{item.summary}</span>
                  </div>
                  <span className="shrink-0 tabular-nums text-[var(--vl-text-dim)]">
                    {item.durationMs}ms
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
