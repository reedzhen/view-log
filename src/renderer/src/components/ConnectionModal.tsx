import { useEffect, useRef, useState } from 'react'
import {
  Check,
  CheckCircle,
  Eye,
  EyeSlash,
  Key,
  ShieldWarning,
  WarningCircle,
  X
} from '@phosphor-icons/react'
import {
  isCancelledIpcError,
  type ConnectionMode,
  type ServerProfile,
  type SshConfigHostEntry,
  type TestConnectionResult
} from '../../../shared/types'
import { useAnimatedPresence } from '../hooks/useAnimatedPresence'
import { useI18n } from '../i18n'
import { cleanIpcError } from '../utils/format'
import {
  EMPTY_FORM,
  applySshConfigToForm,
  buildConnectInputFromForm,
  buildSaveProfileInputFromForm,
  profileToFormState,
  validateConnectionForm,
  type FormState,
  type RequiredField
} from './connection/formHelpers'
import { IdeMappingSection } from './connection/IdeMappingSection'
import { JumpHostSection } from './connection/JumpHostSection'
import { ProfileListSidebar } from './connection/ProfileListSidebar'

export type ConnectionModalIntent = 'new' | null

const INPUT_BASE_CLASS =
  'h-[34px] w-full rounded-lg border border-[var(--vl-border)] bg-[var(--vl-elevated)] px-3 text-xs text-[var(--vl-text)] shadow-[var(--vl-elevated-shadow)] placeholder:text-[var(--vl-text-dim)] transition focus:border-[var(--vl-accent)] focus:shadow-[0_0_0_3px_var(--vl-focus-ring)] focus:outline-none'
const MONO_INPUT_CLASS = `${INPUT_BASE_CLASS} font-mono placeholder:font-sans`

interface ConnectionModalProps {
  open: boolean
  profiles: ServerProfile[]
  activeProfileId?: string
  initialProfileId?: string | null
  initialIntent?: ConnectionModalIntent
  focusSection?: 'ide' | null
  onClose: () => void
  onProfilesChanged: () => Promise<void>
  onProfileSaved?: (saved: ServerProfile) => void
  onConnected: () => Promise<void>
}

