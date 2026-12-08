const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('path');
const store = require('./store');
const engine = require('./engine');
const runtime = require('./runtime');
const components = require('./components');
const auth = require('./auth');
const updater = require('./updater');

const RENDERER = path.join(__dirname, 'renderer');
const MIN_SPLASH_MS = 2600;
const REPO_URL = 'https://github.com/coldvini/umbra';

let splash = null;
let main = null;
let cpuInfo = { appleSilicon: false, rosetta: true };
let logs = [];
let pendingFiles = [];
const tasks = new Map();
// null, or the update the UI should surface. status walks:
//   downloading → ready   (we fetched the new build; click to restart & install)
//   manual                (can't self-install here; click opens the download page)
let update = null;
let updateZip = null;

// Look for a newer release and, when we can install it ourselves, pull it down
// in the background so it's ready to apply with one click — no website visit.
async function checkForUpdate() {
  try {
    const found = await updater.check();
    if (!found) return;
    const canAuto = !!found.asset && updater.canSelfInstall();
    update = {
      version: found.version,
      page: found.page,
      status: canAuto ? 'downloading' : 'manual',
      pct: 0,
    };
    pushState();
    if (!canAuto) return;
    const dir = path.join(app.getPath('temp'), 'umbra-update');
    const zip = await updater.download(found.asset, dir, (pct) => {
      if (update && update.status === 'downloading') { update.pct = pct; pushStateSoon(); }
    });
    updateZip = zip;
    update.status = 'ready';
    update.pct = 100;
    pushState();
  } catch (e) {
    console.warn('Umbra: update check failed:', e.message);
    if (update && update.status === 'downloading') { update.status = 'manual'; pushState(); }
  }
}

app.setName('Umbra');
if (process.env.UMBRA_HOME) app.setPath('userData', process.env.UMBRA_HOME);

