import type { Locale } from './locale'
import { CANCELLED_CLOSED_MSG, CANCELLED_SUPERSEDED_MSG } from './utils'

export type { Locale }

export type LogLevel = 'ERRO' | 'WARN' | 'INFO' | 'DEBU' | 'HTTP' | 'RAW'

export type FileCategory = 'error' | 'access' | 'service' | 'other'

export type ConnectionMode = 'ssh' | 'local'

export type AuthType = 'password' | 'privateKey'

export type IdeType =
  | 'vscode'
  | 'goland'
  | 'idea'
  | 'pycharm'
  | 'phpstorm'
  | 'zed'
  | 'system'
  | 'custom'

export const DEFAULT_IDE: IdeType = 'vscode'

const VALID_IDE_TYPES: ReadonlySet<string> = new Set<IdeType>([
  'vscode',
  'goland',
  'idea',
  'pycharm',
  'phpstorm',
  'zed',
  'system',
  'custom'
])

export function normalizeIdeType(raw: unknown): IdeType | undefined {
  return typeof raw === 'string' && VALID_IDE_TYPES.has(raw) ? (raw as IdeType) : undefined
}

export type ThemeMode = 'system' | 'light' | 'dark'

export type IdleTimeoutMinutes = 0 | 5 | 15 | 30 | 60

export type DefaultDateRange = '7d' | '30d' | 'all'

export interface IdleDisconnectPolicy {
  /** Auto-disconnect SSH after N minutes of inactivity; 0 disables auto-disconnect. */
  timeoutMinutes: IdleTimeoutMinutes
  /** When true (default), active live tail is also stopped and disconnected on idle timeout. */
  disconnectDuringTail: boolean
}

const VALID_IDLE_TIMEOUTS: ReadonlySet<IdleTimeoutMinutes> = new Set<IdleTimeoutMinutes>([
  0, 5, 15, 30, 60
])

export const DEFAULT_IDLE_POLICY: IdleDisconnectPolicy = {
  timeoutMinutes: 15,
  disconnectDuringTail: true
}

export function normalizeIdlePolicy(
  patch: Partial<IdleDisconnectPolicy> | null | undefined,
  base: IdleDisconnectPolicy = DEFAULT_IDLE_POLICY
): IdleDisconnectPolicy {
  if (!patch) return { ...base }
  const timeoutMinutes =
    patch.timeoutMinutes !== undefined && VALID_IDLE_TIMEOUTS.has(patch.timeoutMinutes)
      ? patch.timeoutMinutes
      : base.timeoutMinutes
  const disconnectDuringTail =
    typeof patch.disconnectDuringTail === 'boolean'
      ? patch.disconnectDuringTail
      : base.disconnectDuringTail
  return { timeoutMinutes, disconnectDuringTail }
}

export type ThemeId =
  | 'absolutely'
  | 'ayu'
  | 'dracula'
  | 'github'
  | 'linear'
  | 'lobster'
  | 'material'
  | 'notion'
  | 'oscurange'
  | 'raycast'
  | 'vercel'
  | 'xcode'

interface JumpHostProfile {
  enabled: boolean
  host: string
  port: number
  username: string
  authType: AuthType
  privateKeyPath?: string
  hasSavedPassword?: boolean
}

interface JumpHostConnectInput {
  enabled: boolean
  host: string
  port: number
  username: string
  authType: AuthType
  privateKeyPath?: string
  password?: string
  useSavedPassword?: boolean
}

export interface SshConfigHostEntry {
  alias: string
  host: string
  port: number
  username: string
  identityFile?: string
  proxyJump?: string
  resolvedJumpHost?: {
    host: string
    port: number
    username: string
    identityFile?: string
  }
}

export interface OpenInIdeRequest {
  codeLocation: string
}

export interface OpenInIdeResult {
  ok: boolean
  message: string
  filePath?: string
  url?: string
}

