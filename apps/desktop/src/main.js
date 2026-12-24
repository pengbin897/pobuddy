import { app, BrowserWindow, dialog, shell } from 'electron'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isHttpExternal, isSameOrigin, resolveAppUrl, windowOptions } from './host.js'

const here = dirname(fileURLToPath(import.meta.url))

let appUrl = null
let mainWindow = null

const singleInstance = app.requestSingleInstanceLock()
if (!singleInstance) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow === null) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (isSameOrigin(url, appUrl)) return { action: 'allow' }
      if (isHttpExternal(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
    contents.on('will-navigate', (event, url) => {
      if (isSameOrigin(url, appUrl)) return
      event.preventDefault()
      if (isHttpExternal(url)) void shell.openExternal(url)
    })
  })

  app.whenReady().then(() => {
    try {
      appUrl = resolveAppUrl(process.env.POBUDDY_APP_URL)
    } catch (error) {
      dialog.showErrorBox('Pobuddy 启动失败', error instanceof Error ? error.message : String(error))
      app.quit()
      return
    }

    mainWindow = new BrowserWindow(windowOptions(join(here, 'preload.cjs')))
    mainWindow.once('ready-to-show', () => mainWindow?.show())
    mainWindow.on('closed', () => {
      mainWindow = null
    })
    void mainWindow.loadURL(appUrl)
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length > 0) return
    if (appUrl === null) return
    mainWindow = new BrowserWindow(windowOptions(join(here, 'preload.cjs')))
    mainWindow.once('ready-to-show', () => mainWindow?.show())
    void mainWindow.loadURL(appUrl)
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