// Sign-in links come back from the browser as umbra://auth/callback?code=…
if (process.defaultApp) app.setAsDefaultProtocolClient('umbra', process.execPath, [path.resolve(process.argv[1] || '.')]);
else app.setAsDefaultProtocolClient('umbra');
// A second copy only hands its arguments to the first one and quits; it must not boot.
const firstInstance = app.requestSingleInstanceLock();
if (!firstInstance) app.quit();
const authUrl = (argv) => argv.find((a) => /^umbra:\/\//i.test(a));
app.on('open-url', (e, url) => {
  e.preventDefault();
  auth.handleUrl(url);
  focusMain();
});
app.on('second-instance', (_e, argv) => {
  const url = authUrl(argv);
  if (url) auth.handleUrl(url);
  focusMain();
});
if (authUrl(process.argv)) auth.handleUrl(authUrl(process.argv));

function focusMain() {
  if (!main || main.isDestroyed() || splash) return;
  if (main.isMinimized()) main.restore();
  main.show();
  main.focus();
}

// Called whenever the account changes; a ban also stops everything that's running.
let wasBanned = false;
function onAuthChange(st) {
  const isBanned = Boolean(st.banned);
  if (isBanned && !wasBanned) {
    for (const id of new Set(runtime.runningList().map((r) => r.bottleId))) runtime.kill(id).catch(() => {});
  }
  wasBanned = isBanned;
  pushState();
}

// Files opened from Finder ("Open With → Umbra" or double-clicking an .exe).
app.on('open-file', (e, file) => {
  e.preventDefault();
  pendingFiles.push(file);
  // The window may have been closed while Umbra kept running in the Dock.
  if (app.isReady() && !main && !splash) {
    createMain();
    main.once('ready-to-show', () => main.show());
  }
  flushFiles();
});

function flushFiles() {
  if (!main || main.webContents.isLoading() || !pendingFiles.length) return;
  send('open-files', pendingFiles.splice(0));
}

function send(channel, payload) {
  if (main && !main.isDestroyed()) main.webContents.send(channel, payload);
}

function onRuntimeEvent(type, payload) {
  if (type === 'log') {
    logs.push(payload);
    if (logs.length > 3000) logs = logs.slice(-2000);
    send('log', payload);
  } else if (type === 'running') {
    pushState();
  } else if (type === 'crashed' || type === 'steam-failed') {
    send(type, payload);
  } else if (type === 'installed') {
    pushState();
    send('installed', payload);
  }
}

function state() {
  const s = store.get();
  return {
    bottles: s.bottles,
    apps: s.apps,
    settings: s.settings,
    engine: runtime.getEngine(),
    platform: process.platform,
    engineKind: runtime.engineKind(),
    cpu: cpuInfo,
    running: runtime.runningList(),
    steam: runtime.steamStatus(),
    store: runtime.storeStatus(),
    tasks: [...tasks.values()],
    version: app.getVersion(),
    update,
    auth: { ...auth.state(), locked: auth.locked() },
    // Whether the signed-in account has already seen the first-run guide.
    guideSeen: (store.get().guideSeenUsers || []).includes(auth.state().user?.id),
  };
}

function pushState() {
  send('state', state());
}

// Coalesce bursty updates (e.g. per-chunk download progress) into one redraw.
let pushTimer = null;
function pushStateSoon() {
  if (pushTimer) return;
  pushTimer = setTimeout(() => { pushTimer = null; pushState(); }, 300);
}

// Long-running jobs report progress to the UI as a task.
async function task(id, label, fn) {
  if (tasks.has(id)) throw new Error('That is already in progress');
  const t = { id, label, pct: 0, detail: 'Starting…' };
  tasks.set(id, t);
  pushState();
  try {
    return await fn((pct, detail) => {
      t.pct = pct;
      if (detail) t.detail = detail;
      send('task', t);
    }, t);
  } finally {
    tasks.delete(id);
    pushState();
  }
}

function createSplash() {
  splash = new BrowserWindow({
    width: 560,
    height: 380,
    frame: false,
    resizable: false,
    movable: true,
    transparent: true,
    backgroundColor: '#00000000',
    show: false,
    center: true,
    hasShadow: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  splash.loadFile(path.join(RENDERER, 'splash.html'));
  splash.webContents.on('will-navigate', (e) => e.preventDefault());
  splash.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Closing the splash early (⌘W) shouldn't leave Umbra running with no window.
  splash.on('closed', () => { splash = null; ipcMain.emit('splash:done'); });
  splash.once('ready-to-show', () => splash.show());
  return new Promise((r) => splash.webContents.once('did-finish-load', r));
}

function splashStep(pct, label) {
  if (splash && !splash.isDestroyed()) splash.webContents.send('splash:progress', { pct, label });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot() {
  const started = Date.now();
  await createSplash();
  splashStep(8, 'Loading configuration');
  store.load();
  await sleep(250);
  splashStep(22, 'Detecting Wine engine');
  runtime.init(onRuntimeEvent);
  const eng = await engine.detect(store.get().settings.enginePath);
  runtime.setEngine(eng);
  splashStep(46, eng ? `Engine found — ${eng.version || eng.source}` : 'No engine yet — you can install it in a click');
  await sleep(250);
  cpuInfo = await engine.cpu();
  splashStep(60, cpuInfo.appleSilicon ? (cpuInfo.rosetta ? 'Rosetta 2 ready' : 'Rosetta 2 not installed') : 'Checking processor');
  await sleep(200);
  splashStep(74, `Loading ${store.get().bottles.length} bottle(s) and ${store.get().apps.length} app(s)`);
  runtime.refreshIcons();
  needsSetupForEngine();
  runtime.migrateSteamArgs();
  runtime.retryFailedComponents();
  if (auth.configured()) {
    splashStep(82, 'Checking your account');
    await auth.init(onAuthChange).catch((e) => console.warn('Umbra: account init failed:', e.message));
  } else {
    await auth.init(onAuthChange);
  }
  createMain();
  await new Promise((r) => main.once('ready-to-show', r));
  splashStep(90, 'Preparing interface');
  await sleep(Math.max(0, MIN_SPLASH_MS - (Date.now() - started)));
  const done = splash ? new Promise((r) => ipcMain.once('splash:done', r)) : null;
  splashStep(100, 'Ready');
  await done;
  main.show();
  if (splash && !splash.isDestroyed()) splash.close();
  splash = null;
  flushFiles();
  checkForUpdate();
}

function createMain() {
  main = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 640,
    show: false,
    backgroundColor: '#000000',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 18, y: 18 },
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  main.loadFile(path.join(RENDERER, 'index.html'));
  main.webContents.on('did-finish-load', flushFiles);
  // Only web links leave the app (in the browser). The window itself never navigates away
  // from Umbra's own page, since that page has access to everything Umbra can do.
  main.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  main.webContents.on('will-navigate', (e) => e.preventDefault());
  main.webContents.on('will-attach-webview', (e) => e.preventDefault());
  main.on('closed', () => { main = null; });
}

// Until someone signs in (and isn't banned), only these calls work: no guests.
const OPEN = /^(state|logs|auth:.*|open:external|update:.*)$/;

function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      if (auth.locked() && !OPEN.test(channel)) throw new Error(auth.state().banned ? 'This device is banned from Umbra' : 'Sign in to use Umbra');
      const value = await fn(...args);
      return { ok: true, value };
    } catch (err) {
      runtimeLog(err.message, 'error');
      return { ok: false, error: err.message };
    } finally {
      if (!READ_ONLY.has(channel)) pushState();
    }
  });
}

