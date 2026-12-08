const {
  app, BrowserWindow, ipcMain, desktopCapturer, screen, dialog, shell,
  globalShortcut, session, safeStorage, powerSaveBlocker, systemPreferences, Menu,
} = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const { spawn } = require('child_process');
const { pathToFileURL, fileURLToPath } = require('url');
const { Mde, publicState } = require('./mde');
const { Transcriber, checkKey, TRANSCRIPT_FILE, TEXTS_FILE } = require('./transcribe');
const PKG = require('./package.json');

// 'stable' is the installed app; a 'beta' build installs side by side with it
// (own name, settings and temp files) and 'dev' is `npm start`.
const CHANNEL = app.isPackaged ? (PKG.channel || 'stable') : 'dev';
// Honk! was called "Gravador de Aulas" (its 2.0 test builds, "Gravador de
// Aulas Beta"): what those left on this computer is taken over on the first run.
const EARLIER_NAMES = ['Gravador de Aulas Beta', 'Gravador de Aulas'];
const tmpPath = (name) => path.join(os.tmpdir(), CHANNEL === 'stable' ? name : `${name}-${CHANNEL}`);

const MDE_DEFAULT_URL = 'https://wzdnpbinsxcbdosyaksz.supabase.co/functions/v1/lesson-upload-api';

// macOS. (In development, GRAVADOR_FAKE_MAC=1 makes Windows take the Mac's
// paths that do not need the Mac itself: layout, menu, the computer's sound.)
const REAL_MAC = process.platform === 'darwin';
const MAC = REAL_MAC || (!app.isPackaged && !!process.env.GRAVADOR_FAKE_MAC);

if (process.platform === 'win32') app.setAppUserModelId(`com.agenciadebolso.honk${CHANNEL === 'stable' ? '' : `.${CHANNEL}`}`);
// The Mac hands the computer's sound over with a screen share: the pieces of
// Chromium that do it, by the names they have had (an unknown name is ignored).
if (MAC) app.commandLine.appendSwitch('enable-features', 'MacLoopbackAudioForScreenShare,MacSckSystemAudioLoopbackOverride,MacCatapSystemAudioLoopbackCapture');
// The level meters and the audio mix must run before the user clicks anything.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Chromium's "window is covered" detection sometimes misfires (multi-monitor,
// overlay windows) and drops the editor preview to ~1 fps.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();

const ICON = path.join(__dirname, 'build', 'icon.png');
const SETTINGS_FILE = () => path.join(app.getPath('userData'), 'settings.json');

// First run under this name: start from what the earlier app left here
// (layouts, intro and transition clips, logo, preferences, the MDE and OpenAI
// keys, what the editor learned). Its folder is only read. The keys are
// encrypted with a key Windows keeps in "Local State", so that file comes
// along; this runs before Chromium opens it.
function adoptEarlierData() {
  const mine = app.getPath('userData');
  if (fs.existsSync(path.join(mine, 'settings.json')) || fs.existsSync(path.join(mine, 'settings.json.bak'))) return false;
  let roots = [];
  if (CHANNEL === 'dev') roots = process.env.GRAVADOR_ADOPT_FROM ? [process.env.GRAVADOR_ADOPT_FROM] : [];
  else roots = [...(CHANNEL === 'beta' ? ['Honk!'] : []), ...EARLIER_NAMES].map((n) => path.join(app.getPath('appData'), n));
  for (const from of roots) {
    const file = path.join(from, 'settings.json');
    if (path.resolve(from) === path.resolve(mine) || !fs.existsSync(file)) continue;
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.mkdirSync(mine, { recursive: true });
      let keys = false;
      try {
        fs.copyFileSync(path.join(from, 'Local State'), path.join(mine, 'Local State'));
        keys = true;
      } catch { /* no key file: the keys are typed in again */ }
      if (!keys) {
        delete s.mdeKeyEnc;
        delete s.openaiKeyEnc;
      }
      for (const dir of ['intro', 'Local Storage']) {
        try {
          fs.cpSync(path.join(from, dir), path.join(mine, dir), { recursive: true, filter: (p) => path.basename(p) !== 'LOCK' });
        } catch { /* not there */ }
      }
      const prefs = { ...(s.prefs || {}) };
      for (const key of ['intro', 'introV', 'transition', 'transitionV', 'logo']) {
        const it = prefs[key];
        if (!it || !it.path || !it.path.startsWith(from + path.sep)) continue;
        const dest = path.join(mine, path.relative(from, it.path));
        const query = String(it.url || '').split('?')[1];
        prefs[key] = { ...it, path: dest, url: pathToFileURL(dest).href + (query ? `?${query}` : '') };
      }
      fs.writeFileSync(path.join(mine, 'settings.json'), JSON.stringify({ ...s, prefs }, null, 2));
      return true;
    } catch { /* unreadable: the next one, or the bundled defaults */ }
  }
  return false;
}
if (gotLock) adoptEarlierData();

let mainWin = null;
let barWin = null;
let recording = false;     // true from the countdown until the file is finalized
let quitAfterFinish = false;

// ---------------------------------------------------------------- settings

let settingsCache = null;
let settingsTimer = null;

function readSettings() {
  if (settingsCache) return settingsCache;
  const file = SETTINGS_FILE();
  for (const f of [file, `${file}.bak`]) {
    try {
      const s = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (!s || typeof s !== 'object') throw new Error('empty');
      settingsCache = s;
      // settings that opened fine: what to go back to if the file is ever damaged
      if (f === file) fsp.copyFile(file, `${file}.bak`).catch(() => {});
      return settingsCache;
    } catch { /* missing or damaged: the copy */ }
  }
  settingsCache = {};
  return settingsCache;
}

// Written to a side file and swapped in: a crash or a power cut in the middle
// can no longer leave half a settings file (layouts, keys and clips with it).
let settingsWrite = Promise.resolve();
let settingsClosed = false;
function writeSettingsSoon() {
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => {
    settingsTimer = null;
    const file = SETTINGS_FILE();
    const data = JSON.stringify(settingsCache, null, 2);
    settingsWrite = settingsWrite.catch(() => {}).then(async () => {
      if (settingsClosed) return;
      try {
        await fsp.writeFile(`${file}.tmp`, data);
        if (!settingsClosed) await fsp.rename(`${file}.tmp`, file);
      } catch {
        if (!settingsClosed) await fsp.writeFile(file, data).catch(() => {});
      }
    });
  }, 300);
}

// On the way out: what changed in the last moments is not lost.
function flushSettings() {
  settingsClosed = true;
  if (!settingsTimer || !settingsCache) return;
  clearTimeout(settingsTimer);
  settingsTimer = null;
  const file = SETTINGS_FILE();
  const data = JSON.stringify(settingsCache, null, 2);
  try {
    fs.writeFileSync(`${file}.out`, data);
    fs.renameSync(`${file}.out`, file);
  } catch {
    try { fs.writeFileSync(file, data); } catch { /* nothing more to try */ }
  }
}

// The app keeps itself out of what it records: the studio, the recording bar
// and the zoom frame. For a video about the app itself, Configurações →
// Gravação lets them show. The script and the area picker never do.
function shownInRecording() {
  return !!(readSettings().prefs || {}).showInRecording;
}

function applyCaptureVisibility() {
  const hide = !shownInRecording();
  for (const w of [mainWin, barWin, zoomWin]) if (w && !w.isDestroyed()) w.setContentProtection(hide);
}

// Lessons recorded before the app was renamed stay where they are.
let outDirDefault = null;
function defaultOutDir() {
  if (!outDirDefault) {
    const videos = app.getPath('videos');
    const earlier = path.join(videos, 'Gravador de Aulas');
    outDirDefault = fs.existsSync(earlier) ? earlier : path.join(videos, 'Honk');
  }
  return outDirDefault;
}

// ---------------------------------------------------------------- windows

function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    backgroundColor: '#0c0d11',
    title: PKG.productName,
    icon: ICON,
    // Windows draws its buttons over the top right; the Mac keeps its three on the left
    ...(MAC
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 15 } }
      : { titleBarStyle: 'hidden', titleBarOverlay: { color: '#0c0d11', symbolColor: '#a9afbd', height: 44 } }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });

  // Keep the studio itself out of the recording (and out of its own preview),
  // unless it was asked to show (a video about the app).
  mainWin.setContentProtection(!shownInRecording());
  if (!MAC) mainWin.removeMenu(); // the Mac's menu is the bar at the top of the screen (setMacMenu)
  mainWin.loadFile(path.join(__dirname, 'src', 'index.html'));
  mainWin.once('ready-to-show', () => {
    if (CHANNEL === 'dev' && process.env.GRAVADOR_OFFSCREEN) {
      // automated tests: a normal, painting window that is invisible, takes
      // no focus and lets every click through
      mainWin.setBounds({ x: 0, y: 0, width: 1600, height: 900 });
      mainWin.setOpacity(0);
      mainWin.setIgnoreMouseEvents(true);
      mainWin.setFocusable(false);
      mainWin.setSkipTaskbar(true);
      mainWin.showInactive();
      return;
    }
    mainWin.maximize();
    mainWin.show();
  });

  mainWin.on('close', (e) => {
    if (recording) {
      e.preventDefault();
      const choice = dialog.showMessageBoxSync(mainWin, {
        type: 'warning',
        buttons: ['Parar e salvar', 'Continuar gravando'],
        defaultId: 0,
        cancelId: 1,
        title: 'Gravação em andamento',
        message: 'Uma gravação está em andamento.',
        detail: 'Deseja parar e salvar o vídeo antes de sair?',
      });
      if (choice === 0) {
        quitAfterFinish = true;
        sendMain('hotkey', 'stop');
      }
      return;
    }
    // An export under way would be thrown away (and used to keep running, hidden).
    if (exportRun) {
      e.preventDefault();
      const choice = dialog.showMessageBoxSync(mainWin, {
        type: 'warning',
        buttons: ['Continuar exportando', 'Cancelar a exportação e sair'],
        defaultId: 0,
        cancelId: 0,
        title: 'Exportação em andamento',
        message: 'Um vídeo está sendo exportado.',
        detail: 'Se sair agora, a exportação é cancelada. A gravação e os cortes continuam salvos: dá para exportar de novo depois.',
      });
      if (choice === 1) {
        const running = exportRun;
        exportCancelled = true;
        for (const proc of exportProcs) proc.kill();
        // once its unfinished files are cleared away
        running.catch(() => {}).finally(() => { if (mainWin && !mainWin.isDestroyed()) mainWin.destroy(); });
      }
    }
  });

  mainWin.on('focus', syncShortcuts);
  mainWin.on('blur', syncShortcuts);
  // Minimized with nothing being recorded, the studio lets go of the camera,
  // the microphone and the screen capture (the page decides when).
  mainWin.on('minimize', () => sendMain('ui:away', true));
  mainWin.on('restore', () => sendMain('ui:away', false));
  mainWin.on('show', () => sendMain('ui:away', false));

  mainWin.on('closed', () => {
    mainWin = null;
    if (keepAwakeId != null) { powerSaveBlocker.stop(keepAwakeId); keepAwakeId = null; }
    // The helper windows (toolbar, script, zoom frame, area picker) only serve
    // the studio: a hidden one left behind kept the app running with no
    // window, and opening it again then did nothing.
    for (const w of [scriptWin, barWin, zoomWin, regionWin]) if (w && !w.isDestroyed()) w.destroy();
    app.quit();
  });
}

// Above everything, full-screen programs included (on the Mac that takes one more step).
function overEverything(win) {
  win.setAlwaysOnTop(true, 'screen-saver');
  if (REAL_MAC) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
}

// The Mac's menu bar. Without an Edit menu, copy and paste do not work in the
// text fields. Undo and redo go to the page, which knows whether a text is
// being typed or the lesson or the layout is what should go back.
function setMacMenu() {
  const send = (cmd) => () => sendMain('menu', cmd);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    {
      label: 'Editar',
      submenu: [
        { label: 'Desfazer', accelerator: 'CmdOrCtrl+Z', click: send('undo') },
        { label: 'Refazer', accelerator: 'Shift+CmdOrCtrl+Z', click: send('redo') },
        { type: 'separator' },
        { role: 'cut', label: 'Recortar' },
        { role: 'copy', label: 'Copiar' },
        { role: 'paste', label: 'Colar' },
        { role: 'selectAll', label: 'Selecionar tudo' },
      ],
    },
    { role: 'windowMenu' },
  ]));
}

function sendMain(channel, payload) {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(channel, payload);
}

function sendBar(channel, payload) {
  if (barWin && !barWin.isDestroyed()) barWin.webContents.send(channel, payload);
}

function activeDisplay() {
  if (mainWin && !mainWin.isDestroyed()) {
    return screen.getDisplayMatching(mainWin.getBounds());
  }
  return screen.getPrimaryDisplay();
}

const BAR_SIZE = { width: 820, height: 96 };
const COUNTDOWN_SIZE = { width: 300, height: 300 };

function ensureBarWindow() {
  if (barWin && !barWin.isDestroyed()) return barWin;
  barWin = new BrowserWindow({
    ...COUNTDOWN_SIZE,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    icon: ICON,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });
  overEverything(barWin);
  barWin.setContentProtection(!shownInRecording());
  barWin.loadFile(path.join(__dirname, 'src', 'toolbar.html'));
  barWin.on('closed', () => { barWin = null; });
  return barWin;
}

function placeBar(mode) {
  const wa = activeDisplay().workArea;
  if (mode === 'countdown') {
    barWin.setBounds({
      x: Math.round(wa.x + (wa.width - COUNTDOWN_SIZE.width) / 2),
      y: Math.round(wa.y + (wa.height - COUNTDOWN_SIZE.height) / 2),
      ...COUNTDOWN_SIZE,
    });
  } else {
    barWin.setBounds({
      x: Math.round(wa.x + (wa.width - BAR_SIZE.width) / 2),
      y: Math.round(wa.y + wa.height - BAR_SIZE.height - 16),
      ...BAR_SIZE,
    });
  }
}

async function showBar(mode, payload) {
  const win = ensureBarWindow();
  if (win.webContents.isLoading()) {
    await new Promise((r) => win.webContents.once('did-finish-load', r));
  }
  placeBar(mode);
  sendBar('bar:mode', { mode, ...payload });
  win.showInactive();
}

function hideBar() {
  if (barWin && !barWin.isDestroyed()) barWin.hide();
}

// ---------------------------------------------------------------- shortcuts

// A controller (an Ulanzi Dial, a macro pad) sends keys that no keyboard has,
// F13 to F23, so they never clash with another program. What each one does
// depends on what the studio is doing, recording or editing (see app.js).
const CONTROLLER = [
  ['F13', 'dial:left'], ['F14', 'dial:right'], ['F15', 'dial:press'],
  ['F16', 'dial:hold-left'], ['F17', 'dial:hold-right'], // pressed and turned
  ['F18', 'ctl:a-left'], ['F19', 'ctl:a-right'], // a button held, the dial turned
  ['F20', 'ctl:b-left'], ['F21', 'ctl:b-right'],
  ['F22', 'ctl:c'], ['F23', 'ctl:d'],
];

