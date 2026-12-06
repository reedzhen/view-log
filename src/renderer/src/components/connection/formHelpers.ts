import {
  DEFAULT_IDE,
  normalizeLogDirsInput,
  type AuthType,
  type ConnectInput,
  type ConnectionMode,
  type IdeType,
  type ProfileSaveInput,
  type ServerProfile,
  type SshConfigHostEntry
} from '../../../../shared/types'
import type { MessageKey } from '../../i18n/zh-CN'

export interface JumpHostFields {
  jumpEnabled: boolean
  jumpHost: string
  jumpPort: string
  jumpUsername: string
  jumpAuthType: AuthType
  jumpPrivateKeyPath: string
  jumpPassword: string
  jumpHasSavedPassword: boolean
}

export const FORM_INPUT_CLASS =
  'h-[34px] w-full rounded-lg border border-[var(--vl-border)] bg-[var(--vl-elevated)] px-3 text-xs text-[var(--vl-text)] shadow-[var(--vl-elevated-shadow)] placeholder:text-[var(--vl-text-dim)] transition focus:border-[var(--vl-accent)] focus:shadow-[0_0_0_3px_var(--vl-focus-ring)] focus:outline-none'
export const FORM_MONO_INPUT_CLASS = `${FORM_INPUT_CLASS} font-mono placeholder:font-sans`
export const COMPACT_MONO_INPUT_CLASS =
  'h-8 rounded-lg border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2.5 font-mono text-xs text-[var(--vl-text)] placeholder:font-sans placeholder:text-[var(--vl-text-dim)] transition focus:border-[var(--vl-accent)] focus:shadow-[0_0_0_3px_var(--vl-focus-ring)] focus:outline-none'

export interface FormState extends JumpHostFields {
  id?: string
  name: string
  mode: ConnectionMode
  host: string
  port: string
  username: string
  authType: AuthType
  privateKeyPath: string
  password: string
  logDirs: string[]
  localProjectDir: string
  preferredIde: IdeType
  customIdeUrl: string
  rememberPassword: boolean
  hasSavedPassword: boolean
}

export type RequiredField = 'name' | 'host' | 'username' | 'password' | 'privateKeyPath'

export const EMPTY_FORM: FormState = {
  name: '',
  mode: 'ssh',
  host: '',
  port: '22',
  username: 'root',
  authType: 'password',
  privateKeyPath: '~/.ssh/id_ed25519',
  password: '',
  jumpEnabled: false,
  jumpHost: '',
  jumpPort: '22',
  jumpUsername: 'root',
  jumpAuthType: 'privateKey',
  jumpPrivateKeyPath: '~/.ssh/id_ed25519',
  jumpPassword: '',
  jumpHasSavedPassword: false,
  logDirs: [''],
  localProjectDir: '',
  preferredIde: DEFAULT_IDE,
  customIdeUrl: '',
  rememberPassword: true,
  hasSavedPassword: false
}

export function profileToFormState(p: ServerProfile): FormState {
  return {
    id: p.id,
    name: p.name,
    mode: p.mode,
    host: p.host,
    port: String(p.port || 22),
    username: p.username,
    authType: p.authType ?? 'password',
    privateKeyPath: p.privateKeyPath ?? '~/.ssh/id_ed25519',
    password: '',
    jumpEnabled: Boolean(p.jumpHost?.enabled),
    jumpHost: p.jumpHost?.host ?? '',
    jumpPort: String(p.jumpHost?.port || 22),
    jumpUsername: p.jumpHost?.username ?? 'root',
    jumpAuthType: p.jumpHost?.authType ?? 'privateKey',
    jumpPrivateKeyPath: p.jumpHost?.privateKeyPath ?? '~/.ssh/id_ed25519',
    jumpPassword: '',
    jumpHasSavedPassword: Boolean(p.jumpHost?.hasSavedPassword),
    logDirs: p.logDirs.length > 0 ? [...p.logDirs] : [''],
    localProjectDir: p.localProjectDir ?? '',
    preferredIde: p.preferredIde ?? DEFAULT_IDE,
    customIdeUrl: p.customIdeUrl ?? '',
    rememberPassword: p.rememberPassword,
    hasSavedPassword: p.hasSavedPassword
  }
}

export function applySshConfigToForm(prev: FormState, entry: SshConfigHostEntry): FormState {
  const hasJump = Boolean(entry.resolvedJumpHost)
  return {
    ...prev,
    mode: 'ssh',
    name: prev.name.trim() ? prev.name : entry.alias,
    host: entry.host,
    port: String(entry.port || 22),
    username: entry.username || 'root',
    authType: entry.identityFile ? 'privateKey' : prev.authType,
    privateKeyPath: entry.identityFile || prev.privateKeyPath || '~/.ssh/id_ed25519',
    jumpEnabled: hasJump,
    jumpHost: entry.resolvedJumpHost?.host ?? '',
    jumpPort: String(entry.resolvedJumpHost?.port || 22),
    jumpUsername: entry.resolvedJumpHost?.username ?? 'root',
    jumpAuthType: 'privateKey',
    jumpPrivateKeyPath: entry.resolvedJumpHost?.identityFile || '~/.ssh/id_ed25519',
    jumpPassword: '',
    jumpHasSavedPassword: false
  }
}