const READ_ONLY = new Set(['state', 'logs']);

function runtimeLog(line, level) {
  onRuntimeEvent('log', { t: Date.now(), level, line });
}

handle('state', () => state());
handle('logs', () => logs);
handle('logs:clear', () => { logs = []; });

handle('engine:install', () => task('engine', 'Installing the Windows engine', async (p) => {
  const eng = await engine.install(p);
  runtime.setEngine(eng);
  store.get().settings.enginePath = null;
  needsSetupForEngine();
  store.save();
  return eng;
}));

// Bottles built by another engine can't be reused, so a new engine means running setup
// again (it builds a fresh bottle and reinstalls Steam and the Windows tools there).
function needsSetupForEngine() {
  const s = store.get();
  if (runtime.getEngine() && s.bottles.length && !runtime.mainBottle()) s.settings.setupDone = false;
}
handle('engine:choose', async () => {
  const r = await dialog.showOpenDialog(main, { title: 'Choose a wine or wine64 binary', properties: ['openFile', 'treatPackageAsDirectory'] });
  if (r.canceled) return null;
  const eng = await engine.detect(r.filePaths[0], { strict: true });
  if (!eng) throw new Error('That file isn’t a Wine program Umbra can run');
  store.get().settings.enginePath = eng.path;
  store.save();
  runtime.setEngine(eng);
  return eng;
});
// First-run setup. Each step reports its own state so the welcome screen can
// show a checklist; optional steps that fail are reported and skipped.
handle('setup:all', (opts = {}) => task('setup', 'Setting up Umbra', async (p, t) => {
  const want = { steam: true, tools: true, components: true, dotnet: false, ...opts };
  const steps = [
    ...(cpuInfo.appleSilicon ? [{ id: 'rosetta', label: 'Rosetta 2 (runs Windows code on Apple Silicon)', required: true }] : []),
    { id: 'engine', label: 'Windows compatibility engine', required: true },
    { id: 'bottle', label: 'Windows 10 environment', required: true },
    ...(want.tools ? [{ id: 'tools', label: 'Windows essentials (Task Manager, File Explorer…)' }] : []),
    ...(want.components ? [{ id: 'components', label: 'Game components (Visual C++, DirectX)' }] : []),
    ...(want.dotnet ? [{ id: 'dotnet', label: '.NET for Windows apps' }] : []),
    ...(want.steam ? [{ id: 'steam', label: 'Steam' }] : []),
  ].map((x) => ({ ...x, state: 'pending' }));
  t.steps = steps;
  const span = 1 / steps.length;
  let b = runtime.mainBottle();
  const run = {
    rosetta: async () => { if (!cpuInfo.rosetta) { await engine.installRosetta(); cpuInfo = await engine.cpu(); } },
    engine: async (sp) => { if (!runtime.getEngine()) runtime.setEngine(await engine.install(sp)); },
    bottle: async (sp) => { if (!b) b = await runtime.createBottle({ name: store.get().bottles.length ? 'Main' : 'Default', winver: 'win10' }, sp); },
    tools: async () => { runtime.addWindowsTools(b.id); },
    components: async (sp) => {
      for (const [i, c] of ['vcrun', 'directx9'].entries()) {
        if (!b.components?.[c]) await runtime.installComponent(b.id, c, (f, l) => sp((i + (f ?? 0)) / 2, l));
      }
    },
    dotnet: async (sp) => { if (!b.components?.dotnet8) await runtime.installComponent(b.id, 'dotnet8', sp); },
    steam: async (sp) => { if (!runtime.steamStatus().installed) await runtime.installSteam(sp); },
  };
  for (const [i, step] of steps.entries()) {
    step.state = 'active';
    p(i * span, step.label);
    try {
      await run[step.id]((f, l) => p((i + Math.min(1, f ?? 0)) * span, l || step.label));
      step.state = 'done';
    } catch (e) {
      step.state = 'failed';
      step.error = e.message;
      runtimeLog(`Setup: ${step.label} failed: ${e.message}`, 'warn');
      if (step.required) { p(i * span, step.error); throw e; }
    }
    p((i + 1) * span, step.label);
  }
  store.get().settings.setupDone = true;
  store.save();
  p(1, 'All set');
  return steps;
}));
handle('store:list', () => runtime.storeStatus());
handle('store:install', (id) => {
  const item = runtime.storeStatus().find((x) => x.id === id);
  return task(`store:${id}`, `Installing ${item?.name || id}`, (p) => runtime.installFromStore(id, p));
});
handle('app:fix', (id) => {
  const a = store.get().apps.find((x) => x.id === id);
  return task(`fix:${id}`, `Fixing ${a?.name || 'app'}`, (p) => runtime.fixCommonProblems(id, p));
});
handle('engine:list', () => engine.detectAll());
handle('engine:use', async (p) => {
  const eng = await engine.detect(p, { strict: true });
  if (!eng) throw new Error('That engine is no longer available');
  store.get().settings.enginePath = p;
  store.save();
  runtime.setEngine(eng);
  return eng;
});
handle('engine:redetect', async () => {
  const eng = await engine.detect(store.get().settings.enginePath);
  runtime.setEngine(eng);
  cpuInfo = await engine.cpu();
  return eng;
});
handle('engine:rosetta', async () => {
  await engine.installRosetta();
  cpuInfo = await engine.cpu();
});