const SHORTCUTS = [
  ...CONTROLLER,
  ['Alt+Shift+R', 'record'],
  ['Alt+Shift+P', 'pause'],
  ['Alt+Shift+M', 'mark'],
  ['Alt+Shift+Z', 'zoom'],
  ['Alt+Shift+T', 'transition'],
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [`Alt+Shift+${n}`, `layout:${n - 1}`]),
];

function registerShortcuts() {
  for (const [accel, name] of SHORTCUTS) {
    if (globalShortcut.isRegistered(accel)) continue;
    try {
      globalShortcut.register(accel, () => sendMain('hotkey', name));
    } catch { /* another app owns it; the in-app buttons still work */ }
  }
}

// A beta/dev copy must not take the installed app's shortcuts: it holds them
// only while its window is focused or it is recording.
function syncShortcuts() {
  if (CHANNEL === 'stable') return;
  if (recording || (mainWin && !mainWin.isDestroyed() && mainWin.isFocused())) registerShortcuts();
  else globalShortcut.unregisterAll();
}

// ---------------------------------------------------------------- recording files

let rec = null; // { tempPath, finalPath, stream, writing }

// "2026-11-14 12h01": the date part of a lesson's folder ("<name> - <date>").
function stampOf(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}h${p(d.getMinutes())}`;
}

// The date part a lesson's folder keeps when the lesson is renamed.
function folderStamp(folder, proj) {
  const name = path.basename(folder);
  const now = /\s-\s(\d{4}-\d{2}-\d{2} \d{2}h\d{2}(?: \(\d+\))?)$/.exec(name);
  if (now) return now[1];
  const old = /^Aula (\d{4}-\d{2}-\d{2}) (\d{2})h(\d{2})m/.exec(name); // folders made before names were asked
  if (old) return `${old[1]} ${old[2]}h${old[3]}`;
  const d = new Date(proj && proj.createdAt);
  return Number.isNaN(d.getTime()) ? '' : stampOf(d);
}

function timestampName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `Aula ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}h${p(d.getMinutes())}m${p(d.getSeconds())}s`;
}

function uniquePath(dir, base, ext) {
  let candidate = path.join(dir, `${base}${ext}`);
  let i = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base} (${i})${ext}`);
    i += 1;
  }
  return candidate;
}

function ffmpegPath() {
  try {
    const p = require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');
    if (fs.existsSync(p)) return p;
  } catch { /* fall through */ }
  return 'ffmpeg';
}

// Every ffmpeg started here is kept track of: none is left running (hidden,
// using the processor) after the app closes.
const liveProcs = new Set();
function startFfmpeg(args) {
  const proc = spawn(ffmpegPath(), args, { windowsHide: true });
  liveProcs.add(proc);
  const gone = () => liveProcs.delete(proc);
  proc.once('close', gone);
  proc.once('error', gone);
  return proc;
}

function runFfmpeg(args, { low = false } = {}) {
  return new Promise((resolve, reject) => {
    const proc = startFfmpeg(args);
    // Background jobs (previews, thumbnails) must never slow down a recording.
    if (low) try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* exited */ }
    let err = '';
    proc.stderr.on('data', (d) => { err = (err + d.toString()).slice(-4000); });
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err || `ffmpeg saiu com código ${code}`))));
  });
}

function closeStream(stream) {
  return new Promise((resolve) => {
    if (!stream || stream.closed) return resolve();
    stream.end(resolve);
  });
}

// ---------------------------------------------------------------- media + export

const createdFiles = new Set();
const exportProcs = new Set();
let exportCancelled = false;
let exportRun = null; // the export under way, if any

const IMAGE_EXT = /\.(png|jpe?g|webp|bmp)$/i;

function probe(file) {
  return new Promise((resolve) => {
    const proc = startFfmpeg(['-hide_banner', '-i', file]);
    let err = '';
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.on('error', () => resolve({ duration: 0, hasAudio: false, hasVideo: false }));
    proc.on('close', () => {
      const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
      const v = /Stream #\d+:\d+[^\n]*: Video: [^\n]*?(\d{2,5})x(\d{2,5})/.exec(err);
      resolve({
        duration: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0,
        hasVideo: !!v,
        hasAudio: /Stream #\d+:\d+[^\n]*: Audio:/.test(err),
        width: v ? Number(v[1]) : 0,
        height: v ? Number(v[2]) : 0,
        isImage: IMAGE_EXT.test(file),
      });
    });
  });
}

// ---------------------------------------------------------------- editor cache
// Light preview video, waveform and thumbnails survive restarts (opening a
// lesson again is instant); the least recently used go once the cap is passed.

const CACHE_CAP = 6e9;
const cacheDir = () => path.join(app.getPath('userData'), 'previas');

