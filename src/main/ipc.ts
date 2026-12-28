import os from 'os'
import path from 'path'
import {
  BrowserWindow,
  dialog,
  ipcMain,
  Notification,
  shell,
  type OpenDialogOptions
} from 'electron'
import { pickLocaleText, setActiveLocale, type Locale } from '../shared/locale'
import {
  APP_WEBSITE_URL,
  DEFAULT_IDE,
  IPC_CHANNELS,
  type AnalyzeFileRequest,
  type BuildDebugBriefRequest,
  type ChunkRequest,
  type ConnectInput,
  type ContextRequest,
  type GlobalSearchRequest,
  type IdleDisconnectPolicy,
  type McpConfigPatch,
  type OpenInIdeRequest,
  type ProfileSaveInput,
  type SearchRequest,
  type SentinelNotifyRequest,
  type TailEvent,
  type TailStartRequest,
  type TimeJumpRequest,
  type TraceSearchRequest
} from '../shared/types'
import { buildDebugBrief } from './ai/debugBriefBuilder'
import { openCodeLocationInIde } from './ideOpener'
import type { LocalMcpServer } from './mcp/mcpServer'
import type { ProfileStore } from './profileStore'
import type { SessionManager } from './sessionManager'
import { loadLocalSshConfig } from './ssh/sshConfigParser'
import { isTrustedReleaseUrl, type UpdateChecker } from './updateChecker'

// Retain active OS notifications so V8 never GCs them before the user clicks
const activeNotifications = new Set<Notification>()

