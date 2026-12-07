import fs from 'fs'
import path from 'path'
import { app, BrowserWindow, Menu, safeStorage, screen, shell } from 'electron'
import { APP_WEBSITE_URL, IPC_CHANNELS } from '../shared/types'
import { migrateLegacyConfigFiles, resolveAppUserDataDir } from './dataDir'
import { registerIpcHandlers } from './ipc'
import { McpConfigStore } from './mcp/mcpConfigStore'
import { LocalMcpServer } from './mcp/mcpServer'
import { ProfileStore } from './profileStore'
import { SessionManager } from './sessionManager'
import { KnownHostsStore } from './ssh/knownHosts'
import { UpdateChecker } from './updateChecker'
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  loadWindowState,
  resolveInitialWindowBounds,
  saveWindowState,
  saveWindowStateAsync
} from './windowState'
import { pathToFileURL } from 'url'

// Ensure Windows 10/11 Action Center notifications (Tail Sentinel) and taskbar grouping work properly
if (process.platform === 'win32') {
  app.setAppUserModelId('cn.reedzhen.viewlog')
}

// Resolve Windows app-local `data` directory BEFORE requesting the single-instance lock
// or initializing Chromium storage, so all configs and caches stay off C:\Users\...\AppData when writable.
const defaultUserDataDir = app.getPath('userData')
const resolvedUserData = resolveAppUserDataDir({
  platform: process.platform,
  isPackaged: app.isPackaged,
  argv: process.argv,
  env: process.env,
  exePath: app.getPath('exe'),
  defaultUserDataDir
})
if (resolvedUserData.custom) {
  app.setPath('userData', resolvedUserData.userDataDir)
}

// Reduce baseline Chromium & V8 memory footprint for a local-UI desktop app:
// - Keep WebAudio in-process (avoids spawning a 20~30 MB Audio Utility process on Sentinel/Sonar)
// - Disable unused browser background features and cap Renderer V8 old-space growth on high-RAM hosts
app.commandLine.appendSwitch('disable-http-cache')
app.commandLine.appendSwitch(
  'disable-features',
  'AudioServiceOutOfProcess,AutofillServerCommunication,BackForwardCache,MediaRouter,OptimizationHints,SpareRendererForSitePerProcess,Translate'
)
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=256')

const WINDOW_SHOW_FALLBACK_MS = 3500
const FORCE_EXIT_FALLBACK_MS = 1500
const MAX_DIAGNOSTIC_LOG_BYTES = 8192

let mainWindow: BrowserWindow | null = null
let sessionManager: SessionManager | null = null
let mcpServer: LocalMcpServer | null = null
let updateChecker: UpdateChecker | null = null
let windowStatePath = ''
let isQuitting = false
let relaunchScheduled = false
let forceExitTimer: NodeJS.Timeout | null = null

function writeDiagnosticLog(tag: string, detail: string): void {
  try {
    const logPath = path.join(app.getPath('userData'), 'runtime-error.log')
    const line = `[${new Date().toISOString()}] [${tag}] ${detail}\n`
    let existing = ''
    if (fs.existsSync(logPath)) {
      existing = fs.readFileSync(logPath, 'utf8')
    }
    const combined = `${existing}${line}`
    const trimmed =
      combined.length > MAX_DIAGNOSTIC_LOG_BYTES
        ? combined.slice(combined.length - MAX_DIAGNOSTIC_LOG_BYTES)
        : combined
    fs.mkdirSync(path.dirname(logPath), { recursive: true })
    fs.writeFileSync(logPath, trimmed, 'utf8')
  } catch {
    // never let diagnostic logging block app lifecycle
  }
}

function disposeRuntimeResources(): void {
  try {
    updateChecker?.dispose()
  } catch {
    // ignore
  }
  try {
    mcpServer?.disposeSync()
  } catch {
    // ignore
  }
  try {
    sessionManager?.dispose()
  } catch {
    // ignore
  }
}

function scheduleForceExitFallback(): void {
  if (process.platform === 'darwin' || forceExitTimer) return
  forceExitTimer = setTimeout(() => {
    app.exit(0)
  }, FORCE_EXIT_FALLBACK_MS)
  forceExitTimer.unref?.()
}

function scheduleRelaunchAfterExit(): void {
  if (relaunchScheduled) return
  relaunchScheduled = true
  try {
    const externalLauncher =
      process.env['PORTABLE_EXECUTABLE_FILE']?.trim() || process.env['APPIMAGE']?.trim()
    if (externalLauncher && fs.existsSync(externalLauncher)) {
      app.relaunch({ execPath: externalLauncher, args: [] })
    } else {
      app.relaunch()
    }
  } catch {
    // ignore relaunch errors
  }
}

function resolveWindowIcon(): string | undefined {
  if (process.platform === 'darwin') return undefined
  const candidate = path.join(__dirname, '../../build/icon.png')
  return fs.existsSync(candidate) ? candidate : undefined
}