// The settings the UI may change. The engine is picked through engine:choose/engine:use,
// which check that it's a real Wine, so here it can only be reset to automatic.
const UI_SETTINGS = new Set(['msync', 'esync', 'metalHud', 'verboseLogs']);
handle('settings:set', (patch = {}) => {
  const s = store.get().settings;
  for (const [k, v] of Object.entries(patch)) {
    if (UI_SETTINGS.has(k)) s[k] = Boolean(v);
    else if (k === 'enginePath' && v === null) s.enginePath = null;
    else throw new Error(`Unknown setting ${k}`);
  }
  store.save();
});

handle('bottle:create', (opts) => task(`bottle:${opts.name}`, `Creating bottle “${opts.name}”`, (p) => runtime.createBottle(opts, p)));
handle('bottle:delete', async (id) => {
  const b = runtime.bottle(id);
  const r = await dialog.showMessageBox(main, {
    type: 'warning', buttons: ['Delete', 'Cancel'], defaultId: 1, cancelId: 1,
    message: `Delete “${b.name}”?`, detail: 'Everything installed in this bottle will be permanently removed.',
  });
  if (r.response === 0) await runtime.deleteBottle(id);
});
handle('bottle:backup', async (id) => {
  const b = runtime.bottle(id);
  const stamp = new Date().toISOString().slice(0, 10);
  const r = await dialog.showSaveDialog(main, {
    title: `Back up “${b.name}”`,
    defaultPath: require('path').join(app.getPath('downloads'), `Umbra ${b.name} ${stamp}.tar.gz`),
    filters: [{ name: 'Bottle backup', extensions: ['gz'] }],
  });
  if (r.canceled) return null;
  return task(`backup:${id}`, `Backing up “${b.name}”`, async (p) => {
    p(0.1, 'Stopping programs in the bottle…');
    await runtime.kill(id).catch(() => {});
    p(0.3, 'Compressing — large bottles can take a few minutes…');
    const prefix = runtime.prefixOf(b);
    await engine.exec('tar', ['-czf', r.filePath, '-C', require('path').dirname(prefix), require('path').basename(prefix)], { timeout: 60 * 60 * 1000 });
    p(1, 'Backup saved');
    shell.showItemInFolder(r.filePath);
    return r.filePath;
  });
});
handle('bottle:winver', (id, v) => runtime.setWinver(id, v));
handle('bottle:retina', (id, on) => runtime.setRetina(id, on));
handle('components:list', () => components.LIST);
handle('bottle:component', (id, comp) => {
  const b = runtime.bottle(id);
  const c = components.LIST.find((x) => x.id === comp);
  return task(`comp:${id}:${comp}`, `${c?.name || comp} → ${b.name}`, (p) => runtime.installComponent(id, comp, p));
});
handle('bottle:winetricks', (id, verb) => task(`wt:${id}`, `winetricks ${verb}`, (p) => runtime.runWinetricks(id, verb, p)));
handle('bottle:dxvk', (id, on) => task(`dxvk:${id}`, `${on ? 'Enabling' : 'Disabling'} DXVK`, (p) => runtime.setDxvk(id, on, p)));
handle('bottle:tool', (id, name) => runtime.tool(id, name));
handle('bottle:drive', (id) => shell.openPath(runtime.driveC(id)));
handle('bottle:kill', (id) => runtime.kill(id));
handle('bottle:scan', (id) => runtime.scan(id));