export function registerIpcHandlers(
  profiles: ProfileStore,
  sessionManager: SessionManager,
  getMainWindow: () => BrowserWindow | null,
  mcpServer?: LocalMcpServer,
  updateChecker?: UpdateChecker
): void {
  const sendToMainWindow = (channel: string, payload: unknown): void => {
    const win = getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(channel, payload)
    }
  }

  const showOpenDialogSingle = async (opts: OpenDialogOptions): Promise<string | null> => {
    const win = getMainWindow()
    const res =
      win && !win.isDestroyed()
        ? await dialog.showOpenDialog(win, opts)
        : await dialog.showOpenDialog(opts)
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0]
  }

  const sendTailEvent = (event: TailEvent): void => {
    sendToMainWindow(IPC_CHANNELS.TAIL_EVENT, event)
  }

  sessionManager.onStatusChange((nextStatus) => {
    sendToMainWindow(IPC_CHANNELS.CONN_STATUS_CHANGE, nextStatus)
  })

  ipcMain.handle(IPC_CHANNELS.PROFILES_LIST, () => profiles.list())

  ipcMain.handle(IPC_CHANNELS.PROFILES_SAVE, (_evt, input: ProfileSaveInput) => {
    const saved = profiles.save(input)
    sessionManager.syncProfileMetadata(saved)
    return saved
  })

  ipcMain.handle(IPC_CHANNELS.PROFILES_DELETE, (_evt, profileId: string) =>
    profiles.delete(profileId)
  )

  ipcMain.handle(IPC_CHANNELS.CONN_TEST, (_evt, input: ConnectInput) =>
    sessionManager.testConnection(input)
  )

  ipcMain.handle(IPC_CHANNELS.CONN_CONNECT, (_evt, input: ConnectInput) =>
    sessionManager.connect(input)
  )

  ipcMain.handle(IPC_CHANNELS.CONN_RECONNECT, () => sessionManager.reconnect())

  ipcMain.handle(IPC_CHANNELS.CONN_DISCONNECT, () => {
    sessionManager.disconnect()
    return { ok: true }
  })

  ipcMain.handle(IPC_CHANNELS.CONN_STATUS, () => sessionManager.getStatus())

  ipcMain.handle(
    IPC_CHANNELS.CONN_SET_IDLE_POLICY,
    (_evt, policy: Partial<IdleDisconnectPolicy>) => sessionManager.setIdlePolicy(policy)
  )

  ipcMain.handle(IPC_CHANNELS.CONN_TOUCH_ACTIVITY, () => {
    sessionManager.touchActivity()
    return { ok: true }
  })

  ipcMain.handle(IPC_CHANNELS.DIALOG_SELECT_DIR, (_evt, title?: string) =>
    showOpenDialogSingle({
      properties: ['openDirectory'],
      title: title || pickLocaleText('选择本地目录', 'Select Local Directory')
    })
  )

  ipcMain.handle(IPC_CHANNELS.DIALOG_SELECT_FILE, (_evt, title?: string) =>
    showOpenDialogSingle({
      properties: ['openFile', 'showHiddenFiles'],
      defaultPath: path.join(os.homedir(), '.ssh'),
      title: title || pickLocaleText('选择 SSH 私钥文件', 'Select SSH Private Key')
    })
  )

  ipcMain.handle(IPC_CHANNELS.SSH_LIST_CONFIG_HOSTS, () => loadLocalSshConfig())

  ipcMain.handle(IPC_CHANNELS.IDE_OPEN_LOCATION, (_evt, req: OpenInIdeRequest) => {
    // Source localProjectDir & customIdeUrl authoritatively from the active main-process session
    const status = sessionManager.getStatus()
    const authoritativeDir = status.connected ? status.localProjectDir ?? '' : ''
    const authoritativeCustomUrl = status.connected ? status.customIdeUrl : undefined
    const effectiveIde = status.preferredIde ?? DEFAULT_IDE
    return openCodeLocationInIde(
      authoritativeDir,
      req.codeLocation,
      effectiveIde,
      {
        openExternal: (url) => shell.openExternal(url),
        openPath: (filePath) => shell.openPath(filePath)
      },
      authoritativeCustomUrl
    )
  })

  ipcMain.handle(IPC_CHANNELS.NOTIFY_SENTINEL, (_evt, req: SentinelNotifyRequest) => {
    if (!Notification.isSupported()) {
      return { ok: false }
    }
    const notification = new Notification({
      title: req.title,
      body: req.body,
      silent: true
    })
    activeNotifications.add(notification)
    let fallbackTimer: NodeJS.Timeout | null = null
    const release = (): void => {
      if (fallbackTimer) {
        clearTimeout(fallbackTimer)
        fallbackTimer = null
      }
      activeNotifications.delete(notification)
    }
    fallbackTimer = setTimeout(release, 60_000)
    fallbackTimer.unref?.()
    notification.once('close', release)
    notification.once('failed', release)
    notification.once('click', () => {
      release()
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
        if (req.entryId) {
          sendToMainWindow(IPC_CHANNELS.SENTINEL_FOCUS_ENTRY, req.entryId)
        }
      }
    })
    notification.show()
    return { ok: true }
  })

  ipcMain.handle(IPC_CHANNELS.FILES_LIST, () => sessionManager.listFiles())
  ipcMain.handle(IPC_CHANNELS.LOGS_CHUNK, (_evt, req: ChunkRequest) => sessionManager.readChunk(req))
  ipcMain.handle(IPC_CHANNELS.LOGS_JUMP_TIME, (_evt, req: TimeJumpRequest) =>
    sessionManager.jumpToTime(req)
  )
  ipcMain.handle(IPC_CHANNELS.LOGS_SEARCH, (_evt, req: SearchRequest) => sessionManager.search(req))
  ipcMain.handle(IPC_CHANNELS.LOGS_GLOBAL_SEARCH, (_evt, req: GlobalSearchRequest) =>
    sessionManager.globalSearch(req, (progress) => {
      sendToMainWindow(IPC_CHANNELS.LOGS_GLOBAL_SEARCH_PROGRESS, progress)
    })
  )
  ipcMain.handle(IPC_CHANNELS.LOGS_GLOBAL_SEARCH_CANCEL, () => sessionManager.cancelGlobalSearch())
  ipcMain.handle(IPC_CHANNELS.LOGS_TRACE, (_evt, req: TraceSearchRequest) =>
    sessionManager.traceSearch(req)
  )
  ipcMain.handle(IPC_CHANNELS.LOGS_CONTEXT, (_evt, req: ContextRequest) =>
    sessionManager.readContext(req)
  )
  ipcMain.handle(IPC_CHANNELS.LOGS_ANALYZE, (_evt, req: AnalyzeFileRequest) =>
    sessionManager.analyzeFile(req)
  )
  ipcMain.handle(IPC_CHANNELS.TAIL_START, (_evt, req: TailStartRequest) =>
    sessionManager.startTail(req, sendTailEvent)
  )

  ipcMain.handle(IPC_CHANNELS.TAIL_STOP, () => {
    sessionManager.stopTail()
    return { ok: true }
  })

  ipcMain.handle(IPC_CHANNELS.WINDOW_IS_FULLSCREEN, () => {
    const win = getMainWindow()
    return Boolean(win && !win.isDestroyed() && win.isFullScreen())
  })

  ipcMain.handle(
    IPC_CHANNELS.WINDOW_SYNC_TITLEBAR_OVERLAY,
    (_evt, opts: { color: string; symbolColor: string }) => {
      if (process.platform !== 'win32') return { ok: true }
      const win = getMainWindow()
      if (win && !win.isDestroyed() && typeof win.setTitleBarOverlay === 'function') {
        try {
          win.setTitleBarOverlay({
            color: opts.color,
            symbolColor: opts.symbolColor,
            height: 40
          })
        } catch {
          // ignore on unsupported window states
        }
      }
      return { ok: true }
    }
  )

  ipcMain.handle(IPC_CHANNELS.APP_SET_LOCALE, (_evt, locale: Locale) => {
    setActiveLocale(locale)
    return { ok: true }
  })

  ipcMain.handle(IPC_CHANNELS.APP_OPEN_WEBSITE, async () => {
    await shell.openExternal(APP_WEBSITE_URL)
    return { ok: true }
  })

  ipcMain.handle(IPC_CHANNELS.AI_BUILD_BRIEF, (_evt, req: BuildDebugBriefRequest) =>
    buildDebugBrief(req, sessionManager)
  )

  if (mcpServer) {
    mcpServer.onStateChange((nextState) => {
      sendToMainWindow(IPC_CHANNELS.MCP_STATE_CHANGE, nextState)
    })

    ipcMain.handle(IPC_CHANNELS.MCP_GET_STATE, () => mcpServer.getState())
    ipcMain.handle(IPC_CHANNELS.MCP_UPDATE_CONFIG, (_evt, patch: McpConfigPatch) =>
      mcpServer.updateConfig(patch)
    )
    ipcMain.handle(IPC_CHANNELS.MCP_REGENERATE_TOKEN, () => mcpServer.regenerateToken())
  }

  if (updateChecker) {
    updateChecker.onStateChange((nextState) => {
      sendToMainWindow(IPC_CHANNELS.UPDATE_STATE_CHANGE, nextState)
    })

    ipcMain.handle(IPC_CHANNELS.UPDATE_GET_STATE, () => updateChecker.getState())
    ipcMain.handle(IPC_CHANNELS.UPDATE_CHECK, () => updateChecker.check({ manual: true }))
    ipcMain.handle(IPC_CHANNELS.UPDATE_SET_AUTO_CHECK, (_evt, enabled: boolean) =>
      updateChecker.setAutoCheck(Boolean(enabled))
    )
    ipcMain.handle(IPC_CHANNELS.UPDATE_DISMISS, (_evt, version?: string) =>
      updateChecker.dismissVersion(typeof version === 'string' ? version : undefined)
    )
    ipcMain.handle(IPC_CHANNELS.UPDATE_DOWNLOAD, () => updateChecker.downloadUpdate())
    ipcMain.handle(IPC_CHANNELS.UPDATE_CANCEL_DOWNLOAD, () => updateChecker.cancelDownload())
    ipcMain.handle(IPC_CHANNELS.UPDATE_INSTALL, () => updateChecker.installUpdate())
    ipcMain.handle(IPC_CHANNELS.UPDATE_OPEN_DOWNLOAD, async () => {
      const targetUrl = updateChecker.getDownloadTargetUrl()
      if (!isTrustedReleaseUrl(targetUrl)) {
        return { ok: false }
      }
      await shell.openExternal(targetUrl)
      return { ok: true }
    })
  }
}