function isAllowedNavigationTarget(targetUrl: string): boolean {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    try {
      return new URL(targetUrl).origin === new URL(devUrl).origin
    } catch {
      return false
    }
  }
  try {
    const allowed = pathToFileURL(path.join(__dirname, '../renderer/index.html')).href
    const parsed = new URL(targetUrl)
    return parsed.protocol === 'file:' && parsed.href.split(/[?#]/)[0] === allowed
  } catch {
    return false
  }
}

function loadRendererContent(win: BrowserWindow): void {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void win.loadURL(devUrl)
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'))
  }
}

function createWindow(statePath: string): BrowserWindow {
  const isMac = process.platform === 'darwin'
  const isWin = process.platform === 'win32'
  const displays = screen.getAllDisplays().map((d) => d.workArea)
  const primaryWorkArea = screen.getPrimaryDisplay().workArea
  const initialBounds = resolveInitialWindowBounds(
    loadWindowState(statePath),
    displays,
    primaryWorkArea
  )

  const win = new BrowserWindow({
    width: initialBounds.width,
    height: initialBounds.height,
    x: initialBounds.x,
    y: initialBounds.y,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    show: false,
    title: 'ViewLog',
    icon: resolveWindowIcon(),
    autoHideMenuBar: !isMac,
    titleBarStyle: isMac ? 'hiddenInset' : isWin ? 'hidden' : 'default',
    trafficLightPosition: isMac ? { x: 14, y: 15 } : undefined,
    titleBarOverlay: isWin
      ? { color: '#17181d', symbolColor: '#eceef2', height: 44 }
      : undefined,
    backgroundColor: '#121317',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      v8CacheOptions: 'none'
    }
  })

  if (!isMac) {
    win.setMenuBarVisibility(false)
  }

  // Security guard: block arbitrary popups and external/local file navigations (e.g. dropped HTML/SVG)
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event, navigationUrl) => {
    if (!isAllowedNavigationTarget(navigationUrl)) {
      event.preventDefault()
    }
  })

  let saveTimer: NodeJS.Timeout | null = null
  let lastSavedStateJson = JSON.stringify({
    width: initialBounds.width,
    height: initialBounds.height,
    x: initialBounds.x,
    y: initialBounds.y,
    isMaximized: initialBounds.isMaximized
  })
  const persistBounds = (sync: boolean): void => {
    if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return
    const bounds = win.getNormalBounds()
    const nextState = {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      isMaximized: win.isMaximized()
    }
    const serialized = JSON.stringify(nextState)
    if (serialized === lastSavedStateJson) return
    lastSavedStateJson = serialized
    if (sync) {
      saveWindowState(statePath, nextState)
    } else {
      void saveWindowStateAsync(statePath, nextState)
    }
  }
  const schedulePersistBounds = (): void => {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      persistBounds(false)
    }, 250)
  }

  let shown = false
  let showFallbackTimer: NodeJS.Timeout | null = null
  const showWindowOnce = (): void => {
    if (shown || isQuitting || win.isDestroyed()) return
    shown = true
    if (showFallbackTimer) {
      clearTimeout(showFallbackTimer)
      showFallbackTimer = null
    }
    if (initialBounds.isMaximized) {
      win.maximize()
    }
    win.show()
  }

  win.once('ready-to-show', showWindowOnce)
  win.webContents.once('did-finish-load', () => {
    if (!shown) {
      showWindowOnce()
    }
  })
  showFallbackTimer = setTimeout(showWindowOnce, WINDOW_SHOW_FALLBACK_MS)
  showFallbackTimer.unref?.()

  let renderCrashRecoveries = 0
  win.webContents.on('did-fail-load', (_evt, errorCode, errorDescription, validatedURL) => {
    if (errorCode === -3) return
    writeDiagnosticLog('did-fail-load', `${errorCode} ${errorDescription} (${validatedURL})`)
    showWindowOnce()
  })

  win.webContents.on('render-process-gone', (_evt, details) => {
    writeDiagnosticLog(
      'render-process-gone',
      `reason=${details.reason} exitCode=${details.exitCode}`
    )
    if (!isQuitting && !win.isDestroyed() && details.reason !== 'clean-exit') {
      if (renderCrashRecoveries < 1) {
        renderCrashRecoveries++
        loadRendererContent(win)
      }
      showWindowOnce()
    }
  })

  win.on('resize', schedulePersistBounds)
  win.on('move', schedulePersistBounds)
  win.on('maximize', schedulePersistBounds)
  win.on('unmaximize', schedulePersistBounds)
  win.on('close', () => {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    persistBounds(true)
  })

  win.on('enter-full-screen', () => {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE, true)
    }
  })

  win.on('leave-full-screen', () => {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE, false)
    }
  })

  win.on('closed', () => {
    if (showFallbackTimer) {
      clearTimeout(showFallbackTimer)
      showFallbackTimer = null
    }
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    if (mainWindow === win) {
      mainWindow = null
    }
    sessionManager?.stopTail()
    if (process.platform !== 'darwin') {
      disposeRuntimeResources()
    }
  })

  loadRendererContent(win)

  return win
}