handle('app:add', (opts) => runtime.addApp(opts));
handle('app:update', (id, patch) => runtime.updateApp(id, patch));
handle('app:remove', (id) => runtime.removeApp(id));
handle('app:uninstall', async (id) => {
  const { app: a, dir, alsoRemoves, otherPrograms = [] } = runtime.uninstallInfo(id);
  if (!dir) throw new Error(`${a.name} can’t be uninstalled automatically. You can still remove it from your Library.`);
  const r = await dialog.showMessageBox(main, {
    type: 'warning', buttons: ['Uninstall', 'Cancel'], defaultId: 1, cancelId: 1,
    message: `Uninstall ${a.name}?`,
    detail: `This deletes ${a.name} from your Mac${alsoRemoves.length ? `, along with ${alsoRemoves.join(', ')}` : ''}. Saved games stored inside its folder are deleted too.`
      + (otherPrograms.length ? `\n\nIts folder also contains ${otherPrograms.join(', ')}. They will be deleted too.` : ''),
  });
  if (r.response !== 0) return null;
  return runtime.uninstallApp(id);
});
handle('app:uninstall-all', async () => {
  const r = await dialog.showMessageBox(main, {
    type: 'warning', buttons: ['Uninstall Everything', 'Cancel'], defaultId: 1, cancelId: 1,
    message: 'Uninstall everything?',
    detail: 'This removes the Windows engine, all your bottles, installed games and apps, and downloaded files from your Mac. Umbra itself and your account stay, and you can set it all up again afterwards. This can’t be undone.',
  });
  if (r.response !== 0) return false;
  await task('uninstall-all', 'Uninstalling everything', (p) => runtime.uninstallEverything(p));
  return true;
});
handle('steam:readd', () => runtime.readdSteam());
handle('steam:repair', async () => {
  const st = runtime.steamStatus();
  const open = st.bottleId ? runtime.runningIn(st.bottleId).filter((r) => !/steam/i.test(r.name || '')) : [];
  if (open.length) {
    const r = await dialog.showMessageBox(main, {
      type: 'warning', buttons: ['Repair Steam', 'Cancel'], defaultId: 1, cancelId: 1,
      message: 'Repair Steam?',
      detail: `This closes everything running alongside Steam: ${open.map((x) => x.name).join(', ')}. Unsaved progress will be lost.`,
    });
    if (r.response !== 0) return false;
  }
  task('steam-repair', 'Repairing Steam', (p) => runtime.repairSteam(p)).catch((e) => runtimeLog(`Repair Steam failed: ${e.message}`, 'error'));
  return true;
});
handle('app:run', async (id) => {
  // Visual C++ and DirectX (and Steam's game graphics) go in before the first launch, so
  // games don't fail with missing-DLL errors and nobody has to click Fix Common Problems.
  const a = store.get().apps.find((x) => x.id === id);
  if (a && runtime.appNeedsRuntimes(a)) {
    await task(`runtimes:${a.bottleId}`, 'Installing what this app needs (first launch only)', (p) => runtime.ensureAppRuntimes(a, p))
      .catch((e) => runtimeLog(`Setting up ${a.name} failed: ${e.message}`, 'warn'));
  }
  return runtime.runApp(id);
});
handle('app:reveal', (id) => {
  const a = store.get().apps.find((x) => x.id === id);
  if (a) shell.showItemInFolder(a.exe);
});

handle('app:launcher', async (id) => {
  const where = await runtime.createMacLauncher(id);
  shell.showItemInFolder(where);
  return where;
});
handle('run:file', async (opts) => {
  // Same first-launch setup as Library apps, except for installers (they bring their own).
  const a = { exe: opts.file, bottleId: opts.bottleId, name: path.basename(opts.file) };
  if (opts.bottleId && !runtime.isInstaller(opts.file) && runtime.appNeedsRuntimes(a)) {
    await task(`runtimes:${a.bottleId}`, 'Installing what this app needs (first launch only)', (p) => runtime.ensureAppRuntimes(a, p))
      .catch((e) => runtimeLog(`Setting up ${a.name} failed: ${e.message}`, 'warn'));
  }
  return runtime.launch(opts);
});
handle('run:stop', (runId) => runtime.stop(runId));

