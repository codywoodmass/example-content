const { app, BrowserWindow, Tray, Menu, screen, nativeImage, ipcMain } = require('electron')
const path = require('path')

// Points at the real, live studio portal page — this shell supplies only
// the floating/frameless/always-on-top window chrome. The page itself
// (project picker, timer, start/stop) is the same code the full portal
// uses, so it never drifts out of sync with a separate copy of the logic.
const WIDGET_URL = process.env.EC_WIDGET_URL || 'https://examplecontent.co.nz/portal/studio/widget'

const WIDTH = 280
const HEIGHT = 230
// Below MIN_WIDTH/MIN_HEIGHT the page switches to its compact layout
// (just the counter + a play/pause button) — see COMPACT_WIDTH/HEIGHT in
// src/app/portal/studio/widget/page.tsx, which it's kept just under.
const MIN_WIDTH = 110
const MIN_HEIGHT = 90
const MAX_WIDTH = 420
const MAX_HEIGHT = 400

let win = null
let tray = null

function createWindow() {
  const { workArea } = screen.getPrimaryDisplay()
  win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    maxWidth: MAX_WIDTH,
    maxHeight: MAX_HEIGHT,
    x: workArea.x + workArea.width - WIDTH - 20,
    y: workArea.y + 20,
    frame: false,
    transparent: true,
    hasShadow: true,
    resizable: true,
    fullscreenable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
    },
  })

  // 'floating' level + visible-on-all-workspaces is what actually keeps it
  // above other apps' windows (not just other browser tabs) and visible
  // even when you switch Spaces or a window goes fullscreen.
  win.setAlwaysOnTop(true, 'floating')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  win.loadURL(WIDGET_URL)

  // Closing (the in-page ✕) hides rather than destroys the window, so the
  // timer keeps running server-side and reopening is instant via the tray.
  win.on('close', (e) => {
    e.preventDefault()
    win.hide()
  })
}

function toggleWindow() {
  if (!win || win.isDestroyed()) { createWindow(); return }
  if (win.isVisible()) win.hide()
  else win.show()
}

// Template images are forced monochrome by macOS (that's what lets them
// invert automatically for light/dark menu bars) — there's no way to make
// one show red. So "tracking" swaps to a second, non-template icon with
// real color instead, and swaps back to the template one once stopped.
const idleIcon = () => {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'trayTemplate.png'))
  icon.setTemplateImage(true)
  return icon
}
const activeIcon = () => nativeImage.createFromPath(path.join(__dirname, 'assets', 'trayActive.png'))

function createTray() {
  tray = new Tray(idleIcon())
  tray.setToolTip('Example Content — Time Tracker')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show/Hide Timer', click: toggleWindow },
    { label: 'Reload', click: () => { win?.webContents.reload() } },
    { type: 'separator' },
    { label: 'Quit EC Time Tracker', click: () => { win?.destroy(); app.exit(0) } },
  ]))
  tray.on('click', toggleWindow)
}

ipcMain.on('widget-hide', () => { win?.hide() })
ipcMain.on('widget-tracking', (_e, isTracking) => { tray?.setImage(isTracking ? activeIcon() : idleIcon()) })

app.whenReady().then(() => {
  // Menu-bar app with no dock icon — it's meant to live quietly in the
  // tray and launch at login, not appear as a regular app to switch to.
  if (app.dock) app.dock.hide()
  app.setLoginItemSettings({ openAtLogin: true, openAsHidden: false })
  createWindow()
  createTray()
})

// Deliberately no 'window-all-closed' handler that quits the app — this is
// a tray-resident utility; the only way to quit is the tray's Quit item.