function buildJumpHostInput(
  form: FormState,
  overrideUseSaved?: boolean
): ConnectInput['jumpHost'] {
  if (form.mode !== 'ssh' || !form.jumpEnabled) return undefined
  return {
    enabled: true,
    host: form.jumpHost.trim(),
    port: Number(form.jumpPort) || 22,
    username: form.jumpUsername.trim(),
    authType: form.jumpAuthType,
    privateKeyPath:
      form.jumpAuthType === 'privateKey' ? form.jumpPrivateKeyPath.trim() : undefined,
    password: form.jumpPassword || undefined,
    useSavedPassword: overrideUseSaved ?? (form.jumpHasSavedPassword && !form.jumpPassword)
  }
}

export function buildConnectInputFromForm(
  form: FormState,
  opts?: { overrideTrust?: string; trustedFingerprint?: string; saved?: ServerProfile }
): ConnectInput {
  const saved = opts?.saved
  return {
    profileId: saved?.id ?? form.id,
    profileName: saved?.name ?? form.name.trim(),
    mode: form.mode,
    host: form.host.trim(),
    port: Number(form.port) || 22,
    username: form.username.trim(),
    authType: form.authType,
    privateKeyPath: form.authType === 'privateKey' ? form.privateKeyPath.trim() : undefined,
    password: form.password || undefined,
    jumpHost: buildJumpHostInput(
      form,
      saved ? !form.jumpPassword && Boolean(saved.jumpHost?.hasSavedPassword) : undefined
    ),
    logDirs: normalizeLogDirsInput(form.logDirs),
    localProjectDir: form.localProjectDir.trim() || undefined,
    preferredIde: form.preferredIde,
    customIdeUrl: form.preferredIde === 'custom' ? form.customIdeUrl.trim() || undefined : undefined,
    useSavedPassword: saved
      ? !form.password && saved.hasSavedPassword
      : form.hasSavedPassword && !form.password,
    trustHostFingerprint: opts?.overrideTrust ?? opts?.trustedFingerprint
  }
}

export function profileToConnectInput(profile: ServerProfile): ConnectInput {
  return buildConnectInputFromForm(profileToFormState(profile))
}

export function buildSaveProfileInputFromForm(form: FormState): ProfileSaveInput {
  const base = buildConnectInputFromForm(form)
  return {
    id: form.id,
    name: form.name.trim(),
    mode: base.mode,
    host: base.host,
    port: base.port,
    username: base.username,
    authType: base.authType,
    privateKeyPath: base.privateKeyPath,
    password: base.password,
    jumpHost: base.jumpHost,
    logDirs: base.logDirs,
    localProjectDir: base.localProjectDir,
    preferredIde: base.preferredIde,
    customIdeUrl: base.customIdeUrl,
    rememberPassword: form.rememberPassword
  }
}

export function validateConnectionForm(
  form: FormState,
  action: 'test' | 'save' | 'connect',
  t: (key: MessageKey) => string
): {
  valid: boolean
  invalidFields: Partial<Record<RequiredField, boolean>>
  invalidLogDirIndices: number[]
  firstError: string | null
  openJumpSection: boolean
} {
  const invalidFields: Partial<Record<RequiredField, boolean>> = {}
  const invalidLogDirIndices: number[] = []
  let firstError: string | null = null
  let openJumpSection = false

  const mark = (field: RequiredField, msg: string): void => {
    invalidFields[field] = true
    if (!firstError) firstError = msg
  }

  if (action !== 'test' && !form.name.trim()) {
    mark('name', t('conn.nameRequired'))
  }
  const trimmedEntries = form.logDirs.map((dir, idx) => ({ dir: dir.trim(), idx }))
  const nonEmptyEntries = trimmedEntries.filter((item) => item.dir.length > 0)

  if (form.mode === 'ssh') {
    if (!form.host.trim()) mark('host', t('conn.hostRequired'))
    if (!form.username.trim()) mark('username', t('conn.usernameRequired'))
    if (action !== 'save') {
      if (form.authType === 'password' && !form.password && !form.hasSavedPassword) {
        mark('password', t('conn.passwordRequired'))
      } else if (form.authType === 'privateKey' && !form.privateKeyPath.trim()) {
        mark('privateKeyPath', t('conn.privateKeyRequired'))
      }
    }
    if (nonEmptyEntries.length === 0) {
      if (!firstError) firstError = t('conn.logDirRequiredSsh')
      invalidLogDirIndices.push(0)
    } else {
      for (const item of nonEmptyEntries) {
        if (!item.dir.startsWith('/')) {
          if (!firstError) firstError = t('conn.logDirAbsoluteSsh')
          invalidLogDirIndices.push(item.idx)
        }
      }
    }

    if (action !== 'save' && form.jumpEnabled) {
      if (!form.jumpHost.trim()) {
        if (!firstError) firstError = t('conn.jumpHostRequired')
        openJumpSection = true
      } else if (!form.jumpUsername.trim()) {
        if (!firstError) firstError = t('conn.jumpUsernameRequired')
        openJumpSection = true
      } else if (
        form.jumpAuthType === 'password' &&
        !form.jumpPassword &&
        !form.jumpHasSavedPassword
      ) {
        if (!firstError) firstError = t('conn.jumpPasswordRequired')
        openJumpSection = true
      } else if (form.jumpAuthType === 'privateKey' && !form.jumpPrivateKeyPath.trim()) {
        if (!firstError) firstError = t('conn.jumpKeyRequired')
        openJumpSection = true
      }
    }
  } else if (nonEmptyEntries.length === 0) {
    if (!firstError) firstError = t('conn.logDirRequiredLocal')
    invalidLogDirIndices.push(0)
  }

  return {
    valid: firstError === null,
    invalidFields,
    invalidLogDirIndices,
    firstError,
    openJumpSection
  }
}