handle('dialog:exe', async () => {
  const r = await dialog.showOpenDialog(main, {
    title: 'Choose a Windows program',
    properties: ['openFile'],
    filters: [{ name: 'Windows programs', extensions: ['exe', 'msi', 'bat', 'cmd', 'lnk'] }, { name: 'All files', extensions: ['*'] }],
  });
  return r.canceled ? null : r.filePaths[0];
});

handle('steam:import', () => {
  const st = runtime.steamStatus();
  if (!st.bottleId) throw new Error('Install Steam first');
  return runtime.importSteamGames(st.bottleId).map((a) => a.name);
});
handle('steam:install', () => task('steam', 'Installing Steam', (p) => runtime.installSteam(p)));

handle('open:external', (url) => {
  if (!/^https:\/\//i.test(String(url))) throw new Error('Only web links can be opened');
  return shell.openExternal(url);
});

// Apply a downloaded update: hand off to the detached swap-and-relaunch helper,
// then quit so it can replace the bundle. Returns false if nothing is ready.
handle('update:install', async () => {
  if (!update || update.status !== 'ready' || !updateZip) return false;
  try {
    updater.apply(updateZip);
  } catch (e) {
    if (e.message === 'no-permission') { update.status = 'manual'; pushState(); }
    throw new Error("Couldn't install the update automatically — opening the download page instead.");
  }
  setTimeout(() => app.quit(), 150);
  return true;
});

// Fallback when we can't self-install: open the release download page.
handle('update:open', () => shell.openExternal(update?.page || updater.RELEASE_PAGE));

handle('auth:email-in', (email, password) => auth.signInEmail(email, password));
handle('auth:email-up', (email, password, name) => auth.signUpEmail(email, password, name));
handle('auth:provider', (provider) => auth.signInProvider(provider));
handle('auth:cancel', () => auth.cancelPending());
handle('auth:reset', (email) => auth.resetPassword(email));
handle('auth:set-password', (password) => auth.setPassword(password));
handle('auth:retry', () => auth.retry());
handle('auth:sign-out', async () => {
  for (const id of new Set(runtime.runningList().map((r) => r.bottleId))) await runtime.kill(id).catch(() => {});
  await auth.signOut();
});
handle('admin:list', () => auth.adminList());
handle('admin:hwid', (hwid, banned, reason) => auth.adminHwidBan(hwid, banned, reason));
handle('admin:user', (id, banned, reason, devices) => auth.adminUserBan(id, banned, reason, devices));

// Remembers that the signed-in account has seen the first-run guide.
handle('guide:seen', () => {
  const uid = auth.state().user?.id;
  if (!uid) return;
  const s = store.get();
  if (!(s.guideSeenUsers || []).includes(uid)) {
    s.guideSeenUsers = [...(s.guideSeenUsers || []), uid];
    store.save();
  }
});

app.whenReady().then(() => {
  if (process.platform === 'darwin') {
    const cmd = (name) => () => send('menu', name);
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' },
      {
        label: 'File',
        submenu: [
          { label: 'Run Windows Program…', accelerator: 'Cmd+O', click: cmd('run-exe') },
          { label: 'Add App to Library…', accelerator: 'Cmd+Shift+A', click: cmd('add-app') },
          { label: 'New Bottle…', accelerator: 'Cmd+N', click: cmd('new-bottle') },
          { type: 'separator' },
          { label: 'Get Apps…', click: () => send('menu', 'nav:store') },
          { type: 'separator' },
          { role: 'close' },
        ],
      },
      { role: 'editMenu' },
      {
        label: 'View',
        submenu: [
          ...[['Library', 'library'], ['Get Apps', 'store'], ['Settings', 'settings'], ['Bottles', 'bottles'], ['Console', 'console']]
            .map(([label, id], i) => ({ label, accelerator: `Cmd+${i + 1}`, click: () => send('menu', `nav:${id}`) })),
          { type: 'separator' },
          { role: 'reload' }, { role: 'togglefullscreen' },
        ],
      },
      { role: 'windowMenu' },
      { role: 'help', submenu: [{ label: 'Umbra on GitHub', click: () => shell.openExternal(REPO_URL) }] },
    ]));
  } else {
    Menu.setApplicationMenu(null);
  }
  if (firstInstance) boot();
});

app.on('activate', () => {
  if (main || splash) return;
  createMain();
  main.once('ready-to-show', () => main.show());
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  runtime.creditPlaytime();
  store.flush();
});