export function ConnectionModal({
  open,
  profiles,
  activeProfileId,
  initialProfileId = null,
  initialIntent = null,
  focusSection = null,
  onClose,
  onProfilesChanged,
  onProfileSaved,
  onConnected
}: ConnectionModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const isWin = window.viewLog?.platform === 'win32'
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [showPassword, setShowPassword] = useState(false)
  const [showJumpPassword, setShowJumpPassword] = useState(false)
  const [jumpSectionOpen, setJumpSectionOpen] = useState(false)
  const [ideSectionOpen, setIdeSectionOpen] = useState(false)
  const ideSectionRef = useRef<HTMLDivElement | null>(null)
  const sshConfigMenuRef = useRef<HTMLDivElement | null>(null)
  const [sshConfigHosts, setSshConfigHosts] = useState<SshConfigHostEntry[]>([])
  const [sshConfigMenuOpen, setSshConfigMenuOpen] = useState(false)
  const [testing, setTesting] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testResult, setTestResult] = useState<TestConnectionResult | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [invalidFields, setInvalidFields] = useState<Partial<Record<RequiredField, boolean>>>({})
  const [trustedFingerprint, setTrustedFingerprint] = useState<string | undefined>(undefined)
  const { mounted, visible } = useAnimatedPresence(open, 220)

  const clearFieldError = (field: RequiredField): void => {
    setInvalidFields((prev) => (prev[field] ? { ...prev, [field]: false } : prev))
  }

  const resetTransientFeedback = (): void => {
    setSshConfigMenuOpen(false)
    setTestResult(null)
    setErrorMsg(null)
    setInvalidFields({})
    setTrustedFingerprint(undefined)
  }

  const selectProfile = (p: ServerProfile): void => {
    setForm(profileToFormState(p))
    setJumpSectionOpen(Boolean(p.jumpHost?.enabled))
    setIdeSectionOpen(Boolean(p.localProjectDir))
    resetTransientFeedback()
  }

  const startNew = (mode: ConnectionMode = 'ssh'): void => {
    setForm({ ...EMPTY_FORM, mode })
    setJumpSectionOpen(false)
    setIdeSectionOpen(false)
    resetTransientFeedback()
  }

  useEffect(() => {
    if (!open) return
    resetTransientFeedback()
    void window.viewLog
      .listSshConfigHosts?.()
      .then((list) => setSshConfigHosts(list ?? []))
      .catch(() => setSshConfigHosts([]))

    if (focusSection === 'ide') {
      const target = profiles.find((p) => p.id === activeProfileId) ?? profiles[0]
      if (target) selectProfile(target)
      setIdeSectionOpen(true)
      return
    }

    if (initialProfileId) {
      const target = profiles.find((p) => p.id === initialProfileId)
      if (target) {
        selectProfile(target)
        return
      }
    }

    if (initialIntent === 'new') {
      startNew('ssh')
      return
    }

    const formProfileMissing = Boolean(form.id && !profiles.some((p) => p.id === form.id))
    if (formProfileMissing || (profiles.length > 0 && !form.id && !form.name && !form.host)) {
      const target = profiles.find((p) => p.id === activeProfileId) ?? profiles[0]
      if (target) selectProfile(target)
      else startNew('ssh')
    }
  }, [open, focusSection, initialProfileId, initialIntent])

  useEffect(() => {
    if (!sshConfigMenuOpen) return
    const onDocMouseDown = (e: MouseEvent): void => {
      if (sshConfigMenuRef.current && !sshConfigMenuRef.current.contains(e.target as Node)) {
        setSshConfigMenuOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        setSshConfigMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocMouseDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [sshConfigMenuOpen])

  useEffect(() => {
    if (!mounted || !open || focusSection !== 'ide') return
    const timer = window.setTimeout(() => {
      ideSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
    }, 60)
    return () => window.clearTimeout(timer)
  }, [mounted, open, focusSection])

  if (!mounted) return null

  const applySshConfigHost = (entry: SshConfigHostEntry): void => {
    setForm((prev) => applySshConfigToForm(prev, entry))
    if (entry.resolvedJumpHost) setJumpSectionOpen(true)
    resetTransientFeedback()
  }

  const buildConnectInput = (overrideTrust?: string, saved?: ServerProfile) =>
    buildConnectInputFromForm(form, { overrideTrust, trustedFingerprint, saved })

  const validateForm = (action: 'test' | 'save' | 'connect'): boolean => {
    const res = validateConnectionForm(form, action, t)
    setInvalidFields(res.invalidFields)
    if (res.openJumpSection) setJumpSectionOpen(true)
    if (!res.valid && res.firstError) {
      setErrorMsg(res.firstError)
      return false
    }
    return true
  }

  const handleTest = async (overrideTrust?: string): Promise<void> => {
    setErrorMsg(null)
    setTestResult(null)
    if (!validateForm('test')) return
    setTesting(true)
    try {
      const res = await window.viewLog.testConnection(buildConnectInput(overrideTrust))
      setTestResult(res)
    } catch (err) {
      setErrorMsg(cleanIpcError(err))
    } finally {
      setTesting(false)
    }
  }

  const saveAndSyncForm = async (): Promise<ServerProfile> => {
    const saved = await window.viewLog.saveProfile(buildSaveProfileInputFromForm(form))
    setForm((prev) => ({
      ...prev,
      id: saved.id,
      name: saved.name,
      hasSavedPassword: saved.hasSavedPassword,
      jumpHasSavedPassword: Boolean(saved.jumpHost?.hasSavedPassword)
    }))
    await onProfilesChanged()
    return saved
  }

  const handleSaveProfile = async (): Promise<ServerProfile | null> => {
    setErrorMsg(null)
    if (!validateForm('save')) return null
    setSaving(true)
    try {
      const saved = await saveAndSyncForm()
      onProfileSaved?.(saved)
      return saved
    } catch (err) {
      setErrorMsg(cleanIpcError(err))
      return null
    } finally {
      setSaving(false)
    }
  }

  const handleConnect = async (overrideTrust?: string): Promise<void> => {
    setErrorMsg(null)
    if (!validateForm('connect')) return
    setConnecting(true)
    let saved: ServerProfile | undefined
    try {
      saved = await saveAndSyncForm()
      await window.viewLog.connect(buildConnectInput(overrideTrust, saved))
      await onConnected()
      onClose()
    } catch (err) {
      if (isCancelledIpcError(err)) return
      const msg = cleanIpcError(err)
      setErrorMsg(msg)
      if (
        msg.includes('主机指纹发生变化') ||
        msg.toLowerCase().includes('host key fingerprint changed')
      ) {
        setTestResult(await window.viewLog.testConnection(buildConnectInput(overrideTrust, saved)))
      }
    } finally {
      setConnecting(false)
    }
  }

  const handleDeleteProfile = async (id: string): Promise<void> => {
    await window.viewLog.deleteProfile(id)
    await onProfilesChanged()
    if (form.id === id) {
      startNew('ssh')
    }
  }

  const handlePickLocalDir = async (field: 'logDir' | 'localProjectDir'): Promise<void> => {
    const dir = await window.viewLog.selectLocalDirectory(
      field === 'logDir' ? t('conn.dialogSelectLogDir') : t('conn.dialogSelectProjectDir')
    )
    if (dir) {
      setForm((prev) => ({ ...prev, [field]: dir }))
      if (field === 'logDir') clearFieldError('logDir')
    }
  }

  const handlePickKeyFile = async (field: 'privateKeyPath' | 'jumpPrivateKeyPath'): Promise<void> => {
    const file = await window.viewLog.selectLocalFile(t('conn.dialogSelectKeyFile'))
    if (file) {
      setForm((prev) => ({ ...prev, [field]: file }))
    }
  }

  return (
    <div
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      className={`app-no-drag fixed inset-0 z-50 flex items-center justify-center p-4 transition-opacity duration-180 ${
        visible ? 'bg-black/45 opacity-100' : 'pointer-events-none bg-black/0 opacity-0'
      }`}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={form.id ? t('conn.editConnection') : t('conn.newConnection')}
        className={`app-no-drag vl-ease-spring flex h-[720px] max-h-[92vh] w-full max-w-[min(940px,calc(100vw-24px))] overflow-hidden rounded-2xl border border-[var(--vl-border)] bg-[var(--vl-bg)] shadow-2xl transition-all duration-180 ${
          visible ? 'translate-y-0 scale-100 opacity-100' : 'translate-y-2 scale-[0.98] opacity-0'
        }`}
      >
        <ProfileListSidebar
          profiles={profiles}
          selectedId={form.id}
          onNew={() => startNew('ssh')}
          onSelect={selectProfile}
          onDelete={(id) => void handleDeleteProfile(id)}
        />

        {/* Right form panel (Scheme A: crisp elevated controls on calm canvas) */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--vl-bg)]">
          <div className="flex shrink-0 items-center justify-between gap-3 px-7 pt-5 pb-4">
            <div className="flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-2">
              <h2 className="shrink-0 text-[15px] font-semibold tracking-tight text-[var(--vl-text)]">
                {form.id ? t('conn.editConnection') : t('conn.newConnection')}
              </h2>

              <div className="inline-grid shrink-0 grid-cols-2 gap-0.5 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-surface)] p-0.5">
                {(['ssh', 'local'] as const).map((mode) => {
                  const active = form.mode === mode
                  return (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => {
                        setForm((prev) => ({ ...prev, mode }))
                        resetTransientFeedback()
                      }}
                      className={`rounded-md px-3 py-1 text-[11.5px] transition ${
                        active
                          ? 'bg-[var(--vl-elevated)] font-medium text-[var(--vl-text)] shadow-[var(--vl-elevated-shadow)]'
                          : 'text-[var(--vl-text-muted)] hover:text-[var(--vl-text)]'
                      }`}
                    >
                      {mode === 'ssh' ? t('conn.modeSsh') : t('conn.modeLocal')}
                    </button>
                  )
                })}
              </div>

              {form.mode === 'ssh' && sshConfigHosts.length > 0 && (
                <div ref={sshConfigMenuRef} className="relative">
                  <button
                    type="button"
                    onClick={() => setSshConfigMenuOpen((v) => !v)}
                    className="flex h-[26px] items-center gap-1 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-elevated)] px-2.5 text-[11px] text-[var(--vl-text-muted)] shadow-[var(--vl-elevated-shadow)] transition hover:border-[var(--vl-accent)] hover:text-[var(--vl-text)]"
                  >
                    <span>{t('conn.importSshConfig')}</span>
                    <span className="font-mono text-[10px] opacity-65">
                      ({sshConfigHosts.length})
                    </span>
                  </button>

                  {sshConfigMenuOpen && (
                    <div className="absolute top-full left-0 z-30 mt-1.5 max-h-[220px] w-[290px] overflow-y-auto rounded-xl border border-[var(--vl-border)] bg-[var(--vl-elevated)] p-1 shadow-xl">
                      {sshConfigHosts.map((h) => (
                        <button
                          key={h.alias}
                          type="button"
                          onClick={() => applySshConfigHost(h)}
                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition hover:bg-[var(--vl-hover)]"
                        >
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-xs font-medium text-[var(--vl-text)]">
                              {h.alias}
                            </p>
                            <p className="truncate font-mono text-[10px] text-[var(--vl-text-dim)]">
                              {h.username}@{h.host}:{h.port}
                              {h.proxyJump ? ` · via ${h.proxyJump}` : ''}
                            </p>
                          </div>
                          {h.identityFile && (
                            <Key size={12} className="ml-2 shrink-0 text-[var(--vl-text-muted)]" />
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={onClose}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
            >
              <X size={15} />
            </button>
          </div>

          <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-7 pb-4">
            {form.mode === 'ssh' ? (
              <>
                <div className="grid grid-cols-12 gap-3">
                  <div className="col-span-4 space-y-1.5">
                    <label className="block text-xs text-[var(--vl-text-muted)]">
                      {t('conn.nameLabel')} <span style={{ color: 'var(--vl-erro)' }}>*</span>
                    </label>
                    <input
                      type="text"
                      value={form.name}
                      onChange={(e) => {
                        setForm((prev) => ({ ...prev, name: e.target.value }))
                        clearFieldError('name')
                      }}
                      placeholder={t('conn.namePlaceholderSsh')}
                      style={invalidFields.name ? { borderColor: 'var(--vl-erro)' } : undefined}
                      className={INPUT_BASE_CLASS}
                    />
                  </div>
                  <div className="col-span-6 space-y-1.5">
                    <label className="block text-xs text-[var(--vl-text-muted)]">
                      {t('conn.hostLabel')} <span style={{ color: 'var(--vl-erro)' }}>*</span>
                    </label>
                    <input
                      type="text"
                      value={form.host}
                      onChange={(e) => {
                        setForm((prev) => ({ ...prev, host: e.target.value }))
                        clearFieldError('host')
                      }}
                      placeholder="192.168.1.100"
                      style={invalidFields.host ? { borderColor: 'var(--vl-erro)' } : undefined}
                      className={MONO_INPUT_CLASS}
                    />
                  </div>
                  <div className="col-span-2 space-y-1.5">
                    <label className="block text-xs text-[var(--vl-text-muted)]">
                      {t('conn.portLabel')}
                    </label>
                    <input
                      type="number"
                      value={form.port}
                      onChange={(e) => setForm((prev) => ({ ...prev, port: e.target.value }))}
                      className={MONO_INPUT_CLASS}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-12 gap-3">
                  <div className="col-span-3 space-y-1.5">
                    <label className="block text-xs text-[var(--vl-text-muted)]">
                      {t('conn.usernameLabel')} <span style={{ color: 'var(--vl-erro)' }}>*</span>
                    </label>
                    <input
                      type="text"
                      value={form.username}
                      onChange={(e) => {
                        setForm((prev) => ({ ...prev, username: e.target.value }))
                        clearFieldError('username')
                      }}
                      placeholder="root"
                      style={invalidFields.username ? { borderColor: 'var(--vl-erro)' } : undefined}
                      className={MONO_INPUT_CLASS}
                    />
                  </div>

                  <div className="col-span-4 space-y-1.5">
                    <label className="block text-xs text-[var(--vl-text-muted)]">
                      {t('conn.authTypeLabel')}
                    </label>
                    <div className="grid h-[34px] grid-cols-2 gap-0.5 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-surface)] p-0.5">
                      {(['password', 'privateKey'] as const).map((auth) => {
                        const active = form.authType === auth
                        return (
                          <button
                            key={auth}
                            type="button"
                            onClick={() => setForm((prev) => ({ ...prev, authType: auth }))}
                            className={`flex items-center justify-center rounded-md text-xs transition ${
                              active
                                ? 'bg-[var(--vl-elevated)] font-medium text-[var(--vl-text)] shadow-[var(--vl-elevated-shadow)]'
                                : 'text-[var(--vl-text-muted)] hover:text-[var(--vl-text)]'
                            }`}
                          >
                            {auth === 'password' ? t('conn.authPassword') : t('conn.authPrivateKey')}
                          </button>
                        )
                      })}
                    </div>
                  </div>

                  <div className="col-span-5 space-y-1.5">
                    <label className="block text-xs text-[var(--vl-text-muted)]">
                      {form.authType === 'privateKey'
                        ? t('conn.passphraseLabel')
                        : t('conn.passwordLabel')}
                    </label>
                    <div className="relative">
                      <input
                        type={showPassword ? 'text' : 'password'}
                        value={form.password}
                        onChange={(e) => {
                          setForm((prev) => ({ ...prev, password: e.target.value }))
                          clearFieldError('password')
                        }}
                        placeholder={
                          form.authType === 'privateKey'
                            ? form.hasSavedPassword
                              ? t('conn.passphraseSavedPlaceholder')
                              : t('conn.passphraseEmptyPlaceholder')
                            : form.hasSavedPassword
                              ? t('conn.passwordSavedPlaceholder')
                              : t('conn.passwordPlaceholder')
                        }
                        style={
                          invalidFields.password ? { borderColor: 'var(--vl-erro)' } : undefined
                        }
                        className={`${MONO_INPUT_CLASS} pr-8`}
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((v) => !v)}
                        className="absolute top-1/2 right-2.5 -translate-y-1/2 text-[var(--vl-text-muted)] transition hover:text-[var(--vl-text)]"
                      >
                        {showPassword ? <EyeSlash size={14} /> : <Eye size={14} />}
                      </button>
                    </div>
                  </div>
                </div>

                {form.authType === 'privateKey' && (
                  <div className="space-y-1.5">
                    <label className="block text-xs text-[var(--vl-text-muted)]">
                      {t('conn.privateKeyPath')}
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={form.privateKeyPath}
                        onChange={(e) => {
                          setForm((prev) => ({ ...prev, privateKeyPath: e.target.value }))
                          clearFieldError('privateKeyPath')
                        }}
                        placeholder="~/.ssh/id_ed25519"
                        style={
                          invalidFields.privateKeyPath
                            ? { borderColor: 'var(--vl-erro)' }
                            : undefined
                        }
                        className={`${MONO_INPUT_CLASS} min-w-0 flex-1`}
                      />
                      <button
                        type="button"
                        onClick={() => void handlePickKeyFile('privateKeyPath')}
                        className="h-[34px] shrink-0 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-elevated)] px-3 text-xs text-[var(--vl-text-secondary)] shadow-[var(--vl-elevated-shadow)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
                      >
                        {t('conn.browse')}
                      </button>
                    </div>
                  </div>
                )}

                <label className="inline-flex cursor-pointer select-none items-center gap-2 py-0.5 text-xs text-[var(--vl-text-muted)] transition hover:text-[var(--vl-text)]">
                  <input
                    type="checkbox"
                    checked={form.rememberPassword}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, rememberPassword: e.target.checked }))
                    }
                    className="peer sr-only"
                  />
                  <span
                    className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px] border transition peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--vl-accent)]/40 ${
                      form.rememberPassword
                        ? 'border-[var(--vl-accent)] bg-[var(--vl-accent)] text-[var(--vl-accent-fg)]'
                        : 'border-[var(--vl-border)] bg-[var(--vl-elevated)] text-transparent shadow-[var(--vl-elevated-shadow)]'
                    }`}
                  >
                    <Check size={10} weight="bold" />
                  </span>
                  <span>
                    {form.authType === 'privateKey'
                      ? t('conn.rememberKeyOrJump')
                      : t('conn.rememberPassword')}
                  </span>
                </label>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="block text-xs text-[var(--vl-text-muted)]">
                      {t('conn.logDirLabel')} <span style={{ color: 'var(--vl-erro)' }}>*</span>
                    </label>
                    <span className="text-[11px] text-[var(--vl-text-dim)]">
                      {t('conn.logDirHintSsh')}
                    </span>
                  </div>
                  <input
                    type="text"
                    value={form.logDir}
                    onChange={(e) => {
                      setForm((prev) => ({ ...prev, logDir: e.target.value }))
                      clearFieldError('logDir')
                    }}
                    placeholder="/var/log/app"
                    style={invalidFields.logDir ? { borderColor: 'var(--vl-erro)' } : undefined}
                    className={MONO_INPUT_CLASS}
                  />
                </div>

                <JumpHostSection
                  fields={form}
                  open={jumpSectionOpen}
                  showPassword={showJumpPassword}
                  onToggleOpen={() => setJumpSectionOpen((v) => !v)}
                  onToggleShowPassword={() => setShowJumpPassword((v) => !v)}
                  onChange={(patch) => setForm((prev) => ({ ...prev, ...patch }))}
                  onBrowseKeyFile={() => void handlePickKeyFile('jumpPrivateKeyPath')}
                />
              </>
            ) : (
              <div className="grid grid-cols-12 gap-3">
                <div className="col-span-5 space-y-1.5">
                  <label className="block text-xs text-[var(--vl-text-muted)]">
                    {t('conn.nameLabel')} <span style={{ color: 'var(--vl-erro)' }}>*</span>
                  </label>
                  <input
                    type="text"
                    value={form.name}
                    onChange={(e) => {
                      setForm((prev) => ({ ...prev, name: e.target.value }))
                      clearFieldError('name')
                    }}
                    placeholder={t('conn.namePlaceholderLocal')}
                    style={invalidFields.name ? { borderColor: 'var(--vl-erro)' } : undefined}
                    className={INPUT_BASE_CLASS}
                  />
                </div>
                <div className="col-span-7 space-y-1.5">
                  <label className="block text-xs text-[var(--vl-text-muted)]">
                    {t('conn.logDirLabel')} <span style={{ color: 'var(--vl-erro)' }}>*</span>
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={form.logDir}
                      onChange={(e) => {
                        setForm((prev) => ({ ...prev, logDir: e.target.value }))
                        clearFieldError('logDir')
                      }}
                      placeholder={isWin ? 'C:\\logs\\app' : '/path/to/logs'}
                      style={invalidFields.logDir ? { borderColor: 'var(--vl-erro)' } : undefined}
                      className={`${MONO_INPUT_CLASS} min-w-0 flex-1`}
                    />
                    <button
                      type="button"
                      onClick={() => void handlePickLocalDir('logDir')}
                      className="h-[34px] shrink-0 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-elevated)] px-3 text-xs font-medium text-[var(--vl-text-secondary)] shadow-[var(--vl-elevated-shadow)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
                    >
                      {t('conn.browse')}
                    </button>
                  </div>
                </div>
              </div>
            )}

            <IdeMappingSection
              sectionRef={ideSectionRef}
              highlighted={focusSection === 'ide'}
              open={ideSectionOpen}
              localProjectDir={form.localProjectDir}
              preferredIde={form.preferredIde}
              customIdeUrl={form.customIdeUrl}
              onToggleOpen={() => setIdeSectionOpen((v) => !v)}
              onChangeProjectDir={(dir) => setForm((prev) => ({ ...prev, localProjectDir: dir }))}
              onChangePreferredIde={(ide) => setForm((prev) => ({ ...prev, preferredIde: ide }))}
              onChangeCustomIdeUrl={(url) => setForm((prev) => ({ ...prev, customIdeUrl: url }))}
              onBrowseProjectDir={() => void handlePickLocalDir('localProjectDir')}
            />

            {testResult && testResult.ok && (
              <div
                className="flex items-start gap-2 rounded-lg border p-2.5 text-xs"
                style={{
                  borderColor: 'var(--vl-ctx)',
                  backgroundColor: 'var(--vl-ctx-bg)',
                  color: 'var(--vl-ctx)'
                }}
              >
                <CheckCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
                <div>
                  <p className="font-medium">{testResult.message}</p>
                  {testResult.fingerprint && (
                    <p className="mt-0.5 font-mono text-[10.5px] opacity-80">
                      {testResult.fingerprint}
                    </p>
                  )}
                </div>
              </div>
            )}

            {testResult?.hostKeyMismatch && (
              <div
                className="space-y-2 rounded-lg border p-2.5 text-xs"
                style={{
                  borderColor: 'var(--vl-warn)',
                  backgroundColor: 'var(--vl-warn-bg)',
                  color: 'var(--vl-warn)'
                }}
              >
                <div className="flex items-start gap-2">
                  <ShieldWarning size={16} weight="fill" className="mt-0.5 shrink-0" />
                  <div className="space-y-0.5">
                    <p className="font-semibold">{t('conn.hostKeyChangedTitle')}</p>
                    <p className="font-mono text-[10.5px]">
                      {t('conn.hostKeyOld')}
                      {testResult.hostKeyMismatch.expectedFingerprint}
                    </p>
                    <p className="font-mono text-[10.5px]">
                      {t('conn.hostKeyNew')}
                      {testResult.hostKeyMismatch.actualFingerprint}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const fp = testResult.hostKeyMismatch!.actualFingerprint
                    setTrustedFingerprint(fp)
                    void handleTest(fp)
                  }}
                  className="rounded-md px-2.5 py-1 text-[11px] font-medium"
                  style={{ backgroundColor: 'var(--vl-warn)', color: '#1b1d24' }}
                >
                  {t('conn.trustNewFingerprint')}
                </button>
              </div>
            )}

            {((testResult && !testResult.ok && !testResult.hostKeyMismatch) || errorMsg) && (
              <div
                className="flex items-start gap-2 rounded-lg border p-2.5 text-xs"
                style={{
                  borderColor: 'var(--vl-erro)',
                  backgroundColor: 'var(--vl-erro-bg)',
                  color: 'var(--vl-erro)'
                }}
              >
                <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
                <p className="break-all">{errorMsg || testResult?.message}</p>
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-between border-t border-[var(--vl-border-subtle)] px-7 py-3.5">
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={testing || connecting}
                onClick={() => void handleTest()}
                className="flex h-8 items-center rounded-lg border border-[var(--vl-border)] bg-[var(--vl-elevated)] px-3.5 text-xs font-medium text-[var(--vl-text-secondary)] shadow-[var(--vl-elevated-shadow)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)] disabled:opacity-50"
              >
                {testing ? t('conn.testing') : t('conn.testConnection')}
              </button>
              <button
                type="button"
                disabled={saving || connecting}
                onClick={() => void handleSaveProfile()}
                className="flex h-8 items-center rounded-lg border border-[var(--vl-border)] bg-[var(--vl-elevated)] px-3.5 text-xs font-medium text-[var(--vl-text-secondary)] shadow-[var(--vl-elevated-shadow)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)] disabled:opacity-50"
              >
                {saving ? t('conn.saving') : t('conn.save')}
              </button>
            </div>

            <button
              type="button"
              disabled={connecting}
              onClick={() => void handleConnect()}
              className="flex h-8 items-center rounded-lg px-4 text-xs font-medium shadow-2xs transition hover:opacity-90 active:scale-[0.98] disabled:opacity-50"
              style={{ backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }}
            >
              {connecting ? t('conn.connecting') : t('conn.connect')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
