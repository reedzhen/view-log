import { useEffect, useMemo, useState } from 'react'
import {
  ArrowLeft,
  ArrowsClockwise,
  CaretRight,
  Copy,
  Eye,
  EyeSlash,
  WarningCircle
} from '@phosphor-icons/react'
import { DEFAULT_MCP_PORT, type McpConfigPatch, type McpRuntimeState } from '../../../shared/types'
import {
  buildMcpPromptText,
  formatLocalHms,
  MCP_TOOL_NAMES,
  type McpPromptName
} from '../../../shared/utils'
import { useCopyFeedback } from '../hooks/useCopyFeedback'
import { useI18n, type MessageKey } from '../i18n'
import { cleanIpcError } from '../utils/format'
import { CopyFeedbackButton, SegmentedPicker, SettingSwitchRow, SwitchToggle } from './SlideOverDrawer'

type McpSnippetFormat = 'json' | 'claude' | 'codex'
type McpScenarioId = 'daily' | 'topErrors' | 'trace' | 'regression'

interface McpScenarioCard {
  id: McpScenarioId
  promptName: McpPromptName
  titleKey: MessageKey
  badgeKey?: MessageKey
  descKey: MessageKey
}

const MCP_SCENARIOS: readonly McpScenarioCard[] = [
  {
    id: 'daily',
    promptName: 'daily_bug_triage',
    titleKey: 'settings.mcp.scenarioDailyTitle',
    badgeKey: 'settings.mcp.scenarioDailyBadge',
    descKey: 'settings.mcp.scenarioDailyDesc'
  },
  {
    id: 'topErrors',
    promptName: 'investigate_top_errors',
    titleKey: 'settings.mcp.scenarioTopErrorsTitle',
    descKey: 'settings.mcp.scenarioTopErrorsDesc'
  },
  {
    id: 'trace',
    promptName: 'trace_request',
    titleKey: 'settings.mcp.scenarioTraceTitle',
    descKey: 'settings.mcp.scenarioTraceDesc'
  },
  {
    id: 'regression',
    promptName: 'release_regression_check',
    titleKey: 'settings.mcp.scenarioRegressionTitle',
    descKey: 'settings.mcp.scenarioRegressionDesc'
  }
]

interface McpSettingsPanelProps {
  state: McpRuntimeState | null
  showToast: (kind: 'info' | 'error', text: string) => void
}

const FORMAT_HINT_KEYS: Record<McpSnippetFormat, MessageKey> = {
  json: 'settings.mcp.hintJson',
  claude: 'settings.mcp.hintClaude',
  codex: 'settings.mcp.hintCodex'
}

function buildClientSnippet(format: McpSnippetFormat, endpoint: string, token: string): string {
  if (format === 'claude') {
    return `claude mcp add --transport http viewlog \\\n  ${endpoint} \\\n  --header "Authorization: Bearer ${token}"`
  }
  if (format === 'codex') {
    return [
      '[mcp_servers.viewlog]',
      `url = ${JSON.stringify(endpoint)}`,
      '',
      '[mcp_servers.viewlog.http_headers]',
      `Authorization = ${JSON.stringify(`Bearer ${token}`)}`
    ].join('\n')
  }
  return [
    '{',
    '  "mcpServers": {',
    '    "viewlog": {',
    `      "url": ${JSON.stringify(endpoint)},`,
    `      "headers": { "Authorization": ${JSON.stringify(`Bearer ${token}`)} }`,
    '    }',
    '  }',
    '}'
  ].join('\n')
}

