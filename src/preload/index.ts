import { contextBridge, ipcRenderer, webUtils } from 'electron'
import {
  IPC_CHANNELS,
  type AnalyzeFileRequest,
  type AppUpdateState,
  type BuildDebugBriefRequest,
  type BuildDebugBriefResult,
  type ChunkRequest,
  type ChunkResponse,
  type ConnectInput,
  type ConnectionStatus,
  type ContextRequest,
  type ContextResponse,
  type DateGroup,
  type FileIssueReport,
  type GlobalSearchProgress,
  type GlobalSearchRequest,
  type GlobalSearchResponse,
  type IdleDisconnectPolicy,
  type Locale,
  type McpConfigPatch,
  type McpRuntimeState,
  type OpenInIdeRequest,
  type OpenInIdeResult,
  type ProfileSaveInput,
  type SearchRequest,
  type SearchResponse,
  type SentinelNotifyRequest,
  type ServerProfile,
  type SshConfigHostEntry,
  type TailEvent,
  type TailStartRequest,
  type TestConnectionResult,
  type TimeJumpRequest,
  type TimeJumpResponse,
  type TraceSearchRequest,
  type TraceSearchResponse
} from '../shared/types'

export interface ViewLogApi {
  platform: string
  listProfiles: () => Promise<ServerProfile[]>
  saveProfile: (input: ProfileSaveInput) => Promise<ServerProfile>
  deleteProfile: (profileId: string) => Promise<boolean>
  testConnection: (input: ConnectInput) => Promise<TestConnectionResult>
  connect: (input: ConnectInput) => Promise<ConnectionStatus>
  reconnect: () => Promise<ConnectionStatus>
  disconnect: () => Promise<{ ok: boolean }>
  getConnectionStatus: () => Promise<ConnectionStatus>
  onConnectionStatusChange: (listener: (status: ConnectionStatus) => void) => () => void
  setIdlePolicy: (policy: Partial<IdleDisconnectPolicy>) => Promise<IdleDisconnectPolicy>
  touchActivity: () => Promise<{ ok: boolean }>
  selectLocalDirectory: (title?: string) => Promise<string | null>
  selectLocalFile: (title?: string) => Promise<string | null>
  listSshConfigHosts: () => Promise<SshConfigHostEntry[]>
  openInIde: (req: OpenInIdeRequest) => Promise<OpenInIdeResult>
  notifySentinel: (req: SentinelNotifyRequest) => Promise<{ ok: boolean }>
  onSentinelFocusEntry: (listener: (entryId: string) => void) => () => void
  listFiles: () => Promise<DateGroup[]>
  readChunk: (req: ChunkRequest) => Promise<ChunkResponse>
  jumpToTime: (req: TimeJumpRequest) => Promise<TimeJumpResponse>
  searchLogs: (req: SearchRequest) => Promise<SearchResponse>
  globalSearch: (req: GlobalSearchRequest) => Promise<GlobalSearchResponse>
  cancelGlobalSearch: () => Promise<void>
  onGlobalSearchProgress: (listener: (progress: GlobalSearchProgress) => void) => () => void
  traceSearch: (req: TraceSearchRequest) => Promise<TraceSearchResponse>
  readContext: (req: ContextRequest) => Promise<ContextResponse>
  analyzeFile: (req: AnalyzeFileRequest) => Promise<FileIssueReport>
  startTail: (req: TailStartRequest) => Promise<{ tailId: string }>
  stopTail: () => Promise<{ ok: boolean }>
  onTailEvent: (listener: (event: TailEvent) => void) => () => void
  isFullScreen: () => Promise<boolean>
  onFullScreenChange: (listener: (isFullScreen: boolean) => void) => () => void
  syncTitleBarOverlay: (opts: { color: string; symbolColor: string }) => Promise<{ ok: boolean }>
  setLocale: (locale: Locale) => Promise<{ ok: boolean }>
  openWebsite: () => Promise<{ ok: boolean }>
  getUpdateState: () => Promise<AppUpdateState>
  checkForUpdates: () => Promise<AppUpdateState>
  setUpdateAutoCheck: (enabled: boolean) => Promise<AppUpdateState>
  dismissUpdateVersion: (version?: string) => Promise<AppUpdateState>
  downloadUpdate: () => Promise<AppUpdateState>
  cancelUpdateDownload: () => Promise<AppUpdateState>
  installUpdate: () => Promise<{ ok: boolean }>
  openUpdateDownload: () => Promise<{ ok: boolean }>
  onUpdateStateChange: (listener: (state: AppUpdateState) => void) => () => void
  buildDebugBrief: (req: BuildDebugBriefRequest) => Promise<BuildDebugBriefResult>
  getMcpState: () => Promise<McpRuntimeState>
  updateMcpConfig: (patch: McpConfigPatch) => Promise<McpRuntimeState>
  regenerateMcpToken: () => Promise<McpRuntimeState>
  onMcpStateChange: (listener: (state: McpRuntimeState) => void) => () => void
  getPathForDroppedFile: (file: File) => string
}

function subscribeChannel<T>(channel: string, listener: (payload: T) => void): () => void {
  const wrapped = (_event: Electron.IpcRendererEvent, payload: T): void => {
    listener(payload)
  }
  ipcRenderer.on(channel, wrapped)
  return () => {
    ipcRenderer.removeListener(channel, wrapped)
  }
}

