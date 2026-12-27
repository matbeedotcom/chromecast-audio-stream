'use strict';
const { app, BrowserWindow, Menu, Tray, clipboard, desktopCapturer, globalShortcut, ipcMain, screen, session } = require('electron');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { AudioHub } = require('../core/audio-hub');
const { Discovery } = require('../core/discovery');
const { Manager } = require('../core/manager');
const { loadSettings, saveSettings } = require('./settings');
const { placePanel } = require('./placement');

const PORT = 8010;
const PANEL = { width: 380, height: 580 };
const TITLE = 'Audio Cast';
const asset = (name) => path.join(__dirname, '../../assets', name);

app.setAppUserModelId('com.matbee.audio-cast');
if (process.env.AUDIO_CAST_DATA) app.setPath('userData', process.env.AUDIO_CAST_DATA);
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

if (app.requestSingleInstanceLock()) app.whenReady().then(start);
else app.quit();

async function start() {
  const settingsFile = path.join(app.getPath('userData'), 'settings.json');
  const mutedMarker = path.join(app.getPath('userData'), 'pc-is-muted');
  const firstRun = !fs.existsSync(settingsFile);
  const settings = loadSettings(settingsFile);
  saveSettings(settingsFile, settings);
  recoverFromCrash(mutedMarker);

  const hub = new AudioHub({ token: settings.token });
  await hub.listen(PORT);
  const manager = new Manager({ hub, discovery: new Discovery(), settings });

  let capture = null;
  let captureReady = false;
  let captureError = null;
  let muteAllowed = true;
  let cannotMute = false;
  let capturing = false;
  let micWanted = false;
  let quitting = false;
  let onCaptureStopped = () => {};

  // ---- Capturing the PC's sound -------------------------------------------------

  const configureCapture = () => {
    if (!captureReady) return;
    const { source, muteLocal } = manager.settings;
    const active = manager.active && !quitting;
    // Windows stays muted if we die while capturing, so leave a note for the next start.
    if (active && muteLocal && source === 'system') fs.writeFileSync(mutedMarker, '');
    capture.webContents.send('configure', { active, mic: micWanted, source, muteLocal });
  };

  const openCapture = () => {
    captureReady = false;
    capture = new BrowserWindow({
      show: false,
      webPreferences: { preload: path.join(__dirname, 'capture-preload.js'), backgroundThrottling: false },
    });
    capture.webContents.on('render-process-gone', () => {
      capture.destroy();
      if (!quitting) setTimeout(openCapture, 1000);
    });
    capture.loadFile(path.join(__dirname, 'capture.html'));
  };

  session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => {
    callback(Boolean(capture) && contents === capture.webContents && ['media', 'display-capture'].includes(permission));
  });
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const [video] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      callback({ video, audio: manager.settings.muteLocal && muteAllowed ? 'loopbackWithMute' : 'loopback' });
    } catch {
      callback(null);
    }
  });

  const fromCapture = (event) => capture && !capture.isDestroyed() && event.sender === capture.webContents;
  ipcMain.on('capture-ready', (event) => {
    if (!fromCapture(event)) return;
    captureReady = true;
    configureCapture();
  });
  ipcMain.on('block', (event, pcm, mic) => {
    if (fromCapture(event)) hub.write(Buffer.from(pcm), mic && new Int16Array(mic));
  });
  ipcMain.handle('allow-mute', (event, allowed) => {
    if (fromCapture(event)) muteAllowed = allowed;
  });
  ipcMain.on('capture-state', (event, { running, error, cannotMute: unmutable }) => {
    if (!fromCapture(event)) return;
    captureError = error;
    cannotMute = unmutable;
    capturing = running;
    if (!running || cannotMute || !manager.settings.muteLocal) fs.rmSync(mutedMarker, { force: true });
    if (!running) onCaptureStopped();
    pushState();
  });
  manager.on('active', configureCapture);
  manager.on('mic', (wanted) => { micWanted = wanted; configureCapture(); });

  // ---- Tray and panel -----------------------------------------------------------

  const panel = new BrowserWindow({
    ...PANEL,
    show: false,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    title: TITLE,
    icon: asset('cast.png'),
    webPreferences: { preload: path.join(__dirname, 'panel-preload.js') },
  });
  panel.loadFile(path.join(__dirname, 'panel.html'));
  panel.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  panel.webContents.on('will-navigate', (event) => event.preventDefault());

  const tray = new Tray(asset('cast.png'));
  tray.setToolTip(TITLE); // also what screen readers announce
  let hiddenAt = 0;
  const showPanel = () => {
    const bounds = tray.getBounds();
    const { workArea } = screen.getDisplayMatching(bounds);
    panel.setBounds({ ...placePanel(bounds, PANEL, workArea), ...PANEL });
    panel.show();
    panel.focus();
  };
  panel.on('blur', () => { panel.hide(); hiddenAt = Date.now(); });
  panel.on('close', (event) => { if (!quitting) { event.preventDefault(); panel.hide(); } });
  // Clicking the icon of an open panel blurs (hides) it first; do not reopen it right away.
  tray.on('click', () => { if (Date.now() - hiddenAt > 250) showPanel(); });
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open', click: showPanel },
    { label: 'Stop all speakers', click: () => { for (const id of [...manager.sessions.keys()]) manager.stop(id); } },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]));
  app.on('second-instance', showPanel);

  const state = () => ({
    ...manager.snapshot(),
    captureError,
    cannotMute,
    capturing,
    openAtLogin: app.getLoginItemSettings().openAtLogin,
  });
  let pushTimer = null;
  const pushState = () => {
    if (pushTimer || quitting) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      if (panel.isDestroyed()) return;
      panel.webContents.send('state', state());
      const playing = manager.snapshot().speakers.filter((s) => s.state === 'playing').map((s) => s.name);
      tray.setImage(asset(playing.length ? 'cast-connected.png' : 'cast.png'));
      tray.setToolTip(playing.length ? `${TITLE}: playing on ${playing.join(', ')}`.slice(0, 127) : TITLE);
    }, 50);
  };
  manager.on('change', pushState);

  const actions = {
    state,
    cast: (id) => manager.cast(id),
    stop: (id) => manager.stop(id),
    volume: (id, level) => manager.setVolume(id, level),
    mute: (id, muted) => manager.setMuted(id, muted),
    rename: (id, name) => manager.rename(id, name),
    add: (host) => manager.addManual(host),
    remove: (id) => manager.removeManual(id),
    sync: () => manager.echoSync(),
    copy: (text) => clipboard.writeText(text),
    set: (key, value) => {
      if (key === 'openAtLogin') app.setLoginItemSettings({ openAtLogin: Boolean(value) });
      else if (['resume', 'muteLocal', 'shortcuts', 'source'].includes(key)) manager.updateSettings({ [key]: value });
      pushState();
    },
  };
  ipcMain.handle('action', async (event, name, ...args) => {
    if (event.sender !== panel.webContents || !Object.hasOwn(actions, name)) throw new Error('Not allowed');
    try {
      return { value: await actions[name](...args) };
    } catch (err) {
      return { error: err.message };
    }
  });

  // ---- Settings and shortcuts ---------------------------------------------------

  const applyShortcuts = () => {
    globalShortcut.unregisterAll();
    if (!manager.settings.shortcuts) return;
    globalShortcut.register('CommandOrControl+Alt+U', () => manager.stepVolume(1));
    globalShortcut.register('CommandOrControl+Alt+D', () => manager.stepVolume(-1));
    globalShortcut.register('CommandOrControl+Alt+M', () => manager.toggleMute());
  };
  let applied = { ...manager.settings };
  manager.on('settings', (next) => {
    saveSettings(settingsFile, next);
    if (next.shortcuts !== applied.shortcuts) applyShortcuts();
    if (next.source !== applied.source || next.muteLocal !== applied.muteLocal) configureCapture();
    applied = { ...next };
  });
  applyShortcuts();

  app.on('window-all-closed', () => {}); // the tray keeps the app alive
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    // Give the speakers their stop message and Windows its sound back, but never hang.
    const stopped = new Promise((resolve) => { onCaptureStopped = resolve; });
    configureCapture();
    const done = Promise.all([stopped, manager.shutdown()]);
    Promise.race([done, new Promise((r) => setTimeout(r, 3000))]).finally(() => app.exit(0));
  });

  openCapture();
  manager.start();
  if (firstRun) panel.once('ready-to-show', showPanel);
}

function recoverFromCrash(marker) {
  if (!fs.existsSync(marker)) return;
  if (process.platform === 'win32') {
    const script = app.isPackaged ? path.join(process.resourcesPath, 'unmute.ps1') : path.join(__dirname, 'unmute.ps1');
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true }, () => {});
  }
  fs.rmSync(marker, { force: true });
}