export function McpSettingsPanel({ state, showToast }: McpSettingsPanelProps): React.JSX.Element {
  const { locale, t } = useI18n()
  const onUpdateConfig = async (patch: McpConfigPatch): Promise<void> => {
    try {
      const next = await window.viewLog.updateMcpConfig(patch)
      if (next.error) showToast('error', next.error)
    } catch (err) {
      showToast('error', cleanIpcError(err))
    }
  }
  const onRegenerateToken = async (): Promise<void> => {
    try {
      await window.viewLog.regenerateMcpToken()
      showToast('info', t('settings.mcp.tokenRegenerated'))
    } catch (err) {
      showToast('error', cleanIpcError(err))
    }
  }
  const [portDraft, setPortDraft] = useState(String(state?.config.port ?? DEFAULT_MCP_PORT))
  const [tokenVisible, setTokenVisible] = useState(false)
  const [format, setFormat] = useState<McpSnippetFormat>('json')
  const [view, setView] = useState<'config' | 'activity'>('config')
  const { copiedKey, copy } = useCopyFeedback<'config' | McpScenarioId>(1600)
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
  const latestCall = recentCalls[0]

  const maskedToken = token ? `${token.slice(0, 11)}••••` : ''
  const previewSnippet = useMemo(
    () => buildClientSnippet(format, endpoint, tokenVisible ? token : maskedToken),
    [format, endpoint, token, maskedToken, tokenVisible]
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

  if (view === 'activity') {
    return (
      <div className="space-y-4">
        <button
          type="button"
          data-testid="settings-mcp-back-btn"
          onClick={() => setView('config')}
          className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
        >
          <ArrowLeft size={13} />
          <span>{t('settings.mcp.backToConfig')}</span>
        </button>

        <div className="space-y-2 border-t border-[var(--vl-border-subtle)] pt-3.5">
          <div>
            <div className="text-xs font-medium text-[var(--vl-text)]">
              {t('settings.mcp.scenariosTitle')}
            </div>
            <p className="mt-0.5 text-[11px] text-[var(--vl-text-muted)]">
              {t('settings.mcp.scenariosHint')}
            </p>
          </div>
          <div data-testid="mcp-scenario-list" className="space-y-2">
            {MCP_SCENARIOS.map((item) => (
              <div
                key={item.id}
                data-testid={`mcp-scenario-${item.id}`}
                className="flex items-start justify-between gap-3 rounded-lg border border-[var(--vl-border-subtle)] bg-[var(--vl-surface)] px-3 py-2.5"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-medium text-[var(--vl-text)]">
                      {t(item.titleKey)}
                    </span>
                    {item.badgeKey && (
                      <span
                        className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                        style={{
                          backgroundColor: 'var(--vl-accent-soft)',
                          color: 'var(--vl-accent-text)'
                        }}
                      >
                        {t(item.badgeKey)}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[11px] leading-[1.45] text-[var(--vl-text-muted)]">
                    {t(item.descKey)}
                  </p>
                </div>
                <CopyFeedbackButton
                  testId={`mcp-scenario-copy-${item.id}`}
                  copied={copiedKey === item.id}
                  icon={<Copy size={12} />}
                  checkSize={12}
                  label={t('settings.mcp.copyPrompt')}
                  copiedLabel={t('settings.mcp.copiedConfig')}
                  onClick={() => void copy(item.id, buildMcpPromptText(item.promptName, {}, locale))}
                  className="flex h-6 shrink-0 items-center gap-1 rounded-md border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2 text-[11px] text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
                />
              </div>
            ))}
          </div>
        </div>

        <div className="space-y-2 border-t border-[var(--vl-border-subtle)] pt-3.5">
          <div className="text-xs font-medium text-[var(--vl-text)]">
            {t('settings.mcp.auditTitle')}
          </div>
          {recentCalls.length === 0 ? (
            <div
              data-testid="mcp-audit-empty"
              className="rounded-lg border border-dashed border-[var(--vl-border-subtle)] py-5 text-center text-xs text-[var(--vl-text-dim)]"
            >
              {t('settings.mcp.auditEmpty')}
            </div>
          ) : (
            <div data-testid="mcp-audit-list" className="space-y-1.5">
              {recentCalls.slice(0, 8).map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--vl-border-subtle)] bg-[var(--vl-surface)] px-2.5 py-1.5 font-mono text-[11px]"
                >
                  <div className="flex min-w-0 items-center gap-2">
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

        <details
          data-testid="mcp-tools-details"
          className="border-t border-[var(--vl-border-subtle)] pt-3"
        >
          <summary className="cursor-pointer text-[11.5px] text-[var(--vl-text-muted)] transition select-none hover:text-[var(--vl-text)]">
            {t('settings.mcp.toolsTitle', { count: MCP_TOOL_NAMES.length })}
          </summary>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {MCP_TOOL_NAMES.map((name) => (
              <span
                key={name}
                className="rounded-md border border-[var(--vl-border-subtle)] bg-[var(--vl-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--vl-text-secondary)]"
              >
                {name}
              </span>
            ))}
          </div>
        </details>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-[var(--vl-text)]">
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
          <p className="mt-0.5 text-[11.5px] text-[var(--vl-text-muted)]">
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

      <div className={`space-y-3.5 transition-opacity ${enabled ? '' : 'opacity-55'}`}>
        <div className="space-y-2 border-t border-[var(--vl-border-subtle)] pt-3.5">
          <div className="flex items-center justify-between gap-2">
            <SegmentedPicker<McpSnippetFormat>
              value={format}
              buttonClassName="px-2.5 py-1 text-[11.5px]"
              options={[
                { id: 'json', label: t('settings.mcp.clientJson'), testId: 'settings-mcp-client-json' },
                { id: 'claude', label: 'Claude Code', testId: 'settings-mcp-client-claude' },
                { id: 'codex', label: 'Codex', testId: 'settings-mcp-client-codex' }
              ]}
              onSelect={setFormat}
            />

            <CopyFeedbackButton
              testId="settings-mcp-copy-config"
              copied={copiedKey === 'config'}
              icon={<Copy size={12} />}
              checkSize={12}
              label={t('settings.mcp.copyConfig')}
              copiedLabel={t('settings.mcp.copiedConfig')}
              onClick={() => void copy('config', buildClientSnippet(format, endpoint, token))}
              className="flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition hover:opacity-90"
              style={{ backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }}
            />
          </div>

          <p
            data-testid="settings-mcp-format-hint"
            className="text-[11px] text-[var(--vl-text-dim)]"
          >
            {t(FORMAT_HINT_KEYS[format])}
          </p>

          <pre
            data-testid="settings-mcp-snippet"
            className="rounded-lg border border-[var(--vl-border-subtle)] bg-[var(--vl-code-bg)] px-3 py-2 font-mono text-[11px] leading-[1.42] whitespace-pre-wrap break-all text-[var(--vl-text-secondary)] select-text"
          >
            {previewSnippet}
          </pre>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <div className="flex items-center gap-1.5">
              <label
                htmlFor="vl-mcp-port"
                className="text-[11.5px] text-[var(--vl-text-muted)]"
              >
                {t('settings.mcp.portLabel')}
              </label>
              <input
                id="vl-mcp-port"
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
                className="h-7 w-[72px] rounded-md border border-[var(--vl-border)] bg-[var(--vl-surface)] px-2 font-mono text-xs text-[var(--vl-text)] outline-none transition focus:border-[var(--vl-accent)] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
              />
              {portDirty && (
                <button
                  type="button"
                  disabled={busy}
                  data-testid="settings-mcp-apply-port"
                  onClick={() => void runAction(() => onUpdateConfig({ port: parsedDraftPort }))}
                  className="h-7 rounded-md px-2 text-xs font-medium transition hover:opacity-90 disabled:opacity-50"
                  style={{ backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }}
                >
                  {t('settings.mcp.applyPort')}
                </button>
              )}
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="settings-mcp-token-eye"
                onClick={() => setTokenVisible((v) => !v)}
                className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11.5px] text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
              >
                {tokenVisible ? <EyeSlash size={13} /> : <Eye size={13} />}
                <span>
                  {tokenVisible ? t('settings.mcp.hideToken') : t('settings.mcp.showToken')}
                </span>
              </button>
              <button
                type="button"
                disabled={busy}
                data-testid="settings-mcp-token-reset"
                onClick={() => void runAction(onRegenerateToken)}
                className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11.5px] text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)] disabled:opacity-50"
              >
                <ArrowsClockwise size={13} />
                <span>{t('settings.mcp.regenerateToken')}</span>
              </button>
            </div>
          </div>
        </div>

        <div className="space-y-2.5 border-t border-[var(--vl-border-subtle)] pt-3.5">
          <SettingSwitchRow
            title={t('settings.mcp.maskTitle')}
            description={t('settings.mcp.maskDesc')}
            checked={maskSensitive}
            disabled={busy}
            testId="settings-mcp-mask-toggle"
            onChange={() => void runAction(() => onUpdateConfig({ maskSensitive: !maskSensitive }))}
          />
          <SettingSwitchRow
            title={t('settings.mcp.wakeTitle')}
            description={t('settings.mcp.wakeDesc')}
            checked={allowWakeIdle}
            disabled={busy}
            testId="settings-mcp-wake-toggle"
            onChange={() =>
              void runAction(() => onUpdateConfig({ allowWakeIdleSession: !allowWakeIdle }))
            }
          />
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-[var(--vl-border-subtle)] pt-3">
          <div className="flex min-w-0 items-center gap-2 text-[11.5px] text-[var(--vl-text-muted)]">
            {latestCall ? (
              <>
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: latestCall.ok ? 'var(--vl-ctx)' : 'var(--vl-erro)' }}
                />
                <span className="truncate font-mono text-[11px] text-[var(--vl-text-secondary)]">
                  {latestCall.tool} · {latestCall.durationMs}ms
                </span>
                <span className="shrink-0 text-[var(--vl-text-dim)]">
                  {t('settings.mcp.footerRecent', { count: recentCalls.length })}
                </span>
              </>
            ) : (
              <span>{t('settings.mcp.footerEmpty')}</span>
            )}
          </div>

          <button
            type="button"
            data-testid="settings-mcp-activity-btn"
            onClick={() => setView('activity')}
            className={`inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11.5px] transition hover:bg-[var(--vl-hover)] ${
              latestCall
                ? 'text-[var(--vl-text-muted)] hover:text-[var(--vl-text)]'
                : 'font-medium text-[var(--vl-accent-text)]'
            }`}
          >
            <span>{t('settings.mcp.viewActivity')}</span>
            <CaretRight size={12} />
          </button>
        </div>
      </div>
    </div>
  )
}