// Prevent concurrent Windows instances from racing on Chromium's userData locks
const gotSingleInstanceLock = app.requestSingleInstanceLock()

if (!gotSingleInstanceLock) {
  app.exit(0)
} else {
  if (resolvedUserData.custom) {
    migrateLegacyConfigFiles(defaultUserDataDir, resolvedUserData.userDataDir)
  }

  process.on('uncaughtException', (err) => {
    writeDiagnosticLog('uncaughtException', err.stack || err.message)
    if (!mainWindow && !isQuitting) {
      isQuitting = true
      disposeRuntimeResources()
      app.exit(1)
    }
  })

  app.on('second-instance', () => {
    if (isQuitting) {
      // User reopened immediately while the previous Windows instance was still tearing down.
      // Let the old process release all userData locks cleanly, then relaunch automatically.
      scheduleRelaunchAfterExit()
      return
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      if (!mainWindow.isVisible()) mainWindow.show()
      mainWindow.focus()
      return
    }
    if (app.isReady() && windowStatePath) {
      mainWindow = createWindow(windowStatePath)
    }
  })

  app.whenReady().then(async () => {
    if (process.platform !== 'darwin') {
      Menu.setApplicationMenu(null)
    }
    app.setAboutPanelOptions({
      applicationName: 'ViewLog',
      applicationVersion: app.getVersion(),
      copyright: 'Copyright © 2026 reedzhen',
      credits: APP_WEBSITE_URL,
      website: APP_WEBSITE_URL
    })
    const userDataDir = app.getPath('userData')
    const isSecureStorageReady = (): boolean => {
      if (!safeStorage.isEncryptionAvailable()) return false
      if (process.platform === 'linux' && typeof safeStorage.getSelectedStorageBackend === 'function') {
        const backend = safeStorage.getSelectedStorageBackend()
        if (backend === 'basic_text' || backend === 'unknown') return false
      }
      return true
    }
    const profileStore = new ProfileStore(path.join(userDataDir, 'profiles.json'), {
      isEncryptionAvailable: isSecureStorageReady,
      encryptString: (plain) => safeStorage.encryptString(plain),
      decryptString: (buf) => safeStorage.decryptString(buf)
    })
    const knownHosts = new KnownHostsStore(path.join(userDataDir, 'known_hosts.json'))
    sessionManager = new SessionManager(knownHosts, profileStore)
    const mcpConfigStore = new McpConfigStore(path.join(userDataDir, 'mcp-settings.json'))
    mcpServer = new LocalMcpServer(mcpConfigStore, sessionManager)
    updateChecker = new UpdateChecker({
      filePath: path.join(userDataDir, 'update-state.json'),
      currentVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      openInstallerPath: (filePath) => shell.openPath(filePath),
      onErrorLog: (detail) => writeDiagnosticLog('auto-updater', detail)
    })

    registerIpcHandlers(profileStore, sessionManager, () => mainWindow, mcpServer, updateChecker)
    if (!process.env['VIEWLOG_LOCAL_DIR']) {
      updateChecker.scheduleAutoCheck()
    }

    if (mcpConfigStore.get().enabled) {
      void mcpServer.syncWithConfig().catch((err) => {
        writeDiagnosticLog('mcp-sync', err instanceof Error ? err.message : String(err))
      })
    }

    // Optional auto-connect to one or more local directories (separated by path.delimiter)
    const localDir = process.env['VIEWLOG_LOCAL_DIR']
    if (localDir) {
      try {
        const dirs = localDir
          .split(path.delimiter)
          .map((d) => d.trim())
          .filter(Boolean)
        await sessionManager.connect({
          mode: 'local',
          host: '',
          port: 22,
          username: '',
          logDirs: dirs.length > 0 ? dirs : [localDir]
        })
      } catch (err) {
        console.error('Failed to auto-connect VIEWLOG_LOCAL_DIR:', err)
      }
    }

    windowStatePath = path.join(userDataDir, 'window-state.json')
    mainWindow = createWindow(windowStatePath)

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createWindow(windowStatePath)
      }
    })
  }).catch((err) => {
    writeDiagnosticLog('whenReady', err instanceof Error ? err.stack || err.message : String(err))
  })

  app.on('before-quit', () => {
    isQuitting = true
    disposeRuntimeResources()
  })

  app.on('will-quit', () => {
    isQuitting = true
    disposeRuntimeResources()
  })

  app.on('window-all-closed', () => {
    sessionManager?.stopTail()
    if (process.platform !== 'darwin') {
      isQuitting = true
      disposeRuntimeResources()
      if (!updateChecker?.isInstallingUpdate()) {
        scheduleForceExitFallback()
      }
      app.quit()
    }
  })
}
