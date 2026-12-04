import { useEffect, useMemo, useState } from 'react'
import {
  ArrowLeft,
  ArrowsClockwise,
  CaretDown,
  CaretRight,
  Check,
  Copy,
  Eye,
  EyeSlash,
  WarningCircle
} from '@phosphor-icons/react'
import {
  DEFAULT_MCP_PORT,
  DEFAULT_MCP_RATE_LIMIT_PER_MIN,
  type McpConfigPatch,
  type McpRuntimeState
} from '../../../shared/types'
import {
  buildMcpPromptText,
  buildMcpSetupPrompt,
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

interface McpScenarioItem {
  id: McpScenarioId
  promptName: McpPromptName
  titleKey: MessageKey
  badgeKey?: MessageKey
  descKey: MessageKey
}

const MCP_SCENARIOS: readonly McpScenarioItem[] = [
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

function StepBadge({
  step,
  done,
  current
}: {
  step: number
  done: boolean
  current?: boolean
}): React.JSX.Element {
  return (
    <div
      className="relative z-10 mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-[11px] font-semibold transition-colors"
      style={
        done
          ? {
              backgroundColor: 'var(--vl-ctx-bg)',
              borderColor: 'color-mix(in srgb, var(--vl-ctx) 45%, transparent)',
              color: 'var(--vl-ctx)'
            }
          : current
            ? {
                backgroundColor: 'var(--vl-accent-soft)',
                borderColor: 'var(--vl-accent)',
                color: 'var(--vl-accent-text)'
              }
            : {
                backgroundColor: 'var(--vl-surface-2)',
                borderColor: 'var(--vl-border)',
                color: 'var(--vl-text-muted)'
              }
      }
    >
      {done ? <Check size={12} weight="bold" /> : step}
    </div>
  )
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
  const [previewPromptOpen, setPreviewPromptOpen] = useState(false)
  const [copiedSetupOnce, setCopiedSetupOnce] = useState(false)
  const { copiedKey, copy } = useCopyFeedback<'setup' | 'config' | McpScenarioId>(1800)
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
  const rateLimitEnabled = state?.config.rateLimitEnabled ?? true
  const recentCalls = state?.recentCalls ?? []
  const latestCall = recentCalls[0]
  const step1Done = enabled && running
  const hasOkCall = recentCalls.some((c) => c.ok)
  const hasQueryCall = recentCalls.some((c) => c.ok && c.tool !== 'viewlog_get_status')

  useEffect(() => {
    setCopiedSetupOnce(false)
  }, [enabled, running, endpoint, token])

  const maskedToken = token ? `${token.slice(0, 11)}••••` : ''
  const previewSetupPrompt = useMemo(
    () => buildMcpSetupPrompt(endpoint, maskedToken, locale),
    [endpoint, maskedToken, locale]
  )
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

  const handleCopySetupPrompt = (): void => {
    if (!step1Done) return
    setCopiedSetupOnce(true)
    void copy('setup', buildMcpSetupPrompt(endpoint, token, locale))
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
              {t('settings.mcp.auditTitle')}
            </div>
            <p className="mt-0.5 text-[11px] text-[var(--vl-text-muted)]">
              {t('settings.mcp.auditHint')}
            </p>
          </div>
          {recentCalls.length === 0 ? (
            <div
              data-testid="mcp-audit-empty"
              className="rounded-lg border border-dashed border-[var(--vl-border-subtle)] py-6 text-center text-xs text-[var(--vl-text-dim)]"
            >
              {t('settings.mcp.auditEmpty')}
            </div>
          ) : (
            <div data-testid="mcp-audit-list" className="space-y-1.5">
              {recentCalls.slice(0, 10).map((item) => (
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
                    <span
                      className="truncate"
                      style={{ color: item.ok ? 'var(--vl-text-muted)' : 'var(--vl-erro)' }}
                    >
                      {item.summary}
                    </span>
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

  const step2Done = step1Done && (copiedSetupOnce || hasOkCall)
  const step3Done = step1Done && hasQueryCall
  const endpointHost = endpoint.replace(/^http:\/\//, '').replace(/\/mcp$/, '')

  return (
    <div className="flex flex-col pb-1">
      {state?.error && (
        <div
          data-testid="mcp-error-banner"
          className="mb-4 flex items-center gap-2 rounded-lg border px-3 py-2 text-xs"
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

      {/* 3-Step Guided Setup Flow */}
      <div className="space-y-6 pt-1">
        {/* Step 1: Enable local read-only server */}
        <div className="relative flex items-center gap-3.5">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-7 -bottom-6 left-[11.5px] w-px bg-[var(--vl-border-subtle)]"
          />
          <StepBadge step={1} done={step1Done} current={!step1Done} />
          <div className="flex min-w-0 flex-1 items-center justify-between gap-4">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="text-[13px] font-semibold text-[var(--vl-text)]">
                {t('settings.mcp.step1Title')}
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
                  ? t('settings.mcp.statusRunning', { endpoint: endpointHost })
                  : t('settings.mcp.statusStopped')}
              </span>
            </div>
            <SwitchToggle
              checked={enabled}
              disabled={busy}
              testId="settings-mcp-enable-toggle"
              onChange={() => void runAction(() => onUpdateConfig({ enabled: !enabled }))}
            />
          </div>
        </div>

        {/* Step 2: Copy setup prompt for AI agent */}
        <div className={`relative flex gap-3.5 transition-opacity ${step1Done ? '' : 'opacity-50'}`}>
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-7 -bottom-6 left-[11.5px] w-px bg-[var(--vl-border-subtle)]"
          />
          <StepBadge step={2} done={step2Done} current={step1Done && !step2Done} />
          <div className="min-w-0 flex-1">
            <div className="pt-0.5 text-[13px] font-semibold text-[var(--vl-text)]">
              {t('settings.mcp.step2Title')}
            </div>

            <div className="mt-3 space-y-2.5 rounded-xl border border-[var(--vl-border-subtle)] bg-[var(--vl-surface)] px-4 py-3.5">
              <div className="flex items-center justify-between gap-3">
                <span className="min-w-0 text-[12px] leading-relaxed text-[var(--vl-text-secondary)]">
                  {t('settings.mcp.setupCardDesc')}
                </span>
                <button
                  type="button"
                  disabled={!step1Done}
                  data-testid="settings-mcp-copy-setup-prompt"
                  onClick={handleCopySetupPrompt}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-3.5 text-xs font-medium transition hover:opacity-90 active:scale-[0.985] disabled:cursor-not-allowed disabled:opacity-45"
                  style={{ backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }}
                >
                  {copiedKey === 'setup' ? <Check size={13} weight="bold" /> : <Copy size={13} />}
                  <span>
                    {copiedKey === 'setup'
                      ? t('settings.mcp.copiedSetupPrompt')
                      : t('settings.mcp.copySetupPrompt')}
                  </span>
                </button>
              </div>

              <div>
                <button
                  type="button"
                  data-testid="settings-mcp-preview-prompt-btn"
                  onClick={() => setPreviewPromptOpen((v) => !v)}
                  className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
                >
                  {previewPromptOpen ? <CaretDown size={11} /> : <CaretRight size={11} />}
                  <span>
                    {previewPromptOpen
                      ? t('settings.mcp.hidePreviewPrompt')
                      : t('settings.mcp.previewPrompt')}
                  </span>
                </button>
              </div>

              {previewPromptOpen && (
                <pre
                  data-testid="settings-mcp-setup-prompt-preview"
                  className="rounded-lg border border-[var(--vl-border-subtle)] bg-[var(--vl-code-bg)] px-3 py-2.5 font-sans text-[11px] leading-[1.55] whitespace-pre-wrap text-[var(--vl-text-secondary)] select-text"
                >
                  {previewSetupPrompt}
                </pre>
              )}
            </div>
          </div>
        </div>

        {/* Step 3: Ask AI with quick prompt templates */}
        <div className={`relative flex gap-3.5 transition-opacity ${step1Done ? '' : 'opacity-50'}`}>
          <StepBadge step={3} done={step3Done} current={step1Done && step2Done && !step3Done} />
          <div className="min-w-0 flex-1">
            <div className="pt-0.5 text-[13px] font-semibold text-[var(--vl-text)]">
              {t('settings.mcp.step3Title')}
            </div>
            <div data-testid="mcp-scenario-list" className="mt-3 grid grid-cols-2 gap-2.5">
              {MCP_SCENARIOS.map((item) => {
                const copied = copiedKey === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    title={t(item.descKey)}
                    data-testid={`mcp-scenario-copy-${item.id}`}
                    onClick={() =>
                      void copy(item.id, buildMcpPromptText(item.promptName, {}, locale))
                    }
                    className="group flex items-center justify-between gap-1.5 rounded-lg border border-[var(--vl-border-subtle)] bg-[var(--vl-surface)] px-2.5 py-2.5 text-left transition hover:border-[var(--vl-accent)] hover:bg-[var(--vl-hover)]"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                      <span className="text-[12px] font-medium text-[var(--vl-text)]">
                        {t(item.titleKey)}
                      </span>
                      {item.badgeKey && (
                        <span
                          className="shrink-0 rounded px-1 py-0.5 text-[9.5px] leading-none font-medium"
                          style={{
                            backgroundColor: 'var(--vl-accent-soft)',
                            color: 'var(--vl-accent-text)'
                          }}
                        >
                          {t(item.badgeKey)}
                        </span>
                      )}
                    </div>
                    <span
                      className="shrink-0 text-[var(--vl-text-dim)] transition group-hover:text-[var(--vl-text)]"
                      style={copied ? { color: 'var(--vl-ctx)' } : undefined}
                    >
                      {copied ? <Check size={13} weight="bold" /> : <Copy size={13} />}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Collapsed Advanced & Safety Sections */}
      <div className="mt-7 space-y-1">
        <details
          data-testid="settings-mcp-manual-fold"
          className="group border-t border-[var(--vl-border-subtle)]"
        >
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-3 text-xs text-[var(--vl-text-muted)] transition select-none hover:text-[var(--vl-text)] [&::-webkit-details-marker]:hidden">
            <span className="inline-flex items-center gap-1.5">
              <CaretRight
                size={12}
                className="transition-transform duration-150 group-open:rotate-90"
              />
              <span>{t('settings.mcp.manualFoldTitle')}</span>
            </span>
            <span className="font-mono text-[11px] text-[var(--vl-text-dim)]">
              :{state?.config.port ?? DEFAULT_MCP_PORT}
            </span>
          </summary>

          <div className="space-y-2.5 pt-1 pb-3">
            <div className="flex items-center justify-between gap-2">
              <SegmentedPicker<McpSnippetFormat>
                value={format}
                buttonClassName="px-2.5 py-1 text-[11.5px]"
                options={[
                  {
                    id: 'json',
                    label: t('settings.mcp.clientJson'),
                    testId: 'settings-mcp-client-json'
                  },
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
                className="flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-[var(--vl-border)] bg-[var(--vl-surface)] px-2.5 text-xs font-medium text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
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
              className="rounded-lg border border-[var(--vl-border-subtle)] bg-[var(--vl-code-bg)] px-3 py-2 font-mono text-[11px] leading-[1.45] whitespace-pre-wrap break-all text-[var(--vl-text-secondary)] select-text"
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
        </details>

        <details
          data-testid="settings-mcp-security-fold"
          className="group border-t border-[var(--vl-border-subtle)]"
        >
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-3 text-xs text-[var(--vl-text-muted)] transition select-none hover:text-[var(--vl-text)] [&::-webkit-details-marker]:hidden">
            <span className="inline-flex items-center gap-1.5">
              <CaretRight
                size={12}
                className="transition-transform duration-150 group-open:rotate-90"
              />
              <span>{t('settings.mcp.securityFoldTitle')}</span>
            </span>
            <span className="text-[11px] text-[var(--vl-text-dim)]">
              {maskSensitive
                ? t('settings.mcp.securitySummaryMasked')
                : t('settings.mcp.securitySummaryUnmasked')}{' '}
              ·{' '}
              {rateLimitEnabled
                ? t('settings.mcp.securitySummaryRateOn', { limit: DEFAULT_MCP_RATE_LIMIT_PER_MIN })
                : t('settings.mcp.securitySummaryRateOff')}
            </span>
          </summary>

          <div className="space-y-3 pt-1.5 pb-3">
            <SettingSwitchRow
              title={t('settings.mcp.rateLimitTitle', { limit: DEFAULT_MCP_RATE_LIMIT_PER_MIN })}
              description={t('settings.mcp.rateLimitDesc')}
              checked={rateLimitEnabled}
              disabled={busy}
              testId="settings-mcp-rate-limit-toggle"
              onChange={() =>
                void runAction(() => onUpdateConfig({ rateLimitEnabled: !rateLimitEnabled }))
              }
            />
            <SettingSwitchRow
              title={t('settings.mcp.maskTitle')}
              description={t('settings.mcp.maskDesc')}
              checked={maskSensitive}
              disabled={busy}
              testId="settings-mcp-mask-toggle"
              onChange={() =>
                void runAction(() => onUpdateConfig({ maskSensitive: !maskSensitive }))
              }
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
        </details>

        <div className="flex items-center justify-between gap-3 border-t border-[var(--vl-border-subtle)] pt-3.5">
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
            className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11.5px] font-medium text-[var(--vl-accent-text)] transition hover:bg-[var(--vl-hover)]"
          >
            <span>{t('settings.mcp.viewActivity')}</span>
            <CaretRight size={12} />
          </button>
        </div>
      </div>
    </div>
  )
}