async function cacheEntry(kind, file, ext) {
  const st = await fsp.stat(file);
  const hash = require('crypto').createHash('sha1').update(`${kind}|${path.normalize(file)}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 16);
  await fsp.mkdir(cacheDir(), { recursive: true });
  const p = path.join(cacheDir(), `${hash}-${kind}${ext}`);
  const now = new Date();
  if (fs.existsSync(p)) fsp.utimes(p, now, now).catch(() => {}); // most recently used
  return p;
}

async function trimCache() {
  const dir = cacheDir();
  const items = [];
  for (const n of await fsp.readdir(dir).catch(() => [])) {
    const p = path.join(dir, n);
    const st = await fsp.stat(p).catch(() => null);
    if (!st) continue;
    if (n.includes('.part')) { await fsp.rm(p, { recursive: true, force: true }).catch(() => {}); continue; }
    let size = st.size;
    if (st.isDirectory()) {
      for (const f of await fsp.readdir(p).catch(() => [])) size += (await fsp.stat(path.join(p, f)).catch(() => ({ size: 0 }))).size;
    }
    items.push({ p, size, t: st.mtimeMs });
  }
  let total = items.reduce((a, b) => a + b.size, 0);
  for (const it of items.sort((a, b) => a.t - b.t)) {
    if (total <= CACHE_CAP) break;
    await fsp.rm(it.p, { recursive: true, force: true }).catch(() => {});
    total -= it.size;
  }
}

// One job per output at a time (opening the same lesson twice shares it).
const jobs = new Map();
function once(key, fn) {
  if (!jobs.has(key)) jobs.set(key, fn().finally(() => jobs.delete(key)));
  return jobs.get(key);
}

// kind: 'onda' (loudness: the waveform and the pauses) or 'timbre' (the
// voice's fingerprint, for the hesitation finder). Opening a lesson only needs
// the loudness, which is quick to read; the fingerprint costs many times as
// much and is made the first time hesitations are looked for.
async function cachedAudio(file, kind) {
  const out = { onda: await cacheEntry('onda', file, '.f32'), timbre: await cacheEntry('timbre', file, '.f32') };
  if (fs.existsSync(out[kind])) {
    const b = await fsp.readFile(out[kind]);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
  }
  const full = kind === 'timbre';
  const res = await once(`${out.onda}|${full}`, async () => {
    const { rms, timbre } = await waveform(file, full);
    for (const [k, buf] of [['onda', rms], ['timbre', timbre]]) {
      if (!buf || (k !== kind && fs.existsSync(out[k]))) continue;
      const part = `${out[k]}.${full ? 'b' : 'a'}.part`;
      await fsp.writeFile(part, Buffer.from(buf));
      await fsp.rename(part, out[k]);
    }
    return { onda: rms, timbre };
  });
  return res[kind];
}

// Light copy for the editor's players: small, video only, a keyframe every
// half second, so every seek takes a few milliseconds.
async function proxyFor(file) {
  const out = await cacheEntry('previa', file, '.mp4');
  if (fs.existsSync(out)) return out;
  return once(out, async () => {
    const tmpOut = `${out}.part.mp4`;
    await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-hwaccel', 'auto', '-i', file, '-map', '0:v:0', '-an',
      '-vf', "scale='if(gt(iw,ih),-2,480)':'if(gt(iw,ih),480,-2)':flags=fast_bilinear",
      '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'fastdecode', '-g', '15', '-keyint_min', '15', '-sc_threshold', '0', '-bf', '0',
      '-crf', '30', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', tmpOut], { low: true });
    await fsp.rename(tmpOut, out);
    return out;
  });
}

// Thumbnail sheets (10x10 per image) for the timeline's hover preview and
// filmstrip: no second video decoder is needed while editing.
async function thumbsFor(src, duration) {
  const file = src.startsWith('file:') ? fileURLToPath(src) : src;
  const dir = await cacheEntry('miniaturas', file, '');
  const interval = Math.max(1, Math.ceil(duration / 3000));
  const info = await probe(file);
  const land = (info.width || 16) >= (info.height || 9);
  const cw = land ? 160 : Math.round((160 * info.width) / info.height / 2) * 2;
  const ch = land ? Math.round((160 * info.height) / info.width / 2) * 2 : 160;
  const result = () => ({
    interval, cols: 10, rows: 10, w: cw, h: ch,
    sheets: fs.readdirSync(dir).filter((n) => n.endsWith('.jpg')).sort().map((n) => pathToFileURL(path.join(dir, n)).href),
  });
  if (fs.existsSync(path.join(dir, 'pronto'))) return result();
  return once(dir, async () => {
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.mkdir(dir, { recursive: true });
    await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-skip_frame', 'nokey', '-i', file, '-map', '0:v:0', '-an',
      '-vf', `fps=1/${interval},scale=${cw}:${ch}:flags=fast_bilinear,tile=10x10`, '-q:v', '6', path.join(dir, '%04d.jpg')], { low: true });
    await fsp.writeFile(path.join(dir, 'pronto'), '');
    return result();
  });
}

// Timbre fingerprint: 12 MFCCs from 24 mel bands of a 512-point FFT.
const TIMBRE = (() => {
  const N = 512;
  const SR = 16000;
  const BANDS = 24;
  const rev = new Uint16Array(N);
  for (let i = 0, j = 0; i < N; i++) {
    rev[i] = j;
    let bit = N >> 1;
    while (j & bit) { j ^= bit; bit >>= 1; }
    j |= bit;
  }
  const cos = new Float64Array(N / 2);
  const sin = new Float64Array(N / 2);
  for (let i = 0; i < N / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / N); sin[i] = -Math.sin((2 * Math.PI * i) / N); }
  const hann = new Float64Array(320);
  for (let i = 0; i < 320; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 319);
  const mel = (f) => 2595 * Math.log10(1 + f / 700);
  const hz = (m) => 700 * (10 ** (m / 2595) - 1);
  const edges = [];
  for (let b = 0; b < BANDS + 2; b++) edges.push((hz(mel(100) + ((mel(7600) - mel(100)) * b) / (BANDS + 1)) * N) / SR);
  const dct = [];
  for (let k = 1; k <= 12; k++) dct.push(Float64Array.from({ length: BANDS }, (_, m) => Math.cos((Math.PI * k * (m + 0.5)) / BANDS)));
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const energy = new Float64Array(BANDS);
  return function frame(x, off, out, o) {
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < 320; i++) re[rev[i]] = x[off + i] * hann[i];
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1;
      const step = N / size;
      for (let i = 0; i < N; i += size) {
        for (let j = 0; j < half; j++) {
          const a = i + j;
          const b = a + half;
          const wr = cos[j * step];
          const wi = sin[j * step];
          const tr = re[b] * wr - im[b] * wi;
          const ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
    for (let b = 0; b < BANDS; b++) {
      let e = 1e-10;
      const lo = edges[b];
      const mid = edges[b + 1];
      const hi = edges[b + 2];
      for (let k = Math.ceil(lo); k < hi && k < N / 2; k++) {
        const w = k < mid ? (k - lo) / (mid - lo) : (hi - k) / (hi - mid);
        e += w * (re[k] * re[k] + im[k] * im[k]);
      }
      energy[b] = Math.log(e);
    }
    for (let k = 0; k < 12; k++) {
      let c = 0;
      for (let m = 0; m < BANDS; m++) c += energy[m] * dct[k][m];
      out[o + k] = c;
    }
  };
})();

// One pass over the audio (mono, 16 kHz) in 20 ms steps: loudness (RMS) for
// the waveform and pause detection and, when asked for, the timbre
// fingerprint used to find hesitations ("ééé", "ããã").
function waveform(file, withTimbre = true) {
  return new Promise((resolve, reject) => {
    const BIN = 320; // 20 ms at 16 kHz: high enough to "hear" sibilants like a final "s"
    const proc = startFfmpeg(['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1']);
    const rms = [];
    const timbre = [];
    const block = new Float32Array(BIN);
    const fp = new Float32Array(12);
    let n = 0;
    let rest = Buffer.alloc(0);
    const flush = (len) => {
      let acc = 0;
      for (let i = 0; i < len; i++) acc += block[i] * block[i];
      rms.push(Math.sqrt(acc / len));
      if (!withTimbre) return;
      if (len < BIN) block.fill(0, len);
      TIMBRE(block, 0, fp, 0);
      timbre.push(...fp);
    };
    proc.stdout.on('data', (chunk) => {
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const count = buf.length >> 2;
      // the samples, copied onto a 4-byte boundary so they are read as floats at once
      const f = new Float32Array(count);
      new Uint8Array(f.buffer).set(buf.subarray(0, count * 4));
      for (let i = 0; i < count; i++) {
        block[n++] = f[i];
        if (n === BIN) { flush(BIN); n = 0; }
      }
      rest = buf.subarray(count * 4);
    });
    proc.on('error', reject);
    proc.on('close', () => {
      if (n) flush(n);
      resolve({ rms: new Float32Array(rms).buffer, timbre: withTimbre ? new Float32Array(timbre).buffer : null });
    });
  });
}

// Lip-sync calibration. The person claps a few times in front of the camera:
// each clap is a sharp click in the audio and, on video, the frame where the
// hands meet (the motion stops at once). The median gap between the two is
// the camera's delay exactly as it ends up in a recorded file.
async function measureSync(file) {
  const W = 64;
  const H = 36;
  const SR = 8000;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gravador-sync-'));
  const aFile = path.join(dir, 'a.f32');
  const vFile = path.join(dir, 'v.gray');
  try {
    // Both outputs share the file's timeline: the audio is padded to start at 0,
    // and showinfo prints each frame's time on that same clock.
    const log = await new Promise((resolve, reject) => {
      const proc = startFfmpeg(['-hide_banner', '-y', '-i', file,
        '-map', '0:a:0', '-af', `aresample=${SR}:async=1:first_pts=0`, '-ac', '1', '-f', 'f32le', aFile,
        '-map', '0:v:0', '-vf', `scale=${W}:${H},format=gray,showinfo`, '-fps_mode', 'passthrough', '-f', 'rawvideo', vFile,
      ]);
      let err = '';
      proc.stderr.on('data', (d) => { err += d.toString(); });
      proc.on('error', reject);
      proc.on('close', (code) => (code === 0 ? resolve(err) : reject(new Error(lastLines(err)))));
    });
    const pts = [...log.matchAll(/pts_time:\s*(-?[\d.]+)/g)].map((x) => Number(x[1]));
    const aBuf = await fsp.readFile(aFile);
    const a = new Float32Array(aBuf.buffer.slice(aBuf.byteOffset, aBuf.byteOffset + aBuf.length - (aBuf.length % 4)));
    const v = await fsp.readFile(vFile);
    const px = W * H;
    const n = Math.min(pts.length, Math.floor(v.length / px));
    if (n < 30 || a.length < SR) throw new Error('A gravação de teste ficou curta demais.');

    // Claps: 5 ms blocks far louder than the background and than what came just before.
    const B = SR / 200;
    const peaks = [];
    for (let i = 0; i + B <= a.length; i += B) {
      let top = 0;
      for (let j = i; j < i + B; j++) top = Math.max(top, Math.abs(a[j]));
      peaks.push(top);
    }
    const sorted = [...peaks].sort((x, y) => x - y);
    const floor = sorted[Math.floor(sorted.length / 2)];
    const top = sorted[sorted.length - 1];
    if (top < 0.05 || top < floor * 8) throw new Error('Não ouvi as palmas. Bata palmas mais forte, perto do microfone.');
    const claps = [];
    const order = peaks.map((_, i) => i).filter((i) => peaks[i] >= Math.max(top * 0.3, floor * 8)).sort((x, y) => peaks[y] - peaks[x]);
    for (const i of order) {
      if (claps.some((c) => Math.abs(c - i * B) < SR * 0.3)) continue;
      const p = peaks[i];
      let on = Math.max(0, i * B - SR * 0.03);
      while (on < i * B + B && Math.abs(a[on]) < p * 0.3) on++;
      let pre = 0;
      const p0 = Math.max(0, on - SR * 0.06);
      const p1 = Math.max(p0 + 1, on - SR * 0.01);
      for (let j = p0; j < p1; j++) pre += Math.abs(a[j]);
      if (p > (pre / (p1 - p0)) * 8) claps.push(on); // a clap starts out of (near) silence; speech does not
    }

    // Motion: mean change from one frame to the next.
    const E = new Float64Array(n);
    for (let k = 1; k < n; k++) {
      let s = 0;
      for (let j = 0, o = k * px, q = o - px; j < px; j++) s += Math.abs(v[o + j] - v[q + j]);
      E[k] = s / px;
    }
    // For each clap, the frame after which the motion stops most sharply is
    // the first one showing the hands together; they met half a frame earlier.
    const gaps = [];
    for (const on of claps) {
      const ta = on / SR;
      let best = -1;
      let drop = 0;
      for (let k = 1; k < n - 1; k++) {
        if (pts[k] < ta - 0.03 || pts[k] > ta + 0.45) continue;
        const d = E[k] - E[k + 1];
        if (d > drop) { drop = d; best = k; }
      }
      if (best > 0 && drop > 1.5) gaps.push(pts[best] - (pts[best] - pts[best - 1]) / 2 - ta);
    }
    gaps.sort((x, y) => x - y);
    const med = gaps[Math.floor(gaps.length / 2)];
    const agree = gaps.filter((g) => Math.abs(g - med) < 0.06);
    if (agree.length < 2) throw new Error('Não consegui ver as palmas na câmera. Deixe as mãos bem visíveis e bata palmas devagar, com pausas.');
    const ms = Math.round((agree.reduce((s, g) => s + g, 0) / agree.length) * 1000);
    return { ms: Math.max(0, ms), claps: agree.length };
  } finally {
    fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Blur boxes: when does what is inside a box of the picture show up, and when
// does it change? Read from the light preview copy (a keyframe every half
// second, so only those are decoded) a little at a time: a minute each way
// first, further only while the box still looks the same. Video times.
async function regionSpan({ file, preview, t, rect, duration }) {
  let src = preview && fs.existsSync(preview) ? preview : null;
  if (!src) {
    const p = await cacheEntry('previa', file, '.mp4').catch(() => null);
    if (p && fs.existsSync(p)) src = p;
  }
  const light = !!src;
  if (!src) src = file; // no light copy yet: the original, over a shorter stretch
  const RATE = 2;
  const CW = 128;
  const CH = 32;
  const SIZE = CW * CH;
  const f = (v) => Math.min(1, Math.max(0, Number(v) || 0)).toFixed(5);
  const crop = `crop=max(2\\,iw*${f(rect.w)}):max(2\\,ih*${f(rect.h)}):iw*${f(rect.x)}:ih*${f(rect.y)}`;
  // The box, small and gray, RATE times a second from `from` for `len` s.
  const grab = (from, len) => new Promise((resolve, reject) => {
    const proc = startFfmpeg([
      '-v', 'error', ...(light ? ['-skip_frame', 'nokey'] : []), '-ss', from.toFixed(3), '-i', src, '-t', len.toFixed(3), '-an',
      '-vf', `fps=${RATE},${crop},scale=${CW}:${CH}:flags=area,format=gray`, '-f', 'rawvideo', 'pipe:1',
    ]);
    const chunks = [];
    let err = '';
    proc.stdout.on('data', (d) => chunks.push(d));
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0 || chunks.length ? resolve(Buffer.concat(chunks)) : reject(new Error(lastLines(err)))));
  });
  const first = await grab(t, 1);
  if (first.length < SIZE) return null;
  const ref = Buffer.from(first.subarray(0, SIZE));
  // Changed: much of what is written in the box is different from when it was
  // drawn. Measured against the "ink" (pixels off the background), since a
  // key is thin text on a plain background; the mouse passing over or a
  // blinking cursor change only a little of it.
  const bg = [...ref].sort((x, y) => x - y)[SIZE >> 1];
  let ink = 0;
  for (let k = 0; k < SIZE; k++) if (Math.abs(ref[k] - bg) > 24) ink++;
  const base = Math.max(ink, SIZE * 0.04);
  const differs = (buf, i) => {
    let c = 0;
    const o = i * SIZE;
    for (let k = 0; k < SIZE; k++) if (Math.abs(buf[o + k] - ref[k]) > 24) c++;
    return c / base > 0.4;
  };
  const end = duration || Infinity;
  // A change that undoes itself within 4 s (a menu or a tooltip over it, a
  // quick scroll and back) does not end it: the same thing is still there.
  const comesBack = (D, i, dir) => {
    for (let k = 1; k <= 8; k++) {
      const j = i + dir * k;
      if (j - 2 < 0 || j + 2 >= D.length) return false;
      if (!D[j] && !D[j + dir] && !D[j + 2 * dir]) return true;
    }
    return false;
  };
  // Forward: it has changed when 3 samples in a row (1.5 s) differ.
  let stop = null;
  let from = t;
  for (const len of light ? [60, 240, 600] : [60]) {
    const buf = await grab(from, len);
    const n = Math.floor(buf.length / SIZE);
    const D = Array.from({ length: n }, (_, i) => differs(buf, i));
    for (let i = 0; i + 2 < n && stop == null; i++) {
      if (D[i] && D[i + 1] && D[i + 2] && !comesBack(D, i, 1)) stop = from + i / RATE;
    }
    if (stop == null && n < len * RATE - 2) stop = from + n / RATE; // the end of the video
    if (stop != null) break;
    from += len;
  }
  if (stop == null) stop = from;
  // Backward, the same way.
  let begin = null;
  let to = t;
  for (const len of light ? [60, 240] : [20]) {
    const s0 = Math.max(0, to - len);
    if (to - s0 < 0.5) { begin = s0; break; }
    const buf = await grab(s0, to - s0);
    const n = Math.floor(buf.length / SIZE);
    const D = Array.from({ length: n }, (_, i) => differs(buf, i));
    for (let i = n - 1; i - 2 >= 0 && begin == null; i--) {
      if (D[i] && D[i - 1] && D[i - 2] && !comesBack(D, i, -1)) begin = s0 + (i + 1) / RATE;
    }
    if (begin == null && s0 === 0) begin = 0;
    if (begin != null) break;
    to = s0;
  }
  if (begin == null) begin = to;
  // half a second of margin each way: a key is better hidden a bit early
  return { a: Math.max(0, begin - 0.5), b: Math.min(end, stop + 0.5) };
}

function lastLines(text, n = 6) {
  return text.trim().split(/\r?\n/).filter((l) => !/^\s*(frame|size)=/.test(l)).slice(-n).join('\n');
}

// Runs ffmpeg reporting progress (0..1) from `-progress pipe:1`.
function ffmpegRun(args, { total, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const proc = startFfmpeg(args);
    exportProcs.add(proc);
    // Below normal: a recording (or anything else) always comes first; with
    // nothing else running it gets the whole CPU anyway.
    try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* exited */ }
    let err = '';
    let buf = '';
    proc.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const m = /^out_time_us=(\d+)/.exec(line);
        if (m && total && onProgress) onProgress(Math.min(1, Number(m[1]) / 1e6 / total));
      }
    });
    proc.stderr.on('data', (d) => { err = (err + d.toString()).slice(-30000); });
    proc.on('error', (e) => { exportProcs.delete(proc); reject(e); });
    proc.on('close', (code) => {
      exportProcs.delete(proc);
      if (exportCancelled) reject(new Error('cancelled'));
      else if (code === 0) resolve(err);
      else reject(new Error(lastLines(err) || `ffmpeg saiu com código ${code}`));
    });
  });
}

// Audio leveling: a measured gain brings the take near -16 LUFS, a fast
// compressor evens out loud passages (no slow gain rides, so no fades), then a
// second measurement sets the final gain and a limiter keeps peaks under -2 dBFS.
const TARGET_LUFS = -16;
const HIGHPASS = 'highpass=f=70';
// Fast compressor: tames loud peaks without slow gain rides (no fades or pumping).
const COMPRESSOR = 'acompressor=threshold=-22dB:ratio=3:attack=8:release=180:knee=6';
const LIMITER = 'alimiter=limit=0.794:attack=5:release=60:level=false'; // -2 dBFS: AAC overshoot stays under -1 dBTP
const AUDIO_IN = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';

function gainFor(lufs) {
  if (!Number.isFinite(lufs) || lufs < -60) return 0; // basically silent: don't pump noise
  return Math.max(-12, Math.min(24, TARGET_LUFS - lufs));
}

async function measureLoudness(inputArgs, chain, total, onProgress) {
  const err = await ffmpegRun(
    ['-hide_banner', '-nostats', '-progress', 'pipe:1', ...inputArgs, '-filter_complex', chain, '-map', '[a]', '-f', 'null', '-'],
    { total, onProgress },
  );
  const m = [...err.matchAll(/I:\s+(-?[\d.]+) LUFS/g)].pop();
  return m ? Number(m[1]) : NaN;
}

// Kept ranges -> select expression on a frame grid. Cut points are multiples of
// 1/fps and audio is processed in blocks of exactly one video frame, so video
// and audio drop exactly the same spans and never drift apart.
function selectExpr(keep, fps) {
  const half = 0.5 / fps;
  return keep.map(([a, b]) => `between(t,${(a - half).toFixed(4)},${(b - half).toFixed(4)})`).join('+');
}

const TRACK_FILE = { camera: 'camera.mp4', screen: 'tela.mp4' };
const TRACK_LABEL = { camera: 'câmera', screen: 'tela' };

async function readProject(folder) {
  try {
    return JSON.parse(await fsp.readFile(path.join(folder, 'projeto.json'), 'utf8'));
  } catch {
    return null;
  }
}

// One write at a time per lesson: the editor, the export, the MDE upload and
// the transcription all update projeto.json, and two read-then-write at once
// lost one of them (a rename came back to the old name).
const projectWrites = new Map();
async function writeProject(folder, patch) {
  const prev = projectWrites.get(folder) || Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    const file = path.join(folder, 'projeto.json');
    // What is there now. A file held for a moment by something else (a sync,
    // an antivirus) is waited for: writing over what could not be read would
    // wipe the lesson's cuts, marks and name.
    let cur = {};
    for (let i = 0; ; i++) {
      try {
        cur = JSON.parse(await fsp.readFile(file, 'utf8')) || {};
        break;
      } catch (err) {
        if (err.code === 'ENOENT') break;
        if (i >= 5) {
          if (err instanceof SyntaxError) break; // damaged beyond reading: start it again
          throw err;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    const next = { ...cur, ...patch };
    const data = JSON.stringify(next, null, 2);
    // to a side file, then swapped in: a crash cannot leave half a project
    try {
      await fsp.writeFile(`${file}.tmp`, data);
      await fsp.rename(`${file}.tmp`, file);
    } catch {
      await fsp.writeFile(file, data);
      fsp.rm(`${file}.tmp`, { force: true }).catch(() => {});
    }
    return next;
  });
  projectWrites.set(folder, run);
  try {
    return await run;
  } finally {
    if (projectWrites.get(folder) === run) projectWrites.delete(folder);
  }
}

// Replace `target` with the freshly exported `partial` (the old one goes to the Recycle Bin).
async function swapIn(partial, target) {
  if (fs.existsSync(target)) await shell.trashItem(target).catch(() => fsp.rm(target, { force: true }));
  await fsp.rename(partial, target);
}

async function makeThumb(video, at, dest) {
  await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(Math.max(0, at)), '-i', video,
    '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '5', dest]).catch(() => {});
}

// Adds the inputs for an extra clip (intro or transition): a video or a still
// image, plus silence when it has no audio. Returns its video/audio pads.
function clipInputs(inputs, clip, fps, duration, nextIndex) {
  let i = nextIndex;
  if (clip.isImage) inputs.push('-loop', '1', '-framerate', String(fps), '-t', String(duration), '-i', clip.path);
  else inputs.push('-i', clip.path);
  const v = `${i}:v`;
  let aPad = clip.hasAudio && !clip.isImage ? `${i}:a` : null;
  i += 1;
  if (!aPad) {
    inputs.push('-f', 'lavfi', '-t', String(duration), '-i', 'anullsrc=r=48000:cl=stereo');
    aPad = `${i}:a`;
    i += 1;
  }
  return { v, a: aPad, next: i };
}

async function runExport(job) {
  const fps = job.fps || 30;
  const crf = job.crf || 26;
  // How hard x264 works for the same picture quality: more time, smaller file.
  const preset = { small: 'slow', balanced: 'medium', fast: 'veryfast' }[job.speed] || 'slow';
  const W = job.width || 1920;
  const H = job.height || 1080;
  const ns = Math.round(48000 / fps);
  const half = 0.5 / fps;
  const trans = job.transition || null;
  // seq: lesson pieces ({t:'s', a, b} in source seconds) and transitions ({t:'x'}), in output order.
  let seq = job.seq && job.seq.length ? job.seq : [{ t: 's', a: 0, b: job.duration }];
  if (!trans) seq = seq.filter((it) => it.t === 's');
  seq = seq.filter((it) => it.t === 'x' || it.b - it.a >= 1 / fps);
  const segs = seq.filter((it) => it.t === 's');
  if (!segs.length) throw new Error('Não sobrou nenhum trecho para exportar.');
  const keptDur = segs.reduce((sum, it) => sum + (it.b - it.a), 0);
  const transDur = trans ? Math.min(3, trans.duration) : 0;
  const nTrans = seq.length - segs.length;
  const intro = job.intro || null;
  const introDur = intro ? intro.duration : 0;
  const total = introDur + keptDur + nTrans * transDur;
  const level = job.level !== false;
  const tracks = (job.tracks || []).filter((t) => t.source && fs.existsSync(t.source));
  // Lip sync: cameras deliver frames late, so the audio is delayed to match.
  const delayMs = Math.round(job.audioDelay || 0);
  // Cuts are in audio time (what the waveform shows), so no syllable is lost;
  // the camera delivers frames late, so the video is read that much ahead.
  const vOff = delayMs / 1000;

  // Progress is reported per phase and as one overall number.
  const weights = [['video', total], ['mux', 0.02 * total]];
  for (const t of tracks) weights.push([t.key, (t.key === 'screen' ? 0.8 : 0.5) * keptDur]);
  const sum = weights.reduce((acc, [, w]) => acc + w, 0) || 1;
  const send = (phase, pct) => {
    let done = 0;
    for (const [name, w] of weights) {
      if (name === phase) { done += w * pct; break; }
      done += w;
    }
    const overall = Math.min(1, done / sum);
    sendMain('export:progress', { phase, pct, overall });
    if (mainWin && !mainWin.isDestroyed()) mainWin.setProgressBar(Math.max(0.01, overall));
  };

  exportCancelled = false;
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'gravador-'));
  const outPath = job.output;
  const partial = outPath.replace(/\.mp4$/i, ' (exportando).mp4');
  const partials = [partial];

  try {
    const hasAudio = job.hasAudio !== false;
    const sel = selectExpr(segs.map((it) => [it.a, it.b]), fps);
    const aSel = `asetnsamples=n=${ns}:p=0,aselect='${sel}',asetpts=N/SR/TB`;
    const audioArgs = ['-c:a', 'aac', '-b:a', job.stereo ? '128k' : '96k', '-ac', job.stereo ? '2' : '1', '-ar', '48000'];
    const videoArgs = (preset, q) => [
      '-c:v', 'libx264', '-preset', preset, '-crf', String(q), '-profile:v', 'high', '-pix_fmt', 'yuv420p',
      '-x264-params', `keyint=${fps * 10}:min-keyint=${fps}`, '-r', String(fps),
    ];
    // Separate camera/screen files: one pass each, same cuts and leveling.
    const pieces = (vIn, aIn, p, vFilter, lev = '') => {
      const n = segs.length;
      const vl = segs.map((_, i) => `[${p}v${i}]`).join('');
      const al = segs.map((_, i) => `[${p}a${i}]`).join('');
      const lines = [
        `[${vIn}]fps=${fps}${n > 1 ? `,split=${n}` : ''}${vl}`,
        `[${aIn}]${AUDIO_IN}${n > 1 ? `,asplit=${n}` : ''}${al}`,
      ];
      segs.forEach((it, i) => {
        const nf = Math.max(1, Math.round((it.b - it.a) * fps));
        const len = nf / fps;
        const f0 = Math.max(0, Math.round((it.a + vOff) * fps));
        lines.push(`[${p}v${i}]trim=start_frame=${f0}:end_frame=${f0 + nf},setpts=PTS-STARTPTS,${vFilter}[${p}sv${i}]`);
        const fades = n > 1 && len > 0.05 ? `,afade=t=in:d=0.006,afade=t=out:st=${(len - 0.006).toFixed(4)}:d=0.006` : '';
        lines.push(`[${p}a${i}]atrim=start=${it.a.toFixed(4)}:end=${(it.a + len).toFixed(4)},asetpts=PTS-STARTPTS${fades}${lev}[${p}sa${i}]`);
      });
      return lines;
    };

    // The video is encoded while the audio is measured and encoded alongside
    // (the measurements used to hold everything up); then both are joined
    // without re-encoding. Every piece lasts a whole number of frames in both,
    // so sound and picture stay in step to the frame.
    const frames = (len) => Math.max(1, Math.round(len * fps));
    const introD = intro ? frames(intro.duration) / fps : 0;
    const transD = nTrans ? frames(transDur) / fps : 0;
    const FIT = `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`;
    const clipV = (label, D, out) => `[${label}]${FIT},fps=${fps},format=yuv420p,tpad=stop_mode=clone:stop_duration=1,trim=end_frame=${frames(D)},setpts=PTS-STARTPTS${out}`;
    const clipA = (label, D, gainChain, out) => `[${label}]${AUDIO_IN},apad,atrim=duration=${D.toFixed(4)},asetpts=PTS-STARTPTS${gainChain}${out}`;
    const n = segs.length;

    // ---- video
    const vFile = path.join(tmp, 'video.mp4');
    const encodeVideo = async (withZooms) => {
      const vInputs = ['-i', job.source];
      // Zooms (only the screen part of the picture, eased in and out) and then
      // blurred boxes (passwords, keys), burned in before the cuts: their times
      // are source times, counted in frames like the cuts.
      const zoomFile = job.zoomSource && fs.existsSync(job.zoomSource) ? job.zoomSource : null;
      const zooms = !withZooms ? [] : (job.zooms || []).filter((z) => z && z.b > z.a && z.rw >= 16 && z.rh >= 16 && (z.from !== 'screen' || zoomFile));
      const blurs = (job.blurs || []).filter((b) => b && b.b > b.a && b.w > 0 && b.h > 0);
      let vGraph;
      if (zooms.length || blurs.length) {
        const fromMain = zooms.filter((z) => z.from !== 'screen');
        vGraph = [`[0:v]fps=${fps},${FIT},format=yuv420p${fromMain.length ? `,split=${1 + fromMain.length}` : ''}[zm0]${zooms.map((z, k) => (z.from !== 'screen' ? `[zc${k}]` : '')).join('')}`];
        for (const [k, z] of zooms.entries()) {
          const f0 = Math.max(0, Math.round((z.a + vOff) * fps));
          const N = Math.max(2, Math.round((z.b - z.a) * fps));
          const R = Math.max(1, Math.round(Math.min(0.5, (z.b - z.a) / 3) * fps));
          // eased 0..1..0: smoothstep of the ramp in and out
          const P = `clip(min(in/${R},(${N - 1}-in)/${R}),0,1)`;
          const E = `(${P}*${P}*(3-2*${P}))`;
          const inputs = () => vInputs.filter((x) => x === '-i').length;
          const loopImage = async (name, data) => {
            const file = path.join(tmp, `zoom${k}-${name}.png`);
            await fsp.writeFile(file, Buffer.from(data));
            vInputs.push('-loop', '1', '-framerate', String(fps), '-t', (N / fps + 0.1).toFixed(3), '-i', file);
            return inputs() - 1;
          };
          // what is zoomed: the screen recording (its stretch only) or the picture
          let source;
          if (z.from === 'screen') {
            vInputs.push('-ss', Math.max(0, z.a + vOff).toFixed(3), '-t', (N / fps + 0.5).toFixed(3), '-i', zoomFile);
            source = `[${inputs() - 1}:v]fps=${fps},setpts=PTS-STARTPTS,trim=end_frame=${N},setpts=PTS-STARTPTS,${z.pre}`;
          } else {
            source = `[zc${k}]trim=start_frame=${f0}:end_frame=${f0 + N},setpts=PTS-STARTPTS,${z.pre}`;
          }
          const mi = z.mask ? await loopImage('mask', z.mask) : -1;
          const si = z.shadow ? await loopImage('shadow', z.shadow) : -1;
          const shift = `setpts=PTS-STARTPTS+${f0}/(${fps}*TB)`;
          // the visible window eases from the whole screen to the zoomed area and back
          // The zoomed area can change along the way (a controller's dial while
          // recording): each change eases in from its frame on, and they add up.
          const T = Math.max(1, Math.round((z.moveT || 0.3) * fps));
          const byFrame = new Map();
          for (const mv of (z.moves || [])) {
            if (!mv || ![mv.at, mv.dw, mv.dx, mv.dy].every(Number.isFinite)) continue;
            const f = Math.max(0, Math.round(mv.at * fps));
            const sum = byFrame.get(f) || { dw: 0, dx: 0, dy: 0 };
            byFrame.set(f, { dw: sum.dw + mv.dw, dx: sum.dx + mv.dx, dy: sum.dy + mv.dy });
          }
          const moves = [...byFrame.entries()].sort((p, q) => p[0] - q[0]).slice(0, 400);
          const along = (base, field) => `(${moves.reduce((acc, [f, mv]) => {
            const d = mv[field];
            if (Math.abs(d) < 1e-6) return acc;
            const p = `clip((in-${f})/${T},0,1)`;
            return `${acc}${d < 0 ? '-' : '+'}${Math.abs(d).toFixed(6)}*${p}*${p}*(3-2*${p})`;
          }, base)})`;
          const wf = along(z.ratio.toFixed(5), 'dw');
          const zx = Number.isFinite(z.zxf) ? `iw*${along(z.zxf.toFixed(6), 'dx')}` : (z.zx || 0).toFixed(2);
          const zy = Number.isFinite(z.zyf) ? `ih*${along(z.zyf.toFixed(6), 'dy')}` : (z.zy || 0).toFixed(2);
          vGraph.push(`${source},zoompan=z='1/(1+(${wf}-1)*${E})':x='${zx}*${E}':y='${zy}*${E}':d=1:s=${z.rw}x${z.rh}:fps=${fps},format=yuva420p[zz${k}]`);
          if (mi >= 0) {
            vGraph.push(`[${mi}:v]format=gray,trim=end_frame=${N},setpts=PTS-STARTPTS[zk${k}]`);
            vGraph.push(`[zz${k}][zk${k}]alphamerge,${shift}[za${k}]`);
          } else {
            vGraph.push(`[zz${k}]${shift}[za${k}]`);
          }
          if (si >= 0) {
            vGraph.push(`[zm${k}][za${k}]overlay=${z.rx}:${z.ry}:eof_action=pass[zo${k}]`);
            vGraph.push(`[${si}:v]format=rgba,trim=end_frame=${N},${shift}[zs${k}]`);
            vGraph.push(`[zo${k}][zs${k}]overlay=${z.rx}:${z.ry}:eof_action=pass[zm${k + 1}]`);
          } else {
            vGraph.push(`[zm${k}][za${k}]overlay=${z.rx}:${z.ry}:eof_action=pass[zm${k + 1}]`);
          }
        }
        // the blurs hide what is shown: zoomed in or not
        vGraph.push(`[zm${zooms.length}]${blurs.length ? `split=${1 + blurs.length}` : 'null'}[bl0]${blurs.map((_, k) => `[bc${k}]`).join('')}`);
        const px = (v, size) => Math.round((Math.min(1, Math.max(0, v)) * size) / 2) * 2;
        blurs.forEach((b, k) => {
          const bx = Math.min(W - 2, px(b.x, W));
          const by = Math.min(H - 2, px(b.y, H));
          const bw = Math.max(2, Math.min(W - bx, px(b.w, W)));
          const bh = Math.max(2, Math.min(H - by, px(b.h, H)));
          const f0 = Math.max(0, Math.round((b.a + vOff) * fps));
          const f1 = Math.max(f0, Math.round((b.b + vOff) * fps) - 1);
          // strong enough that no letter can be made out
          const sigma = Math.max(10, Math.min(60, Math.round(Math.min(bw, bh) / 3)));
          vGraph.push(`[bc${k}]crop=${bw}:${bh}:${bx}:${by},gblur=sigma=${sigma}:steps=3[bg${k}]`);
          vGraph.push(`[bl${k}][bg${k}]overlay=${bx}:${by}:enable='between(n,${f0},${f1})'[bl${k + 1}]`);
        });
        vGraph.push(`[bl${blurs.length}]${n > 1 ? `split=${n}` : 'null'}${segs.map((_, i) => `[v${i}]`).join('')}`);
      } else {
        vGraph = [`[0:v]fps=${fps}${n > 1 ? `,split=${n}` : ''}${segs.map((_, i) => `[v${i}]`).join('')}`];
      }
      // Cut by frame number: after fps=, frame k is the picture at k/fps. (Times
      // with a half-frame margin were rounded either way and could shift a piece
      // by one frame.)
      const firstFrame = (it) => Math.max(0, Math.round((it.a + vOff) * fps));
      segs.forEach((it, i) => {
        const f0 = firstFrame(it);
        vGraph.push(`[v${i}]trim=start_frame=${f0}:end_frame=${f0 + frames(it.b - it.a)},setpts=PTS-STARTPTS,${FIT},format=yuv420p[sv${i}]`);
      });
      const vOrder = [];
      let vNext = vInputs.filter((x) => x === '-i').length;
      if (intro) {
        const c = clipInputs(vInputs, intro, fps, intro.duration, vNext);
        vNext = c.next;
        vGraph.push(clipV(c.v, introD, '[iv]'));
        vOrder.push('[iv]');
      }
      if (nTrans) {
        const c = clipInputs(vInputs, trans, fps, transDur, vNext);
        vNext = c.next;
        vGraph.push(clipV(c.v, transD, nTrans > 1 ? `,split=${nTrans}${Array.from({ length: nTrans }, (_, j) => `[tv${j}]`).join('')}` : '[tv0]'));
      }
      {
        let si = 0;
        let ti = 0;
        for (const it of seq) vOrder.push(it.t === 's' ? `[sv${si++}]` : `[tv${ti++}]`);
      }
      vGraph.push(`${vOrder.join('')}concat=n=${vOrder.length}:v=1:a=0[v]`);
      const fv = path.join(tmp, withZooms ? 'video.txt' : 'video-sem-zoom.txt');
      await fsp.writeFile(fv, vGraph.join(';\n'));
      send('video', 0);
      return ffmpegRun([
        '-hide_banner', '-nostats', '-y', '-progress', 'pipe:1',
        ...vInputs,
        '-filter_complex_script', fv,
        '-map', '[v]', '-an',
        ...videoArgs(preset, crf),
        vFile,
      ], { total, onProgress: (pct) => send('video', pct) });
    };
    // A zoom that cannot be made must not cost the whole lesson: the video is
    // made again without the zooms, and the user is told.
    let warning = '';
    const videoJob = (async () => {
      try {
        return await encodeVideo(true);
      } catch (err) {
        if (exportCancelled || !(job.zooms || []).length) throw err;
        warning = 'Os zooms não puderam ser aplicados e o vídeo foi exportado sem eles. Os ajustes continuam salvos no editor.';
        return encodeVideo(false);
      }
    })();

    // ---- audio: loudness of the lesson (as recorded, then after the compressor), then the encode
    const aFile = path.join(tmp, 'audio.m4a');
    const audioJob = (async () => {
      let levelOn = false;
      let preGain = 0;
      let gain = 0;
      let introGain = 0;
      let transGain = 0;
      if (level && hasAudio) {
        const measure = async (chain) => {
          const f = path.join(tmp, 'measure.txt');
          await fsp.writeFile(f, `[0:a]${AUDIO_IN},${aSel},${chain},ebur128=framelog=quiet[a]`);
          const out = await ffmpegRun(['-hide_banner', '-nostats', '-vn', '-i', job.source, '-filter_complex_script', f, '-map', '[a]', '-f', 'null', '-']);
          const m = [...out.matchAll(/I:\s+(-?[\d.]+) LUFS/g)].pop();
          return m ? Number(m[1]) : NaN;
        };
        const raw = await measure(HIGHPASS);
        levelOn = Number.isFinite(raw) && raw > -60; // a silent take is left alone
        if (levelOn) {
          preGain = gainFor(raw);
          gain = gainFor(await measure(`${HIGHPASS},volume=${preGain.toFixed(2)}dB,${COMPRESSOR}`));
        }
        const clipGain = async (clip) => (clip && clip.hasAudio && !clip.isImage
          ? gainFor(await measureLoudness(['-i', clip.path], `[0:a]${AUDIO_IN},ebur128=framelog=quiet[a]`, clip.duration, null))
          : 0);
        introGain = await clipGain(intro);
        if (nTrans) transGain = await clipGain(trans);
      }
      const lev = levelOn ? `,${HIGHPASS},volume=${preGain.toFixed(2)}dB,${COMPRESSOR},volume=${gain.toFixed(2)}dB,${LIMITER}` : '';
      const clipLevel = (g) => (level ? `,volume=${g.toFixed(2)}dB,${LIMITER}` : '');
      const aInputs = ['-i', job.source];
      let aNext = 1;
      let mainA = '0:a';
      if (!hasAudio) {
        aInputs.push('-f', 'lavfi', '-t', String(job.duration), '-i', 'anullsrc=r=48000:cl=stereo');
        mainA = `${aNext}:a`;
        aNext += 1;
      }
      const aGraph = [`[${mainA}]${AUDIO_IN}${n > 1 ? `,asplit=${n}` : ''}${segs.map((_, i) => `[a${i}]`).join('')}`];
      segs.forEach((it, i) => {
        const len = frames(it.b - it.a) / fps;
        // 6 ms micro-fades at each seam: no clicks, inaudible otherwise.
        const fades = n > 1 && len > 0.05 ? `,afade=t=in:d=0.006,afade=t=out:st=${(len - 0.006).toFixed(4)}:d=0.006` : '';
        aGraph.push(`[a${i}]atrim=start=${it.a.toFixed(4)}:end=${(it.a + len).toFixed(4)},asetpts=PTS-STARTPTS,apad,atrim=duration=${len.toFixed(4)}${fades}${lev}[sa${i}]`);
      });
      const aOrder = [];
      if (intro) {
        const c = clipInputs(aInputs, intro, fps, intro.duration, aNext);
        aNext = c.next;
        aGraph.push(clipA(c.a, introD, intro.hasAudio ? clipLevel(introGain) : '', '[ia]'));
        aOrder.push('[ia]');
      }
      if (nTrans) {
        const c = clipInputs(aInputs, trans, fps, transDur, aNext);
        aNext = c.next;
        aGraph.push(clipA(c.a, transD, trans.hasAudio ? clipLevel(transGain) : '', nTrans > 1 ? `,asplit=${nTrans}${Array.from({ length: nTrans }, (_, j) => `[ta${j}]`).join('')}` : '[ta0]'));
      }
      let si = 0;
      let ti = 0;
      for (const it of seq) aOrder.push(it.t === 's' ? `[sa${si++}]` : `[ta${ti++}]`);
      aGraph.push(`${aOrder.join('')}concat=n=${aOrder.length}:v=0:a=1[a]`);
      const fa = path.join(tmp, 'audio.txt');
      await fsp.writeFile(fa, aGraph.join(';\n'));
      await ffmpegRun(['-hide_banner', '-nostats', '-y', ...aInputs, '-filter_complex_script', fa, '-map', '[a]', '-vn', ...audioArgs, aFile]);
      return lev;
    })();
    let lev = '';
    try {
      [, lev] = await Promise.all([videoJob, audioJob]);
    } catch (err) {
      for (const proc of exportProcs) proc.kill(); // the other half stops too
      await Promise.allSettled([videoJob, audioJob]);
      throw err;
    }
    send('mux', 0);
    await ffmpegRun(['-hide_banner', '-nostats', '-y', '-i', vFile, '-i', aFile, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-movflags', '+faststart', partial]);
    send('mux', 1);

    // ---- separate camera / screen files: same cuts and audio, no intro or transitions
    const trackOut = [];
    for (const t of tracks) {
      const tp = t.output.replace(/\.mp4$/i, ' (exportando).mp4');
      partials.push(tp);
      const ft = path.join(tmp, `${t.key}.txt`);
      const c = t.key === 'screen' && job.screenCrop;
      const cropF = c ? `crop=trunc(iw*${c.w.toFixed(4)}/2)*2:trunc(ih*${c.h.toFixed(4)}/2)*2:iw*${c.x.toFixed(4)}:ih*${c.y.toFixed(4)},` : '';
      const tg = pieces('0:v', '0:a', 't', `${cropF}scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1,format=yuv420p`, lev);
      tg.push(`${segs.map((_, i) => `[tsv${i}][tsa${i}]`).join('')}concat=n=${segs.length}:v=1:a=1[v][a]`);
      await fsp.writeFile(ft, tg.join(';\n'));
      send(t.key, 0);
      await ffmpegRun([
        '-hide_banner', '-nostats', '-y', '-progress', 'pipe:1',
        '-i', t.source,
        '-filter_complex_script', ft,
        '-map', '[v]', '-map', '[a]',
        ...videoArgs(preset === 'veryfast' ? 'veryfast' : 'medium', Math.max(16, crf - 2)),
        ...audioArgs,
        '-movflags', '+faststart',
        tp,
      ], { total: keptDur, onProgress: (pct) => send(t.key, pct) });
      trackOut.push({ key: t.key, partial: tp, output: t.output });
    }

    // ---- put the files in place
    await swapIn(partial, outPath);
    const result = { path: outPath, url: pathToFileURL(outPath).href, size: (await fsp.stat(outPath)).size, duration: total, tracks: [], warning };
    for (const t of trackOut) {
      await swapIn(t.partial, t.output);
      result.tracks.push({ key: t.key, path: t.output, size: (await fsp.stat(t.output)).size });
    }

    let sourceTrashed = false;
    if (job.folder) {
      await makeThumb(outPath, introDur + Math.min(1.5, keptDur / 2), path.join(job.folder, 'capa.jpg'));
      const originalsDir = path.join(job.folder, 'originais');
      const patch = {
        exports: {
          main: path.basename(outPath),
          ...Object.fromEntries(result.tracks.map((t) => [t.key, path.basename(t.path)])),
        },
        exportedAt: new Date().toISOString(),
        removed: job.removed || [],
        inserts: job.inserts || [],
        audioDelay: delayMs,
        markers: job.markers || [],
        blurs: job.blurs || [],
        zooms: (job.zooms || []).map(({ id, a, b, cx, cy, z, keys }) => ({ id, a, b, cx, cy, z, ...(keys && keys.length ? { keys } : {}) })),
        finalDuration: total,
        introApplied: !!intro || !!job.introApplied,
      };
      if (job.trashOriginals && fs.existsSync(originalsDir) && job.source.startsWith(originalsDir)) {
        await shell.trashItem(originalsDir).then(() => { sourceTrashed = true; }).catch(() => {});
        if (sourceTrashed) patch.originals = null;
      }
      await writeProject(job.folder, patch);
    } else if (job.trashOriginals && createdFiles.has(job.source)) {
      await shell.trashItem(job.source).then(() => { sourceTrashed = true; createdFiles.delete(job.source); }).catch(() => {});
    }
    result.sourceTrashed = sourceTrashed;
    result.size += result.tracks.reduce((acc, t) => acc + t.size, 0);
    return result;
  } catch (err) {
    for (const f of partials) await fsp.rm(f, { force: true }).catch(() => {});
    throw err;
  } finally {
    if (!(CHANNEL === 'dev' && process.env.GRAVADOR_KEEP_TMP)) await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    else console.log('export tmp kept:', tmp);
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.setProgressBar(-1);
      if (!mainWin.isFocused() && !exportCancelled) mainWin.flashFrame(true);
    }
  }
}

// ---------------------------------------------------------------- gallery

// A loose video file is probed once (until it changes), not on every look at the gallery.
const probeCache = new Map();
function probeOnce(file, stat) {
  const key = `${file}|${stat.size}|${stat.mtimeMs}`;
  if (!probeCache.has(key)) probeCache.set(key, probe(file));
  return probeCache.get(key);
}

// Like Promise.all over a list, a few at a time.
async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await fn(list[i], i);
    }
  }));
  return out;
}

async function thumbFor(video, folder, mtimeMs) {
  let dest;
  if (folder) {
    dest = path.join(folder, 'capa.jpg');
  } else {
    const dir = path.join(app.getPath('userData'), 'capas');
    await fsp.mkdir(dir, { recursive: true });
    const hash = require('crypto').createHash('sha1').update(`${video}|${mtimeMs}`).digest('hex').slice(0, 16);
    dest = path.join(dir, `${hash}.jpg`);
  }
  if (!fs.existsSync(dest)) await makeThumb(video, 1.5, dest);
  return fs.existsSync(dest) ? `${pathToFileURL(dest).href}?v=${Math.round(fs.statSync(dest).mtimeMs)}` : null;
}

const isVideo = (name) => /\.(mp4|mov|mkv|webm|m4v)$/i.test(name) && !/\((gravando|exportando)\)/i.test(name);

async function galleryItemFromFolder(folder) {
  const proj = await readProject(folder);
  const abs = (rel) => (rel ? path.join(folder, rel) : null);
  if (proj) {
    const exportsAbs = proj.exports ? Object.fromEntries(Object.entries(proj.exports).map(([k, v]) => [k, abs(v)])) : null;
    const originalsAbs = proj.originals ? Object.fromEntries(Object.entries(proj.originals).map(([k, v]) => [k, abs(v)])) : null;
    const exists = (f) => f && fs.existsSync(f);
    const main = exists(exportsAbs && exportsAbs.main) ? exportsAbs.main : (exists(originalsAbs && originalsAbs.main) ? originalsAbs.main : null);
    if (!main) return null;
    const files = [exportsAbs && exportsAbs.main, exportsAbs && exportsAbs.camera, exportsAbs && exportsAbs.screen].filter(exists);
    let size = 0;
    for (const f of files.length ? files : [main]) size += (await fsp.stat(f)).size;
    const stat = await fsp.stat(main);
    const title = proj.title || path.basename(folder);
    const fromOriginals = originalsAbs && exists(originalsAbs.main);
    const editSource = fromOriginals ? originalsAbs.main : main;
    const edit = {
      source: editSource,
      url: pathToFileURL(editSource).href,
      duration: fromOriginals ? proj.duration : (proj.finalDuration || proj.duration),
      original: !!fromOriginals,
      editingFinal: !fromOriginals,
      introApplied: fromOriginals ? false : !!proj.introApplied,
      removed: fromOriginals ? (proj.removed || []) : [],
      screenCrop: proj.screenCrop || null,
      inserts: fromOriginals ? (proj.inserts || []) : [],
      audioDelay: fromOriginals ? proj.audioDelay : 0,
      preview: fromOriginals && exists(originalsAbs.preview) ? originalsAbs.preview : null,
      zoomSource: !fromOriginals ? null
        : exists(originalsAbs.zoomsrc) ? originalsAbs.zoomsrc : exists(originalsAbs.screen) ? originalsAbs.screen : null,
      markers: fromOriginals ? (proj.markers || []) : [],
      transMarks: fromOriginals && !proj.transApplied ? (proj.transMarks || []) : [],
      // the exported file already has them burned in
      blurs: fromOriginals ? (proj.blurs || []) : [],
      zooms: fromOriginals ? (proj.zooms || []) : [],
      scenes: fromOriginals ? (proj.scenes || null) : null,
      finalPath: fromOriginals ? path.join(folder, `${title}.mp4`) : main,
      tracks: fromOriginals
        ? ['camera', 'screen'].filter((k) => exists(originalsAbs[k])).map((k) => ({
          key: k, source: originalsAbs[k], output: path.join(folder, `${title} - ${TRACK_LABEL[k]}.mp4`),
        }))
        : [],
    };
    return {
      edit,
      mde: publicState(proj.mde),
      transcricao: proj.transcricao ? { state: proj.transcricao.state, step: proj.transcricao.step, message: proj.transcricao.message || '' } : null,
      transcriptFile: exists(path.join(folder, TRANSCRIPT_FILE)) ? path.join(folder, TRANSCRIPT_FILE) : null,
      textsFile: exists(path.join(folder, TEXTS_FILE)) ? path.join(folder, TEXTS_FILE) : null,
      id: folder,
      kind: 'project',
      folder,
      title: proj.title || path.basename(folder),
      createdAt: proj.createdAt || stat.mtime.toISOString(),
      orientation: proj.orientation || 'h',
      width: proj.width || 1920,
      height: proj.height || 1080,
      duration: proj.finalDuration || proj.duration || 0,
      sourceDuration: proj.duration || 0,
      status: exists(exportsAbs && exportsAbs.main) ? 'ready' : 'draft',
      main,
      mainUrl: pathToFileURL(main).href,
      originals: originalsAbs && exists(originalsAbs.main) ? originalsAbs : null,
      exports: exportsAbs,
      trackCount: [exportsAbs && exportsAbs.camera, exportsAbs && exportsAbs.screen].filter(exists).length
        || (originalsAbs ? [originalsAbs.camera, originalsAbs.screen].filter(exists).length : 0),
      size,
      thumb: await thumbFor(main, folder, stat.mtimeMs),
      removed: proj.removed || [],
      introApplied: !!proj.introApplied,
      stereo: !!proj.stereo,
      hasAudio: proj.hasAudio !== false,
      fps: proj.fps || 30,
    };
  }
  // A folder without a project file: show its biggest video.
  const names = (await fsp.readdir(folder)).filter(isVideo);
  if (!names.length) return null;
  const stats = await Promise.all(names.map(async (n) => ({ n, st: await fsp.stat(path.join(folder, n)) })));
  stats.sort((a, b) => b.st.size - a.st.size);
  return galleryItemFromFile(path.join(folder, stats[0].n), stats[0].st, folder);
}

async function galleryItemFromFile(file, st, folder = null) {
  const stat = st || (await fsp.stat(file));
  const info = await probeOnce(file, stat);
  const base = path.basename(file, path.extname(file));
  return {
    edit: {
      source: file,
      url: pathToFileURL(file).href,
      duration: info.duration,
      original: false,
      editingFinal: false,
      introApplied: false,
      removed: [],
      finalPath: uniquePath(path.dirname(file), `${base} (editado)`, '.mp4'),
      tracks: [],
    },
    id: file,
    kind: 'file',
    folder,
    title: path.basename(file, path.extname(file)),
    createdAt: stat.mtime.toISOString(),
    orientation: info.height > info.width ? 'v' : 'h',
    width: info.width,
    height: info.height,
    duration: info.duration,
    sourceDuration: info.duration,
    status: 'ready',
    main: file,
    mainUrl: pathToFileURL(file).href,
    originals: null,
    exports: null,
    trackCount: 0,
    size: stat.size,
    thumb: await thumbFor(file, null, stat.mtimeMs),
    removed: [],
    introApplied: false,
    stereo: true,
    hasAudio: info.hasAudio,
    fps: 30,
  };
}

async function listGallery(dir) {
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const items = (await mapLimit(entries, 6, async (e) => {
    const full = path.join(dir, e.name);
    try {
      if (e.isDirectory()) return await galleryItemFromFolder(full);
      if (e.isFile() && isVideo(e.name)) return await galleryItemFromFile(full);
    } catch { /* unreadable entry: skip */ }
    return null;
  })).filter(Boolean);
  items.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return items;
}

const safeName = (name) => String(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 120);

async function renameItem(item, title) {
  const clean = safeName(title);
  if (!clean) throw new Error('Nome inválido.');
  if (item.kind === 'file') {
    const dest = path.join(path.dirname(item.main), clean + path.extname(item.main));
    if (dest !== item.main) {
      if (fs.existsSync(dest)) throw new Error('Já existe um arquivo com esse nome.');
      await fsp.rename(item.main, dest);
    }
    return galleryItemFromFile(dest);
  }
  const proj = (await readProject(item.folder)) || {};
  const parent = path.dirname(item.folder);
  // the folder keeps its date: "<new name> - 2026-11-14 12h01"
  const stamp = folderStamp(item.folder, proj);
  const newFolder = path.join(parent, stamp ? `${clean} - ${stamp}` : clean);
  if (newFolder !== item.folder && fs.existsSync(newFolder)) throw new Error('Já existe uma aula com esse nome.');
  // Rename the exported files to match the new title.
  const exportsRel = { ...(proj.exports || {}) };
  for (const [key, rel] of Object.entries(exportsRel)) {
    if (!rel) continue;
    const suffix = key === 'main' ? '' : ` - ${TRACK_LABEL[key] || key}`;
    const nextRel = `${clean}${suffix}.mp4`;
    const from = path.join(item.folder, rel);
    if (fs.existsSync(from) && rel !== nextRel) await fsp.rename(from, path.join(item.folder, nextRel));
    exportsRel[key] = nextRel;
  }
  await writeProject(item.folder, { title: clean, exports: proj.exports ? exportsRel : proj.exports });
  if (newFolder !== item.folder) {
    await projectWrites.get(item.folder)?.catch(() => {});
    // a file being read for a moment (the transcription reading the audio) can hold the folder: try again
    for (let i = 0; ; i++) {
      try {
        await fsp.rename(item.folder, newFolder);
        break;
      } catch (err) {
        if (i >= 5 || !['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
        await new Promise((r) => setTimeout(r, 600));
      }
    }
    transcriber.moved(item.folder, newFolder);
  }
  return galleryItemFromFolder(newFolder);
}

// With fractional scaling, DIP x scale factor lands a pixel or two off the real
// resolution (2561x1081 for a 2560x1080 monitor). Snap to the usual values.
const STD_W = [1280, 1360, 1366, 1440, 1536, 1600, 1680, 1920, 2048, 2160, 2256, 2560, 2736, 2880, 3000, 3200, 3440, 3840, 5120];
const STD_H = [720, 768, 800, 864, 900, 960, 1024, 1050, 1080, 1152, 1200, 1280, 1440, 1504, 1600, 1800, 1824, 1920, 2000, 2160, 2880];
function snapRes(v, list) {
  const near = list.find((c) => Math.abs(c - v) <= 3);
  return near || v;
}

// ---------------------------------------------------------------- IPC

// ---------------------------------------------------------------- takes -> lesson

const TAKE_FILE = { main: 'final', camera: 'camera', screen: 'tela', preview: 'previa', zoomsrc: 'tela-zoom' };

// Turns each raw (fragmented) take into a regular, seekable MP4, the
// "originals" the editor works on, and writes the lesson's project file.
// Nothing is re-encoded, and the takes are prepared at the same time.
// keepRaw: the raw takes are left where they are (a recording being recovered).
async function finalizeTakes({ folder, title, takes, mime, meta = {}, keepRaw = false, createdAt = null }) {
  const isH264 = /avc1|h264/i.test(mime);
  const isAac = /mp4a/i.test(mime);
  const warnings = [];
  const done = {};
  await Promise.all(Object.entries(takes).map(async ([key, s]) => {
    if (!fs.existsSync(s.tempPath) || fs.statSync(s.tempPath).size === 0) {
      if (!keepRaw) await fsp.rm(s.tempPath, { force: true });
      return;
    }
    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', s.tempPath];
    args.push(...(isH264 ? ['-c:v', 'copy'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p']));
    args.push(...(isAac ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k']));
    args.push('-movflags', '+faststart', s.path);
    try {
      await runFfmpeg(args, { low: keepRaw });
      if (!keepRaw) await fsp.rm(s.tempPath, { force: true });
      done[key] = s.path;
    } catch (err) {
      if (key === 'preview' || key === 'zoomsrc') { // only a convenience
        await fsp.rm(s.path, { force: true }).catch(() => {});
        if (!keepRaw) await fsp.rm(s.tempPath, { force: true });
        return;
      }
      warnings.push(`Não foi possível preparar um dos arquivos; a gravação bruta foi mantida. (${String(err.message).slice(0, 200)})`);
      done[key] = s.tempPath;
    }
  }));
  if (!done.main) throw new Error('A gravação ficou vazia.');
  const info = await probe(done.main);
  const rel = (f) => (f ? path.relative(folder, f) : null);
  await writeProject(folder, {
    version: 1,
    title,
    createdAt: createdAt || new Date().toISOString(),
    orientation: meta.orientation || (info.height > info.width ? 'v' : 'h'),
    width: meta.width || info.width,
    height: meta.height || info.height,
    fps: meta.fps || 30,
    duration: info.duration,
    stereo: !!meta.stereo,
    screenCrop: meta.screenCrop || null,
    hasAudio: info.hasAudio,
    syncMs: meta.syncMs || 0, // camera delay already compensated while recording
    audioDelay: 0,
    originals: { main: rel(done.main), camera: rel(done.camera), screen: rel(done.screen), preview: rel(done.preview), zoomsrc: rel(done.zoomsrc) },
    exports: null,
    removed: [],
    markers: meta.markers || [],
    transMarks: meta.transMarks || [], // transitions marked while recording (the editor puts them in)
    // zooms marked while recording, and which layout was on when (to zoom
    // only the screen part of the picture)
    zooms: meta.zooms || [],
    scenes: meta.scenes || null,
  });
  return { done, info, warnings };
}

// What is known about the recording under way, kept beside its takes: if the
// app or the computer goes down, the lesson is put together from them on the
// next start (recoverRecordings), with its name, marks and zooms.
function saveRecNote(r) {
  fsp.writeFile(path.join(r.folder, 'gravando.json'), JSON.stringify({ title: r.title, ...r.note })).catch(() => {});
}

// A recording cut short (the app closed by force, the computer went down)
// leaves its raw takes in the lesson's folder and no project file. They are
// made into a lesson like any other; the raw takes stay untouched.
async function recoverRecordings() {
  const dir = (readSettings().prefs || {}).outDir || defaultOutDir();
  const found = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory()) continue;
    const folder = path.join(dir, e.name);
    const originalsDir = path.join(folder, 'originais');
    if ((rec && rec.folder === folder) || fs.existsSync(path.join(folder, 'projeto.json')) || !fs.existsSync(originalsDir)) continue;
    const names = await fsp.readdir(originalsDir).catch(() => []);
    const takes = {};
    for (const [key, base] of Object.entries(TAKE_FILE)) {
      const raw = names.find((n) => n.startsWith(`${base} (gravando).`));
      if (raw) takes[key] = { tempPath: path.join(originalsDir, raw), path: path.join(originalsDir, `${base}.mp4`) };
    }
    if (!takes.main) continue;
    const st = await fsp.stat(takes.main.tempPath).catch(() => null);
    // too small to be a lesson, or written to a moment ago (another copy of
    // the app may be recording it right now): left alone
    if (!st || st.size < 300000 || Date.now() - st.mtimeMs < 5 * 60000) continue;
    let note = {};
    try { note = JSON.parse(await fsp.readFile(path.join(folder, 'gravando.json'), 'utf8')) || {}; } catch { /* an older recording: the folder's name tells */ }
    const ext = path.extname(takes.main.tempPath).toLowerCase();
    const mime = note.mime || (ext === '.mp4' ? 'video/mp4;codecs=avc1,mp4a.40.2' : ext === '.mkv' ? 'video/x-matroska;codecs=avc1,opus' : 'video/webm');
    const title = safeName(note.title || '') || e.name.replace(/\s-\s\d{4}-\d{2}-\d{2} \d{2}h\d{2}(?: \(\d+\))?$/, '') || e.name;
    try {
      await finalizeTakes({ folder, title, takes, mime, meta: note.meta || {}, keepRaw: true, createdAt: st.birthtime.toISOString() });
      fsp.rm(path.join(folder, 'gravando.json'), { force: true }).catch(() => {});
      if ((readSettings().prefs || {}).transcribeAuto !== false) transcriber.enqueue(folder);
      found.push({ folder, title });
    } catch { /* nothing usable in it */ }
  }
  if (found.length) sendMain('rec:recovered', found);
  return found;
}

// What an export or a calibration cut short left behind: its work folder in
// the temporary files (it can hold a whole video) and the unfinished video in
// the lesson's folder. Only what has not been touched for half a day.
async function sweepLeftovers() {
  const old = Date.now() - 12 * 3600e3;
  const stale = async (p) => {
    const st = await fsp.stat(p).catch(() => null);
    return !!st && st.mtimeMs < old;
  };
  for (const n of await fsp.readdir(os.tmpdir()).catch(() => [])) {
    if (!/^gravador-[A-Za-z0-9]{6}$/.test(n) && !/^gravador-sync-/.test(n)) continue;
    const p = path.join(os.tmpdir(), n);
    if (await stale(p)) await fsp.rm(p, { recursive: true, force: true }).catch(() => {});
  }
  const dir = (readSettings().prefs || {}).outDir || defaultOutDir();
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory()) continue;
    for (const n of await fsp.readdir(path.join(dir, e.name)).catch(() => [])) {
      if (!/ \(exportando\)\.mp4$/i.test(n)) continue;
      const p = path.join(dir, e.name, n);
      if (await stale(p)) await shell.trashItem(p).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------- recording helpers

let keepAwakeId = null;

// Draw a rectangle on the real screen (like the Snipping Tool): only that area
// of the screen is recorded. Returns it as fractions of the screen.
let regionWin = null;
async function selectRegion(displayId) {
  const display = screen.getAllDisplays().find((d) => String(d.id) === String(displayId)) || screen.getPrimaryDisplay();
  if (regionWin && !regionWin.isDestroyed()) regionWin.destroy();
  const restoreMain = mainWin && !mainWin.isDestroyed() && !mainWin.isMinimized();
  if (restoreMain) mainWin.minimize();
  regionWin = new BrowserWindow({
    ...display.bounds,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    fullscreenable: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  overEverything(regionWin);
  regionWin.setContentProtection(true);
  regionWin.setBounds(display.bounds);
  await regionWin.loadFile(path.join(__dirname, 'src', 'region.html'));
  regionWin.focus();
  return new Promise((resolve) => {
    let settled = false;
    const done = (rect) => {
      if (settled) return;
      settled = true;
      ipcMain.removeAllListeners('region:done');
      if (regionWin && !regionWin.isDestroyed()) regionWin.destroy();
      regionWin = null;
      if (restoreMain && mainWin && !mainWin.isDestroyed()) {
        mainWin.restore();
        mainWin.focus();
      }
      resolve(rect);
    };
    ipcMain.on('region:done', (_e, rect) => done(rect));
    regionWin.on('closed', () => done(null));
  });
}

// Zoom while recording (Alt+Shift+Z): where the mouse is, and a frame on the
// real screen around the area that will be shown zoomed in. The frame is left
// out of the recording (content protection), like the toolbar.
function displayFor(displayId) {
  return screen.getAllDisplays().find((d) => String(d.id) === String(displayId)) || null;
}

let zoomWin = null;
function showZoomFrame(rect) {
  if (!rect) {
    if (zoomWin && !zoomWin.isDestroyed()) zoomWin.hide();
    return;
  }
  const b = {
    x: Math.round(rect.x) - 3, y: Math.round(rect.y) - 3,
    width: Math.max(40, Math.round(rect.width) + 6), height: Math.max(30, Math.round(rect.height) + 6),
  };
  if (!zoomWin || zoomWin.isDestroyed()) {
    zoomWin = new BrowserWindow({
      ...b,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      show: false,
      backgroundColor: '#00000000',
      webPreferences: { contextIsolation: true },
    });
    overEverything(zoomWin);
    zoomWin.setIgnoreMouseEvents(true);
    zoomWin.setContentProtection(!shownInRecording());
    const html = `<!doctype html><meta charset="utf-8"><style>
      html,body{margin:0;height:100%;background:transparent;overflow:hidden;font:600 13px "Segoe UI",sans-serif}
      .f{position:absolute;inset:0;border:3px solid #3ee08f;border-radius:10px;box-shadow:0 0 0 1px rgba(0,0,0,.35),inset 0 0 0 1px rgba(0,0,0,.35)}
      .t{position:absolute;left:10px;top:10px;padding:5px 10px;border-radius:7px;background:#3ee08f;color:#06240f}
      </style><div class="f"></div><div class="t">Zoom · Alt+Shift+Z para sair</div>`;
    zoomWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  }
  // how much it zooms, kept up to date while the size is changed (a controller's dial)
  if (rect.label) {
    const win = zoomWin;
    const set = () => {
      if (win.isDestroyed()) return;
      win.webContents.executeJavaScript(`document.querySelector('.t').textContent = ${JSON.stringify(String(rect.label))}`).catch(() => {});
    };
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', set);
    else set();
  }
  zoomWin.setBounds(b);
  zoomWin.showInactive();
}

// Floating "Roteiro" (script) window: always on top and left out of the recording.
let scriptWin = null;
function toggleScript(show) {
  if (scriptWin && !scriptWin.isDestroyed()) {
    if (show === true) { scriptWin.show(); scriptWin.focus(); } else scriptWin.close();
    return;
  }
  if (show === false) return;
  const b = readSettings().scriptBounds || {};
  const wa = activeDisplay().workArea;
  scriptWin = new BrowserWindow({
    width: b.width || 440,
    height: b.height || 560,
    x: b.x ?? wa.x + wa.width - 480,
    y: b.y ?? wa.y + 80,
    minWidth: 300,
    minHeight: 220,
    frame: false,
    backgroundColor: '#121419',
    alwaysOnTop: true,
    title: 'Roteiro',
    icon: ICON,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, backgroundThrottling: false },
  });
  scriptWin.setAlwaysOnTop(true, 'floating');
  scriptWin.setContentProtection(true);
  scriptWin.loadFile(path.join(__dirname, 'src', 'script.html'));
  const saveBounds = () => {
    if (!scriptWin || scriptWin.isDestroyed()) return;
    settingsCache = { ...readSettings(), scriptBounds: scriptWin.getBounds() };
    writeSettingsSoon();
  };
  scriptWin.on('moved', saveBounds);
  scriptWin.on('resized', saveBounds);
  scriptWin.on('closed', () => { scriptWin = null; sendMain('script:state', false); });
  sendMain('script:state', true);
}

function registerExtrasIpc() {
  ipcMain.handle('region:select', (_e, displayId) => selectRegion(displayId));
  ipcMain.handle('script:toggle', () => toggleScript());
  ipcMain.on('bar:script', () => toggleScript());
  ipcMain.on('script:close', () => toggleScript(false));
  ipcMain.handle('script:get', () => {
    const st = readSettings();
    return { text: st.scriptText || '', size: st.scriptSize || 30, speed: st.scriptSpeed || 35 };
  });
  ipcMain.on('script:set', (_e, patch) => {
    const next = {};
    if (typeof patch.text === 'string') next.scriptText = patch.text.slice(0, 200000);
    if (Number.isFinite(patch.size)) next.scriptSize = patch.size;
    if (Number.isFinite(patch.speed)) next.scriptSpeed = patch.speed;
    settingsCache = { ...readSettings(), ...next };
    writeSettingsSoon();
  });
}

// First run of a new user: start from the team's settings bundled with the app
// (layouts, intro/transition clips, logo, preferences). Personal things (MDE
// key, devices, output folder) are never bundled.
function defaultsDir() {
  return app.isPackaged ? path.join(process.resourcesPath, 'defaults') : path.join(__dirname, 'build', 'defaults');
}

async function applyBundledDefaults() {
  if (fs.existsSync(SETTINGS_FILE()) || fs.existsSync(`${SETTINGS_FILE()}.bak`)) return;
  const dir = defaultsDir();
  const file = path.join(dir, 'settings.json');
  if (!fs.existsSync(file)) return;
  try {
    const def = JSON.parse(await fsp.readFile(file, 'utf8'));
    const prefs = { ...(def.prefs || {}) };
    for (const key of ['intro', 'introV', 'transition', 'transitionV', 'logo']) {
      const it = prefs[key];
      if (!it || !it.file) { prefs[key] = it && it.path ? null : it; continue; }
      const src = path.join(dir, it.file);
      if (!fs.existsSync(src)) { prefs[key] = null; continue; }
      const dest = path.join(app.getPath('userData'), it.file);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.copyFile(src, dest);
      const { file: _rel, ...rest } = it;
      prefs[key] = { ...rest, path: dest, url: pathToFileURL(dest).href };
    }
    settingsCache = { ...def, prefs };
    await fsp.mkdir(app.getPath('userData'), { recursive: true });
    await fsp.writeFile(SETTINGS_FILE(), JSON.stringify(settingsCache, null, 2));
  } catch { /* a broken bundle just means factory defaults */ }
}

// ---------------------------------------------------------------- transcription and texts (Whisper + OpenAI)

// The OpenAI key, like the MDE one: encrypted with Windows DPAPI, never sent to the page.
function openaiKey() {
  const enc = readSettings().openaiKeyEnc;
  if (!enc) return '';
  try {
    return safeStorage.decryptString(Buffer.from(enc, 'base64'));
  } catch {
    return '';
  }
}

function aiInfo() {
  const key = openaiKey();
  return { hasKey: !!key, last4: key ? key.slice(-4) : '' };
}

const transcriber = new Transcriber({
  ffmpegPath,
  scriptPath: app.isPackaged ? path.join(process.resourcesPath, 'transcrever.py') : path.join(__dirname, 'scripts', 'transcrever.py'),
  getConfig: () => {
    const p = readSettings().prefs || {};
    return { python: p.pythonPath || '', model: p.whisperModel || 'medium', apiKey: openaiKey(), aiModel: (p.aiModel || '').trim() || 'gpt-5-mini' };
  },
  readProject,
  writeProject,
  notify: (status) => sendMain('transcribe:status', status),
});

// Lessons left waiting (the app was closed mid-way) pick up where they were.
async function resumeTranscriptions() {
  const dir = (readSettings().prefs || {}).outDir || defaultOutDir();
  let entries = [];
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const folder = path.join(dir, e.name);
    const proj = await readProject(folder);
    const st = proj && proj.transcricao && proj.transcricao.state;
    if (st === 'queued' || st === 'running') transcriber.enqueue(folder);
  }
}

function registerTranscribeIpc() {
  ipcMain.handle('transcribe:info', async (_e, force) => ({ ...(await transcriber.detect(!!force)), ...aiInfo() }));
  ipcMain.handle('transcribe:start', (_e, folder) => {
    if (!folder || !fs.existsSync(path.join(folder, 'projeto.json'))) throw new Error('Só dá para transcrever aulas gravadas por este app.');
    transcriber.enqueue(folder, { force: true });
    return true;
  });
  ipcMain.handle('ai:setKey', async (_e, key) => {
    const clean = String(key || '').trim();
    if (!clean) return { ok: false, message: 'Cole a chave primeiro.' };
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, message: 'O sistema não permitiu guardar a chave com segurança.' };
    settingsCache = { ...readSettings(), openaiKeyEnc: safeStorage.encryptString(clean).toString('base64') };
    writeSettingsSoon();
    return { ...(await checkKey(clean)), ...aiInfo() };
  });
  ipcMain.handle('ai:clearKey', () => {
    settingsCache = { ...readSettings() };
    delete settingsCache.openaiKeyEnc;
    writeSettingsSoon();
    return aiInfo();
  });
}

// ---------------------------------------------------------------- MDE (lesson upload)

// The API key is encrypted with Windows DPAPI and never sent back to the page.
function mdeKey() {
  const enc = readSettings().mdeKeyEnc;
  if (!enc) return '';
  try {
    return safeStorage.decryptString(Buffer.from(enc, 'base64'));
  } catch {
    return '';
  }
}

function mdeConfig() {
  const prefs = readSettings().prefs || {};
  return { baseUrl: prefs.mdeBaseUrl || MDE_DEFAULT_URL, apiKey: mdeKey() };
}

const mde = new Mde({
  getConfig: mdeConfig,
  readProject,
  writeProject,
  notify: (status) => sendMain('mde:status', status),
});

function mdeInfo() {
  const key = mdeKey();
  return { hasKey: !!key, last4: key ? key.slice(-4) : '', baseUrl: mdeConfig().baseUrl, defaultUrl: MDE_DEFAULT_URL };
}

async function resumeMdeUploads() {
  const dir = (readSettings().prefs || {}).outDir || defaultOutDir();
  let entries = [];
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  const folders = entries.filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name))
    .filter((f) => fs.existsSync(path.join(f, 'projeto.json')));
  if (mdeKey()) mde.resumeAll(folders);
}

function registerMdeIpc() {
  ipcMain.handle('mde:info', () => mdeInfo());
  ipcMain.handle('mde:setKey', async (_e, key) => {
    const clean = String(key || '').trim();
    if (!clean) return { ok: false, message: 'Cole a chave primeiro.' };
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, message: 'O sistema não permitiu guardar a chave com segurança.' };
    settingsCache = { ...readSettings(), mdeKeyEnc: safeStorage.encryptString(clean).toString('base64') };
    writeSettingsSoon();
    const res = await mde.test();
    return { ...res, ...mdeInfo() };
  });
  ipcMain.handle('mde:clearKey', () => {
    settingsCache = { ...readSettings() };
    delete settingsCache.mdeKeyEnc;
    writeSettingsSoon();
    return mdeInfo();
  });
  ipcMain.handle('mde:test', async () => ({ ...(await mde.test()), ...mdeInfo() }));
  ipcMain.handle('mde:send', async (_e, folder, opts) => {
    if (!mdeKey()) throw new Error('Cadastre sua chave de API do MDE em Configurações.');
    if (!folder || !fs.existsSync(path.join(folder, 'projeto.json'))) throw new Error('Só dá para enviar aulas gravadas por este app.');
    if (!opts || !opts.file || !fs.existsSync(opts.file)) throw new Error('O vídeo final não foi encontrado.');
    return mde.send(folder, opts);
  });
  ipcMain.handle('mde:cancel', (_e, folder) => mde.cancel(folder));
  ipcMain.handle('mde:open', (_e, url) => {
    if (/^https:\/\//.test(url || '')) shell.openExternal(url);
  });

  // The team learns about a new version from the GitHub releases.
  ipcMain.handle('app:checkUpdate', async () => {
    if (CHANNEL !== 'stable') return null;
    const res = await fetch('https://api.github.com/repos/viniciusgambeta/gravador-de-aulas/releases/latest', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'gravador-de-aulas' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const rel = await res.json();
    const latest = String(rel.tag_name || '').replace(/^v/, '');
    const num = (v) => v.split(/[.-]/).slice(0, 3).map((x) => Number(x) || 0);
    const [a, b] = [num(latest), num(app.getVersion())];
    let newer = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    // 2.0.0 comes after 2.0.0-beta.N
    if (!newer && app.getVersion().includes('-') && !latest.includes('-')) newer = 1;
    return { version: latest, url: rel.html_url, newer: newer > 0 };
  });
  ipcMain.handle('app:openRelease', (_e, url) => {
    if (/^https:\/\/github\.com\/viniciusgambeta\/gravador-de-aulas\//.test(url || '')) shell.openExternal(url);
  });
}

function registerIpc() {
  registerMdeIpc();
  registerTranscribeIpc();
  registerExtrasIpc();
  // macOS asks the person before an app may see the screen, the camera or hear the microphone
  ipcMain.handle('perm:status', () => (REAL_MAC ? {
    screen: systemPreferences.getMediaAccessStatus('screen'),
    camera: systemPreferences.getMediaAccessStatus('camera'),
    mic: systemPreferences.getMediaAccessStatus('microphone'),
  } : null));
  ipcMain.handle('perm:open', (_e, kind) => {
    const pane = { screen: 'Privacy_ScreenCapture', camera: 'Privacy_Camera', mic: 'Privacy_Microphone' }[kind];
    if (REAL_MAC && pane) shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane}`);
  });

  ipcMain.handle('app:info', () => ({
    platform: MAC ? 'darwin' : process.platform,
    name: PKG.productName,
    version: app.getVersion(),
    channel: CHANNEL,
    test: CHANNEL === 'dev' && !!process.env.GRAVADOR_OFFSCREEN,
    defaultOutDir: defaultOutDir(),
  }));

  ipcMain.handle('settings:get', () => readSettings());
  ipcMain.handle('settings:set', (_e, patch) => {
    const shown = shownInRecording();
    settingsCache = { ...readSettings(), ...patch };
    writeSettingsSoon();
    if (shownInRecording() !== shown) applyCaptureVisibility(); // at once, even mid-recording
    return true;
  });

  ipcMain.handle('sources:list', async () => {
    const own = new Set(
      // the studio can be picked as a window to record only while it is allowed to show
      [shownInRecording() ? null : mainWin, barWin, scriptWin, zoomWin, regionWin].filter((w) => w && !w.isDestroyed()).map((w) => w.getMediaSourceId()),
    );
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 640, height: 360 },
      fetchWindowIcons: true,
    });
    const displays = screen.getAllDisplays();
    const primaryId = screen.getPrimaryDisplay().id;
    return sources
      .filter((s) => !own.has(s.id))
      .filter((s) => s.id.startsWith('screen') || !s.thumbnail.isEmpty())
      .map((s) => {
        const isScreen = s.id.startsWith('screen');
        const display = isScreen ? displays.find((d) => String(d.id) === String(s.display_id)) : null;
        const thumb = s.thumbnail.getSize();
        // real pixels: Windows tells; elsewhere, the size times the display's scale
        const px = !display ? null : process.platform === 'win32' ? screen.dipToScreenRect(null, display.bounds)
          : { width: Math.round(display.size.width * display.scaleFactor), height: Math.round(display.size.height * display.scaleFactor) };
        return {
          id: s.id,
          name: s.name,
          type: isScreen ? 'screen' : 'window',
          displayId: s.display_id || '',
          primary: display ? display.id === primaryId : false,
          width: px ? snapRes(px.width, STD_W) : thumb.width,
          height: px ? snapRes(px.height, STD_H) : thumb.height,
          thumbnail: s.thumbnail.toDataURL(),
          icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null,
        };
      });
  });

  ipcMain.handle('dialog:folder', async (_e, current) => {
    const res = await dialog.showOpenDialog(mainWin, {
      title: 'Escolha onde salvar as gravações',
      defaultPath: current || defaultOutDir(),
      properties: ['openDirectory', 'createDirectory'],
    });
    return res.canceled ? null : res.filePaths[0];
  });

  ipcMain.handle('shell:showItem', (_e, p) => shell.showItemInFolder(p));
  ipcMain.handle('shell:openPath', (_e, p) => shell.openPath(p));

  // --- recording file lifecycle
  ipcMain.handle('rec:prepare', async (_e, { outDir, ext, tracks = [], title = '' }) => {
    const dir = outDir || defaultOutDir();
    await fsp.mkdir(dir, { recursive: true });
    // The lesson's name (asked before recording) and the date name the folder;
    // the name alone names the video and the lesson in the MDE.
    const name = safeName(title) || '';
    const stamp = stampOf();
    const first = name ? `${name} - ${stamp}` : timestampName();
    let base = first;
    let i = 2;
    while (fs.existsSync(path.join(dir, base))) {
      base = `${first} (${i})`;
      i += 1;
    }
    // Every recording gets its own folder; the raw takes live in "originais"
    // until the final video is exported.
    let freeGB = null;
    try {
      const fsInfo = await fsp.statfs(dir);
      freeGB = (fsInfo.bavail * fsInfo.bsize) / 1e9;
    } catch { /* unknown */ }
    if (freeGB != null && freeGB < 1.5) {
      throw new Error(`Pouco espaço em disco: só ${freeGB.toFixed(1).replace('.', ',')} GB livres na pasta dos vídeos.`);
    }
    const folder = path.join(dir, base);
    const originalsDir = path.join(folder, 'originais');
    await fsp.mkdir(originalsDir, { recursive: true });
    const streams = {};
    for (const key of ['main', ...tracks]) {
      const name = TAKE_FILE[key];
      const tempPath = path.join(originalsDir, `${name} (gravando)${ext}`);
      const ws = fs.createWriteStream(tempPath);
      ws.on('error', (err) => sendMain('rec:error', err.message));
      streams[key] = { tempPath, path: path.join(originalsDir, `${name}.mp4`), ws };
    }
    rec = { folder, originalsDir, base, title: name || base, streams, note: {}, noteTimer: null };
    saveRecNote(rec);
    return { folder, base, freeGB };
  });

  ipcMain.handle('rec:chunk', (_e, key, buf) => {
    const s = rec && rec.streams[key];
    if (!s) return false;
    const data = Buffer.from(buf);
    return new Promise((resolve) => {
      if (s.ws.write(data)) resolve(true);
      else s.ws.once('drain', () => resolve(true));
    });
  });

  // The page tells what it knows about the recording as it goes (marks, zooms, layouts).
  ipcMain.on('rec:note', (_e, note) => {
    if (!rec) return;
    const r = rec;
    r.note = note && typeof note === 'object' ? note : {};
    clearTimeout(r.noteTimer);
    r.noteTimer = setTimeout(() => { if (rec === r) saveRecNote(r); }, 400);
  });

  ipcMain.handle('rec:discard', async () => {
    if (!rec) return true;
    const { streams, folder } = rec;
    clearTimeout(rec.noteTimer);
    rec = null;
    for (const s of Object.values(streams)) await closeStream(s.ws);
    await fsp.rm(folder, { recursive: true, force: true });
    return true;
  });

  ipcMain.handle('rec:finish', async (_e, { mime, meta = {} }) => {
    if (!rec) throw new Error('Nenhuma gravação ativa.');
    const { streams, folder, title } = rec;
    clearTimeout(rec.noteTimer);
    rec = null;
    await Promise.all(Object.values(streams).map((s) => closeStream(s.ws)));
    const { done, info, warnings } = await finalizeTakes({ folder, title, takes: streams, mime, meta });
    for (const f of Object.values(done)) createdFiles.add(f);
    fsp.rm(path.join(folder, 'gravando.json'), { force: true }).catch(() => {});
    if ((readSettings().prefs || {}).transcribeAuto !== false) transcriber.enqueue(folder);
    const stat = await fsp.stat(done.main);
    return {
      folder,
      title,
      path: done.main,
      url: pathToFileURL(done.main).href,
      size: stat.size,
      duration: info.duration,
      hasAudio: info.hasAudio,
      finalPath: path.join(folder, `${title}.mp4`),
      tracks: ['camera', 'screen'].filter((k) => done[k]).map((k) => ({
        key: k, source: done[k], output: path.join(folder, `${title} - ${TRACK_LABEL[k]}.mp4`),
      })),
      preview: done.preview || null,
      zoomSource: done.zoomsrc || done.screen || null,
      warning: warnings[0] || null,
    };
  });

  // --- gallery
  ipcMain.handle('gallery:list', (_e, dir) => listGallery(dir || defaultOutDir()));
  ipcMain.handle('gallery:rename', (_e, item, title) => renameItem(item, title));
  ipcMain.handle('gallery:trash', async (_e, item) => {
    const target = item.kind === 'project' ? item.folder : item.main;
    if (!target || !fs.existsSync(target)) return false;
    await shell.trashItem(target);
    return true;
  });
  ipcMain.handle('project:save', async (_e, folder, patch) => {
    if (!folder || !fs.existsSync(path.join(folder, 'projeto.json'))) return false;
    await writeProject(folder, patch);
    return true;
  });

  // --- media helpers for the editor
  ipcMain.handle('media:probe', (_e, file) => probe(file));
  ipcMain.handle('media:waveform', (_e, file) => cachedAudio(file, 'onda'));
  ipcMain.handle('media:timbre', (_e, file) => cachedAudio(file, 'timbre'));
  ipcMain.handle('zoom:cursor', (_e, displayId) => {
    const cursor = screen.getCursorScreenPoint();
    const d = displayFor(displayId) || screen.getDisplayNearestPoint(cursor);
    return { cursor, bounds: d.bounds };
  });
  ipcMain.on('zoom:frame', (_e, rect) => showZoomFrame(rect));
  ipcMain.handle('media:regionSpan', (_e, opts) => regionSpan(opts));
  ipcMain.handle('media:thumbs', (_e, file, duration) => thumbsFor(file, duration));
  ipcMain.handle('sync:measure', async (_e, buf) => {
    const file = path.join(os.tmpdir(), `gravador-sync-${Date.now()}.mp4`);
    await fsp.writeFile(file, Buffer.from(buf));
    try { return await measureSync(file); } finally { fsp.rm(file, { force: true }).catch(() => {}); }
  });
  ipcMain.handle('media:url', (_e, file) => pathToFileURL(file).href);
  // Video-only copy for the editor's players (no re-encode): a <video> with an
  // audio track opens a Windows audio stream on every play, which takes ~1 s.
  ipcMain.handle('media:proxyVideo', async (_e, file) => pathToFileURL(await proxyFor(file)).href);
  ipcMain.handle('media:cachedProxy', async (_e, file) => {
    const out = await cacheEntry('previa', file, '.mp4');
    return fs.existsSync(out) ? pathToFileURL(out).href : null;
  });
  ipcMain.handle('media:previewVideo', async (_e, file) => {
    const st = await fsp.stat(file);
    const dir = tmpPath('gravador-previas');
    await fsp.mkdir(dir, { recursive: true });
    const hash = require('crypto').createHash('sha1').update(`${file}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 16);
    const out = path.join(dir, `${hash}.mp4`);
    if (!fs.existsSync(out)) {
      const tmpOut = `${out}.part.mp4`;
      await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0:v:0', '-c', 'copy', '-an', '-movflags', '+faststart', tmpOut]);
      await fsp.rename(tmpOut, out);
    }
    return pathToFileURL(out).href;
  });

  ipcMain.handle('dialog:intro', async (_e, slot = 'h') => {
    const isLogo = slot === 'logo';
    const res = await dialog.showOpenDialog(mainWin, {
      title: isLogo ? 'Escolha a sua logo (PNG com fundo transparente fica melhor)' : 'Escolha o vídeo ou a imagem',
      properties: ['openFile'],
      filters: [isLogo
        ? { name: 'Imagem', extensions: ['png', 'jpg', 'jpeg', 'webp'] }
        : { name: 'Vídeo ou imagem', extensions: ['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', 'png', 'jpg', 'jpeg', 'webp'] }],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    const src = res.filePaths[0];
    const info = await probe(src);
    if (!info.hasVideo) throw new Error('Esse arquivo não tem imagem.');
    if (isLogo && !info.isImage) throw new Error('Escolha uma imagem (PNG, JPG ou WebP).');
    // Keep a private copy so the file survives if the original is moved.
    const SLOT_DIR = { h: 'horizontal', v: 'vertical', th: 'transicao-horizontal', tv: 'transicao-vertical', logo: 'logo' };
    const dir = path.join(app.getPath('userData'), 'intro', SLOT_DIR[slot] || 'horizontal');
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.mkdir(dir, { recursive: true });
    const dest = path.join(dir, `intro${path.extname(src).toLowerCase()}`);
    await fsp.copyFile(src, dest);
    return {
      path: dest,
      url: `${pathToFileURL(dest).href}?v=${Date.now()}`,
      name: path.basename(src),
      isImage: info.isImage,
      width: info.width,
      height: info.height,
      hasAudio: info.hasAudio && !info.isImage,
      // Transitions are short inserts: at most 3 s.
      duration: slot.startsWith('t') ? Math.min(3, info.isImage ? 2 : info.duration) : (info.isImage ? 3 : info.duration),
    };
  });

  ipcMain.handle('dialog:openVideo', async (_e, defaultPath) => {
    const res = await dialog.showOpenDialog(mainWin, {
      title: 'Abrir um vídeo para editar',
      defaultPath: defaultPath || defaultOutDir(),
      properties: ['openFile'],
      filters: [{ name: 'Vídeos', extensions: ['mp4', 'mov', 'webm', 'mkv', 'm4v', 'avi'] }],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    const file = res.filePaths[0];
    const info = await probe(file);
    if (!info.hasVideo) throw new Error('Esse arquivo não tem vídeo.');
    if (/ \(original\)\.mp4$/i.test(file)) createdFiles.add(file); // a recording of ours from an earlier session
    const stat = await fsp.stat(file);
    const dir = path.dirname(file);
    const base = path.basename(file, path.extname(file)).replace(/ \(original\)$/, '');
    let finalPath = path.join(dir, `${base}.mp4`);
    if (finalPath.toLowerCase() === file.toLowerCase() || fs.existsSync(finalPath)) {
      finalPath = uniquePath(dir, `${base} (editado)`, '.mp4');
    }
    return { path: file, url: pathToFileURL(file).href, size: stat.size, finalPath, ...info };
  });

  // Only files this app created (the "original" recordings) can be removed, and
  // they go to the Recycle Bin, never deleted outright.
  ipcMain.handle('file:trash', async (_e, file) => {
    if (!createdFiles.has(file)) return false;
    await shell.trashItem(file);
    createdFiles.delete(file);
    return true;
  });

  ipcMain.handle('export:run', (_e, job) => {
    const running = runExport(job);
    exportRun = running;
    running.catch(() => {}).finally(() => { if (exportRun === running) exportRun = null; });
    return running;
  });
  ipcMain.handle('export:cancel', () => {
    exportCancelled = true;
    for (const proc of exportProcs) proc.kill();
    return true;
  });

  // --- recording UI orchestration (main window <-> floating bar)
  ipcMain.handle('ui:startCountdown', async (_e, { seconds, layouts, active, orientation }) => {
    recording = true;
    transcriber.pause(); // the recording comes first
    syncShortcuts();
    if (keepAwakeId == null) keepAwakeId = powerSaveBlocker.start('prevent-display-sleep');
    if ((readSettings().prefs || {}).minimizeOnRecord && mainWin && !mainWin.isMinimized()) mainWin.minimize();
    if (seconds > 0) {
      await showBar('countdown', { seconds, layouts, active, orientation });
    } else {
      sendMain('rec:go');
    }
    return true;
  });

  ipcMain.handle('ui:recordingStarted', async (_e, payload) => {
    await showBar('bar', payload);
    return true;
  });

  // The record shortcut can come from another program: the studio comes forward to ask the lesson's name.
  ipcMain.handle('ui:focus', () => {
    if (!mainWin || mainWin.isDestroyed()) return false;
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    mainWin.focus();
    return true;
  });

  ipcMain.handle('ui:recordingEnded', () => {
    hideBar();
    if (mainWin && !mainWin.isDestroyed()) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
    }
    return true;
  });

  ipcMain.handle('ui:finalized', () => {
    recording = false;
    transcriber.resume();
    syncShortcuts();
    if (keepAwakeId != null) { powerSaveBlocker.stop(keepAwakeId); keepAwakeId = null; }
    if (quitAfterFinish) app.quit();
    return true;
  });

  ipcMain.on('rec:status', (_e, status) => sendBar('bar:status', status));

  // --- floating bar -> studio
  ipcMain.on('bar:countdownDone', () => sendMain('rec:go'));
  ipcMain.on('bar:cancel', () => {
    hideBar();
    sendMain('rec:cancel');
  });
  ipcMain.on('bar:action', (_e, action) => sendMain('bar:action', action));
  ipcMain.on('bar:resize', (_e, width) => {
    if (!barWin || barWin.isDestroyed()) return;
    const b = barWin.getBounds();
    if (b.height !== BAR_SIZE.height) return; // still in countdown mode
    const w = Math.round(Math.min(1400, Math.max(420, width)));
    if (w === b.width) return;
    const wa = screen.getDisplayMatching(b).workArea;
    const cx = b.x + b.width / 2;
    const x = Math.round(Math.min(wa.x + wa.width - w, Math.max(wa.x, cx - w / 2)));
    barWin.setBounds({ x, y: b.y, width: w, height: BAR_SIZE.height });
  });
  ipcMain.on('bar:openStudio', () => {
    if (mainWin && !mainWin.isDestroyed()) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
    }
  });
}

// ---------------------------------------------------------------- app lifecycle

app.whenReady().then(async () => {
  if (!gotLock) return; // a second copy: the first one comes forward instead
  // Old editor previews are only a cache.
  fsp.rm(tmpPath('gravador-previas'), { recursive: true, force: true }).catch(() => {});
  setTimeout(() => trimCache().catch(() => {}), 8000);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(['media', 'display-capture', 'clipboard-sanitized-write', 'notifications'].includes(permission));
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => (
    ['media', 'display-capture'].includes(permission)
  ));

  if (MAC) {
    setMacMenu();
    // the computer's sound: the page asks for a screen share and gets the sound with it
    session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
      desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
        .then((sources) => callback(sources.length ? { video: sources[0], audio: 'loopback' } : {}))
        .catch(() => callback({}));
    });
  }
  if (REAL_MAC) {
    // asked once by macOS itself; the screen has no such request (the page tells how to allow it)
    systemPreferences.askForMediaAccess('camera').catch(() => {});
    systemPreferences.askForMediaAccess('microphone').catch(() => {});
  }

  await applyBundledDefaults();
  registerIpc();
  createMainWindow();
  if (CHANNEL === 'stable') registerShortcuts();
  setTimeout(resumeMdeUploads, 4000); // pick up uploads interrupted by a restart
  setTimeout(resumeTranscriptions, 8000);
  setTimeout(() => recoverRecordings().catch(() => {}), 6000);
  setTimeout(() => sweepLeftovers().catch(() => {}), 25000);
});

app.on('second-instance', () => {
  if (!mainWin || mainWin.isDestroyed()) return;
  if (mainWin.isMinimized()) mainWin.restore();
  if (!mainWin.isVisible()) mainWin.show();
  mainWin.focus();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  flushSettings();
  // nothing of ours keeps running hidden: ffmpeg (previews, an export) and the transcription
  for (const proc of liveProcs) { try { proc.kill(); } catch { /* gone */ } }
  try { transcriber.pause(); } catch { /* not started */ }
});
app.on('window-all-closed', () => app.quit());