export interface SentinelNotifyRequest {
  title: string
  body: string
  entryId?: string
}

export const MAX_LOG_DIRS = 10

/** Trim and deduplicate a single or multi-directory list while preserving input order. */
export function normalizeLogDirsInput(raw: string | readonly string[] | undefined): string[] {
  if (!raw) return []
  const items = typeof raw === 'string' ? [raw] : raw
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

/** Compact single-line summary for UI chrome (single dir verbatim; multi dir as "first +N"). */
export function formatLogDirsSummary(dirs: readonly string[] | undefined): string {
  if (!dirs || dirs.length === 0) return ''
  return dirs.length === 1 ? dirs[0] : `${dirs[0]} +${dirs.length - 1}`
}

export interface ServerProfile {
  id: string
  name: string
  mode: ConnectionMode
  host: string
  port: number
  username: string
  authType: AuthType
  privateKeyPath?: string
  jumpHost?: JumpHostProfile
  logDirs: string[]
  localProjectDir?: string
  preferredIde?: IdeType
  customIdeUrl?: string
  rememberPassword: boolean
  hasSavedPassword: boolean
  createdAt: string
  updatedAt: string
  lastConnectedAt?: string
}

export interface ProfileSaveInput {
  id?: string
  name: string
  mode: ConnectionMode
  host: string
  port: number
  username: string
  authType?: AuthType
  privateKeyPath?: string
  password?: string
  jumpHost?: JumpHostConnectInput
  logDirs: string[]
  localProjectDir?: string
  preferredIde?: IdeType
  customIdeUrl?: string
  rememberPassword: boolean
}

export interface ConnectInput {
  profileId?: string
  profileName?: string
  mode: ConnectionMode
  /** Ephemeral drag-and-drop / quick inspect session (not persisted to profiles). */
  temporary?: boolean
  host: string
  port: number
  username: string
  authType?: AuthType
  privateKeyPath?: string
  password?: string
  jumpHost?: JumpHostConnectInput
  logDirs: string[]
  localProjectDir?: string
  preferredIde?: IdeType
  customIdeUrl?: string
  useSavedPassword?: boolean
  trustHostFingerprint?: string
}

export interface TestConnectionResult {
  ok: boolean
  message: string
  fileCount?: number
  fingerprint?: string
  hostKeyMismatch?: {
    hostKey: string
    expectedFingerprint: string
    actualFingerprint: string
  }
}

export interface ConnectionStatus {
  connected: boolean
  /** True when opened transiently (e.g. Drag & Drop single file/folder). */
  temporary?: boolean
  /** True when remote SSH socket was closed due to inactivity while keeping the workspace logs readable. */
  idleDisconnected?: boolean
  sessionId?: string
  mode?: ConnectionMode
  profileId?: string
  label?: string
  host?: string
  port?: number
  username?: string
  logDirs?: string[]
  localProjectDir?: string
  preferredIde?: IdeType
  customIdeUrl?: string
}

export interface LogFileItem {
  relativePath: string
  directory: string
  name: string
  date: string
  category: FileCategory
  size: number
  isGzip: boolean
}

export interface DateGroup {
  date: string
  files: LogFileItem[]
}

export interface HttpErrorMeta {
  statusCode: number
  method: string
  path: string
  clientIp?: string
  bizCode?: string
  bizMessage?: string
}

export interface LogEntry {
  id: string
  sourceFile: string
  startLine: number
  endLine: number
  timestamp: string
  displayTime: string
  level: LogLevel
  traceId?: string
  ctx?: string
  message: string
  http?: HttpErrorMeta
  isJson?: boolean
  multilineBody?: string[]
  rawHeader: string
  stackLines?: string[]
  matchedLines?: number[]
}

export interface ChunkRequest {
  file: string
  offset?: number
  limitBytes?: number
  fromEnd?: boolean
  /** Optional 1-based startLine of the immediately following chunk, enabling O(chunk) line numbering on backward pagination. */
  knownEndLine?: number
  /** Optional 1-based startLine of this chunk when paginating forward, avoiding O(offset) line recount. */
  knownStartLine?: number
  /** Skip O(offset) prefix newline count when jumping deep into oversized files. */
  skipLineCount?: boolean
}

export interface ChunkResponse {
  entries: LogEntry[]
  startOffset: number
  endOffset: number
  hasMoreBefore: boolean
  hasMoreAfter: boolean
  startLine: number
  /** Exact 1-based physical last line consumed by this chunk (`0` in approximate mode or empty file). */
  endLine: number
  approximateLineNumbers?: boolean
}

export type TimeJumpStatus = 'matched' | 'before_start' | 'after_end' | 'no_timestamps'

export interface TimeJumpRequest {
  file: string
  /** Target time of day in seconds (`0..86399`). */
  targetSeconds: number
  limitBytes?: number
}

export interface TimeJumpResponse extends ChunkResponse {
  status: TimeJumpStatus
  focusEntryId?: string
  fileTimeSpan?: { start: string; end: string }
}

export type AnalyzeSampleMode = 'head' | 'tail'

export interface SearchRequest {
  file: string
  query: string
  /** Additional literal AND terms (non-regex mode); all must appear in the matched entry. */
  extraTerms?: string[]
  excludeTerms?: string[]
  isRegex?: boolean
  caseSensitive?: boolean
  levels?: LogLevel[]
  sortOrder?: 'asc' | 'desc'
  maxMatches?: number
  sampleFrom?: AnalyzeSampleMode
}

export interface SearchResponse {
  entries: LogEntry[]
  totalHits: number
  truncated: boolean
  durationMs: number
  engine: 'rg' | 'grep' | 'local'
}

export interface TraceSearchRequest {
  traceId: string
  files: string[]
}

export interface TraceSearchResponse {
  traceId: string
  entries: LogEntry[]
  searchedFiles: number
  durationMs: number
}

export type GlobalSearchDays = 1 | 3 | 7

export type GlobalSearchTruncatedReason =
  | 'max_matches'
  | 'max_files'
  | 'per_file'
  | 'budget'
  | 'cancelled'

export interface GlobalSearchRequest {
  searchId: string
  query: string
  /** Additional literal AND terms (non-regex mode); all must appear in the matched entry. */
  extraTerms?: string[]
  excludeTerms?: string[]
  isRegex?: boolean
  caseSensitive?: boolean
  levels?: LogLevel[]
  /** Values other than 1 / 3 fall back to 7 in the main process. */
  days?: number
  directory?: string
  includeGzip?: boolean
}

export interface GlobalSearchFileSummary {
  file: string
  hits: number
  truncated: boolean
  sampledTail?: boolean
}

export interface GlobalSearchProgress {
  searchId: string
  scannedFiles: number
  totalFiles: number
  currentFile: string
  totalHits: number
}

export interface GlobalSearchResponse {
  searchId: string
  entries: LogEntry[]
  fileSummaries: GlobalSearchFileSummary[]
  days: GlobalSearchDays
  dateFrom?: string
  dateTo?: string
  candidateFiles: number
  scannedFiles: number
  skippedFiles: number
  totalHits: number
  truncatedReason?: GlobalSearchTruncatedReason
  durationMs: number
  engine: 'rg' | 'grep' | 'local'
}

export const MAX_CONTEXT_SIDE_LINES = 200

export interface ContextRequest {
  file: string
  line: number
  /** Lines to read above / below `line` (default 30, at most `MAX_CONTEXT_SIDE_LINES` each). */
  before?: number
  after?: number
}

export interface ContextResponse {
  file: string
  entries: LogEntry[]
  focusLine: number
  startLine: number
  endLine: number
}

export interface TailStartRequest {
  file: string
  initialLines?: number
}

export interface TailEvent {
  type: 'entries' | 'status' | 'error'
  tailId: string
  file: string
  entries?: LogEntry[]
  status?: 'started' | 'stopped'
  error?: string
}

export interface AnalyzeFileRequest {
  file: string
  maxEntries?: number
  sampleFrom?: AnalyzeSampleMode
  locale?: Locale
}

export interface IssueCluster {
  id: string
  level: 'ERRO' | 'WARN'
  count: number
  title: string
  detail?: string
  httpEndpoint?: string
  bizCode?: string
  codeLocation?: string
  firstSeen: string
  lastSeen: string
  affectedCtx: string[]
  searchKeyword: string
  sampleEntry: LogEntry
  /** Occurrences per hour of day (24 slots); entries without a parsable time are not counted. */
  hourly: number[]
}

export interface FileIssueReport {
  file: string
  totalIssues: number
  errorCount: number
  warnCount: number
  clusterCount: number
  truncated: boolean
  sampleFrom: AnalyzeSampleMode
  durationMs: number
  clusters: IssueCluster[]
}

export interface DebugBriefCodeSnippet {
  codeLocation: string
  relativePath: string
  filePath: string
  targetLine: number
  startLine: number
  endLine: number
  language: string
  code: string
}

export type BuildDebugBriefRequest =
  | {
      kind: 'issue-cluster'
      file: string
      cluster: IssueCluster
      includeContext?: boolean
      maskSensitive?: boolean
      locale?: Locale
    }
  | {
      kind: 'trace'
      traceId: string
      date: string
      entries: LogEntry[]
      maskSensitive?: boolean
      locale?: Locale
    }

export interface BuildDebugBriefResult {
  markdown: string
  masked: boolean
  snippetCount: number
  hasLocalProjectDir: boolean
  contextIncluded: boolean
  truncated: boolean
}

export interface McpConfig {
  enabled: boolean
  port: number
  token: string
  maskSensitive: boolean
  allowWakeIdleSession: boolean
  rateLimitEnabled: boolean
  maxOutputChars: number
}

export type McpConfigPatch = Partial<
  Pick<
    McpConfig,
    'enabled' | 'port' | 'maskSensitive' | 'allowWakeIdleSession' | 'rateLimitEnabled' | 'maxOutputChars'
  >
>

export interface McpAuditEntry {
  id: string
  timestamp: number
  tool: string
  ok: boolean
  durationMs: number
  summary: string
}

export interface McpRuntimeState {
  config: McpConfig
  running: boolean
  endpoint: string
  error?: string
  totalCalls: number
  recentCalls: McpAuditEntry[]
}

export const DEFAULT_MCP_PORT = 17820
export const DEFAULT_MCP_MAX_OUTPUT_CHARS = 24000
export const DEFAULT_MCP_RATE_LIMIT_PER_MIN = 20
export const DEFAULT_MCP_MAX_QUEUED_CALLS = 3

export function normalizeMcpPort(port: unknown, fallback = DEFAULT_MCP_PORT): number {
  const num = Number(port)
  if (!Number.isInteger(num) || num < 1024 || num > 65535) {
    return fallback
  }
  return num
}

export function profileNeedsPasswordPrompt(profile: ServerProfile): boolean {
  if (profile.mode !== 'ssh') return false
  if (profile.authType !== 'privateKey' && !profile.hasSavedPassword) return true
  if (
    profile.jumpHost?.enabled &&
    profile.jumpHost.authType !== 'privateKey' &&
    !profile.jumpHost.hasSavedPassword
  ) {
    return true
  }
  return false
}

export function matchesProfileQuery(profile: ServerProfile, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return true
  return (
    profile.name.toLowerCase().includes(q) ||
    profile.logDirs.some((d) => d.toLowerCase().includes(q)) ||
    profile.host.toLowerCase().includes(q) ||
    profile.username.toLowerCase().includes(q)
  )
}

export function isCancelledIpcError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.includes(CANCELLED_SUPERSEDED_MSG) || raw.includes(CANCELLED_CLOSED_MSG)
}