const api: ViewLogApi = {
  platform: process.platform,
  listProfiles: () => ipcRenderer.invoke(IPC_CHANNELS.PROFILES_LIST),
  saveProfile: (input) => ipcRenderer.invoke(IPC_CHANNELS.PROFILES_SAVE, input),
  deleteProfile: (profileId) => ipcRenderer.invoke(IPC_CHANNELS.PROFILES_DELETE, profileId),
  testConnection: (input) => ipcRenderer.invoke(IPC_CHANNELS.CONN_TEST, input),
  connect: (input) => ipcRenderer.invoke(IPC_CHANNELS.CONN_CONNECT, input),
  reconnect: () => ipcRenderer.invoke(IPC_CHANNELS.CONN_RECONNECT),
  disconnect: () => ipcRenderer.invoke(IPC_CHANNELS.CONN_DISCONNECT),
  getConnectionStatus: () => ipcRenderer.invoke(IPC_CHANNELS.CONN_STATUS),
  onConnectionStatusChange: (listener) =>
    subscribeChannel(IPC_CHANNELS.CONN_STATUS_CHANGE, listener),
  setIdlePolicy: (policy) => ipcRenderer.invoke(IPC_CHANNELS.CONN_SET_IDLE_POLICY, policy),
  touchActivity: () => ipcRenderer.invoke(IPC_CHANNELS.CONN_TOUCH_ACTIVITY),
  selectLocalDirectory: (title) => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SELECT_DIR, title),
  selectLocalFile: (title) => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SELECT_FILE, title),
  listSshConfigHosts: () => ipcRenderer.invoke(IPC_CHANNELS.SSH_LIST_CONFIG_HOSTS),
  openInIde: (req) => ipcRenderer.invoke(IPC_CHANNELS.IDE_OPEN_LOCATION, req),
  notifySentinel: (req) => ipcRenderer.invoke(IPC_CHANNELS.NOTIFY_SENTINEL, req),
  onSentinelFocusEntry: (listener) => subscribeChannel(IPC_CHANNELS.SENTINEL_FOCUS_ENTRY, listener),
  listFiles: () => ipcRenderer.invoke(IPC_CHANNELS.FILES_LIST),
  readChunk: (req) => ipcRenderer.invoke(IPC_CHANNELS.LOGS_CHUNK, req),
  jumpToTime: (req) => ipcRenderer.invoke(IPC_CHANNELS.LOGS_JUMP_TIME, req),
  searchLogs: (req) => ipcRenderer.invoke(IPC_CHANNELS.LOGS_SEARCH, req),
  globalSearch: (req) => ipcRenderer.invoke(IPC_CHANNELS.LOGS_GLOBAL_SEARCH, req),
  cancelGlobalSearch: () => ipcRenderer.invoke(IPC_CHANNELS.LOGS_GLOBAL_SEARCH_CANCEL),
  onGlobalSearchProgress: (listener) =>
    subscribeChannel(IPC_CHANNELS.LOGS_GLOBAL_SEARCH_PROGRESS, listener),
  traceSearch: (req) => ipcRenderer.invoke(IPC_CHANNELS.LOGS_TRACE, req),
  readContext: (req) => ipcRenderer.invoke(IPC_CHANNELS.LOGS_CONTEXT, req),
  analyzeFile: (req) => ipcRenderer.invoke(IPC_CHANNELS.LOGS_ANALYZE, req),
  startTail: (req) => ipcRenderer.invoke(IPC_CHANNELS.TAIL_START, req),
  stopTail: () => ipcRenderer.invoke(IPC_CHANNELS.TAIL_STOP),
  onTailEvent: (listener) => subscribeChannel(IPC_CHANNELS.TAIL_EVENT, listener),
  isFullScreen: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_FULLSCREEN),
  onFullScreenChange: (listener) =>
    subscribeChannel(IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE, listener),
  syncTitleBarOverlay: (opts) =>
    ipcRenderer.invoke(IPC_CHANNELS.WINDOW_SYNC_TITLEBAR_OVERLAY, opts),
  setLocale: (locale) => ipcRenderer.invoke(IPC_CHANNELS.APP_SET_LOCALE, locale),
  openWebsite: () => ipcRenderer.invoke(IPC_CHANNELS.APP_OPEN_WEBSITE),
  getUpdateState: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_GET_STATE),
  checkForUpdates: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_CHECK),
  setUpdateAutoCheck: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_SET_AUTO_CHECK, enabled),
  dismissUpdateVersion: (version) => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_DISMISS, version),
  downloadUpdate: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_DOWNLOAD),
  cancelUpdateDownload: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_CANCEL_DOWNLOAD),
  installUpdate: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_INSTALL),
  openUpdateDownload: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_OPEN_DOWNLOAD),
  onUpdateStateChange: (listener) => subscribeChannel(IPC_CHANNELS.UPDATE_STATE_CHANGE, listener),
  buildDebugBrief: (req) => ipcRenderer.invoke(IPC_CHANNELS.AI_BUILD_BRIEF, req),
  getMcpState: () => ipcRenderer.invoke(IPC_CHANNELS.MCP_GET_STATE),
  updateMcpConfig: (patch) => ipcRenderer.invoke(IPC_CHANNELS.MCP_UPDATE_CONFIG, patch),
  regenerateMcpToken: () => ipcRenderer.invoke(IPC_CHANNELS.MCP_REGENERATE_TOKEN),
  onMcpStateChange: (listener) => subscribeChannel(IPC_CHANNELS.MCP_STATE_CHANGE, listener),
  getPathForDroppedFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || ''
    } catch {
      return ''
    }
  }
}

contextBridge.exposeInMainWorld('viewLog', api)