export type UpdateCheckStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'up-to-date'
  | 'error'

export type UpdateInstallMode = 'auto' | 'installer' | 'manual'

export interface AppUpdateState {
  currentVersion: string
  autoCheck: boolean
  installMode: UpdateInstallMode
  status: UpdateCheckStatus
  latestVersion?: string
  releaseNotes?: string
  dismissedVersion?: string
  downloadProgress?: number
  downloadedBytes?: number
  totalBytes?: number
  error?: string
}

export const APP_WEBSITE_URL = 'https://viewlog.reedzhen.workers.dev'

export const IPC_CHANNELS = {
  PROFILES_LIST: 'profiles:list',
  PROFILES_SAVE: 'profiles:save',
  PROFILES_DELETE: 'profiles:delete',
  CONN_TEST: 'connection:test',
  CONN_CONNECT: 'connection:connect',
  CONN_RECONNECT: 'connection:reconnect',
  CONN_DISCONNECT: 'connection:disconnect',
  CONN_STATUS: 'connection:status',
  CONN_STATUS_CHANGE: 'connection:statusChange',
  CONN_SET_IDLE_POLICY: 'connection:setIdlePolicy',
  CONN_TOUCH_ACTIVITY: 'connection:touchActivity',
  DIALOG_SELECT_DIR: 'dialog:selectDir',
  DIALOG_SELECT_FILE: 'dialog:selectFile',
  SSH_LIST_CONFIG_HOSTS: 'ssh:listConfigHosts',
  IDE_OPEN_LOCATION: 'ide:openLocation',
  NOTIFY_SENTINEL: 'notify:sentinel',
  SENTINEL_FOCUS_ENTRY: 'sentinel:focusEntry',
  FILES_LIST: 'files:list',
  LOGS_CHUNK: 'logs:chunk',
  LOGS_JUMP_TIME: 'logs:jumpTime',
  LOGS_SEARCH: 'logs:search',
  LOGS_GLOBAL_SEARCH: 'logs:globalSearch',
  LOGS_GLOBAL_SEARCH_CANCEL: 'logs:globalSearchCancel',
  LOGS_GLOBAL_SEARCH_PROGRESS: 'logs:globalSearchProgress',
  LOGS_TRACE: 'logs:trace',
  LOGS_CONTEXT: 'logs:context',
  LOGS_ANALYZE: 'logs:analyze',
  TAIL_START: 'tail:start',
  TAIL_STOP: 'tail:stop',
  TAIL_EVENT: 'tail:event',
  WINDOW_IS_FULLSCREEN: 'window:isFullScreen',
  WINDOW_FULLSCREEN_CHANGE: 'window:fullScreenChange',
  WINDOW_SYNC_TITLEBAR_OVERLAY: 'window:syncTitleBarOverlay',
  APP_SET_LOCALE: 'app:setLocale',
  APP_OPEN_WEBSITE: 'app:openWebsite',
  UPDATE_GET_STATE: 'update:getState',
  UPDATE_CHECK: 'update:check',
  UPDATE_SET_AUTO_CHECK: 'update:setAutoCheck',
  UPDATE_DISMISS: 'update:dismiss',
  UPDATE_DOWNLOAD: 'update:download',
  UPDATE_CANCEL_DOWNLOAD: 'update:cancelDownload',
  UPDATE_INSTALL: 'update:install',
  UPDATE_OPEN_DOWNLOAD: 'update:openDownload',
  UPDATE_STATE_CHANGE: 'update:stateChange',
  AI_BUILD_BRIEF: 'ai:buildBrief',
  MCP_GET_STATE: 'mcp:getState',
  MCP_UPDATE_CONFIG: 'mcp:updateConfig',
  MCP_REGENERATE_TOKEN: 'mcp:regenerateToken',
  MCP_STATE_CHANGE: 'mcp:stateChange'
} as const
