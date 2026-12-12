import { app, BrowserWindow, dialog, ipcMain, shell, Menu, Notification } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import * as ollama from './ollama';
import * as mcp from './mcp';
import * as agent from './agent';
import * as skills from './skills';
import * as rtk from './rtk';
import * as re from './re';
import * as ghidra from './ghidra';
import * as setup from './setup';
import * as ghSetup from './ghidra-setup';
import * as update from './update';
import * as providers from './providers';
import * as design from './design';
import * as sys from './system';
import * as fsx from './fsx';
import * as semantic from './semantic';
import * as quick from './quick';
import * as prompts from './prompts';
import * as compare from './compare';
import * as whisper from './whisper';
import * as scheduler from './scheduler';
import { isInsideAllowed } from './security';
import { readJournal, undo, undoRun, housekeeping } from './journal';
import * as winState from './window-state';
import { loadSettings, saveSettings, listConversations, getConversation, deleteConversation, saveConversation, searchConversations, uid } from './store';
import { conversationToMarkdown, exportFileName } from '../shared/convExport';
import type { ConfirmRequest, Conversation, ScheduledTask, Settings } from '../shared/types';
// Le nom affiché passe à « Kron » ; le dossier de données reste « KronAi » pour ne perdre ni conversations ni réglages.
// Sauf si un dossier est imposé au lancement (--user-data-dir, utilisé par les tests d'interface).
if (!app.commandLine.hasSwitch('user-data-dir')) app.setPath('userData', path.join(app.getPath('appData'), 'KronAi'));


let win: BrowserWindow | null = null;
let quitting = false;
/** N'envoie à l'interface que si la fenêtre existe encore (évite « Object has been destroyed » à la fermeture). */
const send = (ch: string, payload: any) => {
  if (quitting || !win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  try { win.webContents.send(ch, payload); } catch { /* fenêtre en cours de fermeture */ }
};

// ---------- Confirmations utilisateur ----------
const pendingConfirms = new Map<string, (ok: boolean) => void>();
function confirm(req: ConfirmRequest, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    pendingConfirms.set(req.id, resolve);
    signal.addEventListener('abort', () => { if (pendingConfirms.delete(req.id)) { send('confirm:cancel', req.id); resolve(false); } }, { once: true });
    send('confirm:request', req);
    if (win && !win.isDestroyed()) win.flashFrame(true);
  });
}

let designRun: AbortController | null = null;
let indexRun: AbortController | null = null;
let compareRun: AbortController | null = null;
const MAX_IMAGE_BYTES = 15_000_000;
let previewWin: BrowserWindow | null = null;

/**
 * Convertit un SVG en PNG avec une fenêtre invisible.
 * Le SVG a déjà été nettoyé (ni script ni appel réseau) et la page est verrouillée par une CSP
 * qui n'autorise rien d'extérieur : la fenêtre ne peut rien charger ni exécuter.
 */
async function svgToPng(svg: string, width: number): Promise<Buffer> {
  const vb = /viewBox\s*=\s*["']([^"']+)["']/i.exec(svg)?.[1]?.trim().split(/[\s,]+/).map(Number);
  const ratio = vb && vb.length === 4 && vb[2] > 0 ? vb[3] / vb[2] : 1;
  const w = Math.max(16, Math.min(Math.round(width) || 1200, 4000));
  const hgt = Math.max(16, Math.min(Math.round(w * ratio), 4000));
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<style>html,body{margin:0;padding:0;background:transparent}svg{display:block;width:${w}px;height:${hgt}px}</style>
</head><body>${svg}</body></html>`;
  const off = new BrowserWindow({
    width: w, height: hgt, show: false, frame: false, transparent: true,
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, offscreen: true, javascript: false },
  });
  try {
    await off.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    await new Promise((r) => setTimeout(r, 250)); // laisse le rendu se terminer
    const img = await off.webContents.capturePage();
    return img.toPNG();
  } finally {
    off.destroy();
  }
}

function createWindow() {
  const st = winState.load();
  win = new BrowserWindow({
    x: st.x,
    y: st.y,
    width: st.width,
    height: st.height,
    minWidth: winState.MIN.width,
    minHeight: winState.MIN.height,
    show: false, // affichée une fois la taille restaurée : pas de fenêtre qui saute au démarrage
    backgroundColor: '#0d0f14',
    title: 'Kron',
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  if (st.maximized) win.maximize();
  win.once('ready-to-show', () => win?.show());

  // La taille est enregistrée à la fermeture, et aussi au redimensionnement
  // (en cas d'arrêt brutal, la dernière taille connue reste la bonne).
  const remember = () => {
    if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    const max = win.isMaximized();
    // Sur une fenêtre agrandie, on garde la taille « restaurée » pour la prochaine réduction.
    const b = max ? win.getNormalBounds() : win.getBounds();
    winState.save({ x: b.x, y: b.y, width: b.width, height: b.height, maximized: max });
  };
  let timer: NodeJS.Timeout | null = null;
  const rememberSoon = () => { if (timer) clearTimeout(timer); timer = setTimeout(remember, 400); };
  win.on('resize', rememberSoon);
  win.on('move', rememberSoon);
  win.on('maximize', rememberSoon);
  win.on('unmaximize', rememberSoon);
  win.on('close', () => { if (timer) clearTimeout(timer); remember(); });

  // Sous macOS, supprimer tout le menu désactiverait aussi ⌘C / ⌘V / ⌘Q : on garde le minimum.
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
  } else {
    Menu.setApplicationMenu(null);
  }
  // La fenêtre de question rapide, cachée, empêcherait l'application de se fermer.
  win.on('closed', () => { win = null; quick.dispose(); });
  // Les liens externes s'ouvrent dans le navigateur, jamais dans l'app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(process.env.KRONAI_DEV_URL || 'file://')) e.preventDefault();
  });
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win?.webContents.toggleDevTools();
  });
  if (process.env.KRONAI_DEV_URL) win.loadURL(process.env.KRONAI_DEV_URL);
  else win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

/** Montre la fenêtre principale sur une conversation (notification, question rapide). */
function showConversation(id: string) {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  send('nav:conversation', id);
}

/** Exécute une tâche planifiée comme une demande normale ; le résultat rejoint l'historique. */
async function execTask(t: ScheduledTask): Promise<{ conversationId?: string; error?: string }> {
  const s = loadSettings();
  const names = (await ollama.listModels().catch(() => [])).map((m) => m.name);
  const model = [s.modeModels[t.mode], s.defaultModel, names[0]].find((m) => m && names.includes(m));
  if (!model) return { error: 'Ollama est hors ligne ou aucun modèle n’est installé.' };
  let conv: Conversation | undefined;
  await agent.run({ runId: uid('task_'), text: t.prompt, model, mode: t.mode }, (ev) => {
    if (ev.type === 'done') conv = ev.conversation;
    send('agent:event', ev);
  }, confirm);
  if (!conv) return { error: 'La tâche n’a pas abouti.' };
  conv.title = `⏰ ${t.name}`;
  saveConversation(conv);
  const error = conv.messages.at(-1)?.error;
  if (Notification.isSupported()) {
    const n = new Notification({ title: error ? `Tâche « ${t.name} » : erreur` : `Tâche « ${t.name} » terminée`, body: (error || conv.messages.at(-1)?.content || '').slice(0, 180) });
    const id = conv.id;
    n.on('click', () => showConversation(id));
    n.show();
  }
  return { conversationId: conv.id, error };
}

function h(channel: string, fn: (...args: any[]) => any) {
  ipcMain.handle(channel, async (_e, ...args) => fn(...args));
}

function registerIpc() {
  // Paramètres
  h('settings:get', () => loadSettings());
  h('settings:save', async (patch: Partial<Settings>) => {
    const before = loadSettings();
    const s = saveSettings(patch);
    if (patch.mcpServers && JSON.stringify(before.mcpServers) !== JSON.stringify(s.mcpServers)) {
      await mcp.stopAll();
      mcp.startAll();
    }
    if (patch.disabledTools) send('mcp:changed', null);
    if (patch.ghidraPath !== undefined && patch.ghidraPath !== before.ghidraPath) {
      ghidra.invalidate();
      ghidra.detect(true).finally(() => send('mcp:changed', null));
    }
    if (patch.quickShortcut !== undefined && patch.quickShortcut !== before.quickShortcut) quick.register(s.quickShortcut);
    return s;
  });

  // Question rapide (raccourci global)
  h('quick:hide', () => quick.hide());
  h('quick:pending', () => quick.pendingOpen());
  h('quick:shortcut-status', () => quick.shortcutStatus());
  h('quick:open-in-app', (id: string) => {
    quick.hide();
    showConversation(String(id ?? ''));
  });

  // Ollama
  h('ollama:status', () => ollama.status());
  h('ollama:models', () => ollama.listModels());
  h('ollama:running', () => ollama.running());
  h('ollama:ps-cli', () => ollama.ollamaPsCli());
  h('ollama:delete', (model: string) => ollama.deleteModel(model));
  h('ollama:warmup', (model: string) => agent.warmup(model));
  h('ollama:unload', (model: string) => ollama.unload(model));
  h('ollama:pull', (model: string) => { ollama.pull(model, (p) => send('ollama:pull-progress', p)); return true; });
  h('ollama:pull-cancel', (model: string) => ollama.cancelPull(model));

  // MCP
  h('mcp:status', () => mcp.statuses());
  h('mcp:tools', () => mcp.allTools());
  h('mcp:reconnect', async (id: string) => {
    const cfg = loadSettings().mcpServers.find((s) => s.id === id);
    if (cfg) await mcp.connect(cfg);
    return mcp.statuses();
  });
  h('mcp:log', (id: string) => mcp.serverLog(id));
  h('mcp:call', (name: string, args: any) => agent.manualCall(name, args, confirm));

  // Agent / conversations
  // Les événements reviennent à la fenêtre qui a lancé la tâche (fenêtre principale ou question rapide).
  ipcMain.handle('agent:run', (e, input: agent.RunInput) => {
    const target = e.sender;
    agent.run(input, (ev) => { if (!quitting && !target.isDestroyed()) target.send('agent:event', ev); }, confirm);
    return true;
  });
  h('agent:abort', (runId: string) => agent.abort(runId));
  h('confirm:respond', (id: string, ok: boolean) => { const r = pendingConfirms.get(id); pendingConfirms.delete(id); r?.(ok); });
  h('conv:list', () => listConversations());
  h('conv:get', (id: string) => getConversation(id));
  h('conv:delete', (id: string) => deleteConversation(id));
  h('conv:rename', (id: string, title: string) => { const c = getConversation(id); if (c) { c.title = title; saveConversation(c); } });
  h('conv:search', (q: string) => searchConversations(String(q ?? '')));
  h('conv:export', async (id: string) => {
    const c = getConversation(id);
    if (!c) throw new Error('Conversation introuvable.');
    const r = await dialog.showSaveDialog(win!, { defaultPath: path.join(app.getPath('documents'), exportFileName(c)), filters: [{ name: 'Markdown', extensions: ['md'] }] });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, conversationToMarkdown(c), 'utf8');
    return r.filePath;
  });

  // Skills (/caveman…) et rtk
  h('skills:list', () => skills.listSkills());
  h('skills:save', (name: string, description: string, body: string) => skills.saveCustomSkill(name, description, body));
  h('skills:delete', (name: string) => skills.deleteCustomSkill(name));
  h('skills:open-folder', () => shell.openPath(skills.skillsFolder()));
  // Comparaison de modèles : les événements reviennent à la fenêtre qui l'a lancée.
  ipcMain.handle('compare:run', (e, id: string, models: string[], prompt: string) => {
    const target = e.sender;
    compareRun?.abort();
    const ctrl = new AbortController();
    compareRun = ctrl;
    const emit = (ev: any) => { if (!quitting && !target.isDestroyed()) target.send('compare:event', ev); };
    compare.compare(String(id), Array.isArray(models) ? models : [], String(prompt ?? ''), emit, ctrl.signal)
      .catch((err: any) => { emit({ type: 'error', id, index: -1, error: String(err?.message || err) }); emit({ type: 'end', id }); })
      .finally(() => { if (compareRun === ctrl) compareRun = null; });
    return true;
  });
  h('compare:cancel', () => { compareRun?.abort(); compareRun = null; });

  // Dictée vocale (whisper.cpp local)
  h('whisper:status', () => whisper.status());
  h('whisper:transcribe', (wav: Uint8Array) => whisper.transcribe(wav));
  h('whisper:open-folder', () => shell.openPath(whisper.modelsFolder()));

  // Tâches planifiées
  h('tasks:list', () => scheduler.listTasks());
  h('tasks:save', (t: any) => scheduler.saveTask(t ?? {}));
  h('tasks:delete', (id: string) => scheduler.deleteTask(String(id ?? '')));
  h('tasks:run', (id: string) => { void scheduler.runTask(String(id ?? '')); return true; });

  h('prompts:list', () => prompts.listPrompts());
  h('prompts:save', (p: any) => prompts.savePrompt(p ?? {}));
  h('prompts:delete', (id: string) => prompts.deletePrompt(String(id ?? '')));
  h('rtk:status', (force?: boolean) => rtk.status(!!force));
  h('rtk:gain', () => rtk.gain());

  // Recherche par le sens dans un projet
  h('index:status', (folder: string) => semantic.status(String(folder ?? '')));
  h('index:build', (folder: string) => { indexRun?.abort(); indexRun = new AbortController(); return semantic.indexFolder(String(folder ?? ''), indexRun.signal); });
  h('index:cancel', () => { indexRun?.abort(); indexRun = null; });

  // Journal
  h('journal:list', () => readJournal());
  h('journal:undo', (id: string) => undo(id));
  h('journal:undo-run', (runId: string) => undoRun(String(runId ?? '')));
  h('journal:open-folder', () => shell.openPath(path.join(app.getPath('userData'), 'logs')));

  // Système
  h('system:stats', () => sys.stats());

  // Fichiers
  h('fs:list', (p: string) => fsx.listDir(p));
  h('fs:read', (p: string) => fsx.readText(p, 300_000));
  h('fs:reveal', (p: string) => shell.showItemInFolder(p));
  h('dialog:folder', async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  h('dialog:attach', async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openFile', 'multiSelections'] });
    if (r.canceled) return [];
    return r.filePaths.map((p) => {
      // Captures d'écran : lues ensuite par un modèle de vision.
      if (/\.(png|jpe?g)$/i.test(p)) {
        const size = fs.statSync(p).size;
        if (size > MAX_IMAGE_BYTES) return { name: path.basename(p), path: p, text: '', error: `Image trop lourde (${Math.round(size / 1e6)} Mo, ${MAX_IMAGE_BYTES / 1e6} Mo au plus).` };
        return { name: path.basename(p), path: p, text: '', image: fs.readFileSync(p).toString('base64') };
      }
      const t = fsx.readText(p, 150_000, false);
      if (t.binary) return { name: path.basename(p), path: p, text: '', error: 'Fichier binaire : exportez le code décompilé depuis Ghidra (texte) ou utilisez le module Reverse Engineering.' };
      return { name: path.basename(p), path: p, text: t.text + (t.truncated ? '\n…[fichier tronqué]' : '') };
    });
  });
  h('dialog:save', async (defaultName: string, content: string) => {
    const r = await dialog.showSaveDialog(win!, { defaultPath: path.join(app.getPath('documents'), defaultName), filters: [{ name: 'Markdown', extensions: ['md'] }, { name: 'Texte', extensions: ['txt'] }] });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, content, 'utf8');
    return r.filePath;
  });

  // Reverse engineering
  h('re:analyze', (job) => { re.analyze(job, (e) => send('re:event', e)); return true; });
  h('re:cancel', (id: string) => re.cancel(id));

  // Ghidra (décompilation réelle via analyzeHeadless)
  h('ghidra:status', (force?: boolean) => ghidra.detect(!!force));
  h('ghidra:cached', (binary: string) => ghidra.cached(binary));
  h('ghidra:cancel', (id: string) => ghidra.cancel(id));
  h('ghidra:analyze', (opts: ghidra.AnalyzeOptions) => {
    ghidra.analyze(opts, (e) => send('ghidra:event', e))
      .catch((e: any) => send('ghidra:event', { type: 'error', jobId: opts.id, error: String(e?.message || e) }));
    return true;
  });
  h('dialog:binary', async () => {
    const r = await dialog.showOpenDialog(win!, {
      title: 'Choisir un binaire à analyser avec Ghidra',
      properties: ['openFile'],
      filters: process.platform === 'win32'
        ? [{ name: 'Exécutables et bibliothèques', extensions: ['exe', 'dll', 'sys', 'ocx', 'efi', 'bin', 'elf', 'so', 'o'] }, { name: 'Tous les fichiers', extensions: ['*'] }]
        : [{ name: 'Exécutables et bibliothèques', extensions: ['dylib', 'so', 'o', 'bin', 'elf', 'exe', 'dll', 'a'] }, { name: 'Tous les fichiers', extensions: ['*'] }],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const p = r.filePaths[0];
    const s = loadSettings();
    return { path: p, name: path.basename(p), size: fs.statSync(p).size, allowed: isInsideAllowed(p, s.allowedFolders), folder: path.dirname(p) };
  });

  // Installation / démarrage d'Ollama
  h('setup:status', () => setup.status());
  h('setup:install', () => setup.install((e) => send('setup:event', e)));
  h('setup:start', () => setup.start((e) => send('setup:event', e)));
  h('setup:download-page', () => setup.openDownloadPage());

  // Installation de Ghidra + JDK
  h('ghsetup:plan', () => ghSetup.plan());
  h('ghsetup:install', () => ghSetup.install((e) => send('ghsetup:event', e)));
  h('ghsetup:cancel', () => ghSetup.cancel());

  // Mises à jour : simple information + lien vers la Release
  h('update:check', () => update.check());
  h('update:open', (url: string) => update.open(url));

  // ---------- Connecteurs IA (local + API en ligne) ----------
  h('providers:templates', () => providers.TEMPLATES);
  h('providers:list', () => providers.list());
  h('providers:save', (p: any) => providers.save(p));
  h('providers:remove', (id: string) => providers.remove(id));
  h('providers:test', (id: string) => providers.test(id));
  h('providers:key-page', (url: string) => providers.openKeyPage(url));

  // ---------- Section Design ----------
  h('design:styles', () => design.STYLES);
  h('design:generate', async (req: any) => {
    designRun?.abort();
    designRun = new AbortController();
    try {
      return await design.generate(req, designRun.signal, {
        onToken: (t) => send('design:token', t),
        onThinking: (t) => send('design:thinking', t),
      });
    } finally {
      designRun = null;
    }
  });
  h('design:cancel', () => { designRun?.abort(); designRun = null; });
  h('design:save', async (defaultName: string, code: string) => {
    const ext = path.extname(defaultName).slice(1) || 'html';
    const r = await dialog.showSaveDialog(win!, {
      defaultPath: path.join(app.getPath('documents'), defaultName),
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    });
    if (r.canceled || !r.filePath) return null;
    return design.write(r.filePath, code);
  });
  // « Ouvrir en grand » : une vraie fenêtre à la largeur d'un écran, sans JavaScript ni accès
  // à l'application. Le code a déjà été nettoyé de tout ce qui appelle le réseau.
  h('design:open', async (html: string, width: number) => {
    const w = Math.max(360, Math.min(Math.round(width) || 1280, 2200));
    if (previewWin && !previewWin.isDestroyed()) previewWin.destroy();
    previewWin = new BrowserWindow({
      width: w,
      height: Math.max(480, Math.round(w * 0.72)),
      title: 'Aperçu — Kron',
      backgroundColor: '#ffffff',
      autoHideMenuBar: true,
      webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, javascript: false },
    });
    previewWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    previewWin.webContents.on('will-navigate', (e) => e.preventDefault());
    previewWin.on('closed', () => { previewWin = null; });
    await previewWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    return true;
  });
  h('design:png', async (svg: string, width: number) => {
    const png = await svgToPng(svg, width);
    const r = await dialog.showSaveDialog(win!, {
      defaultPath: path.join(app.getPath('documents'), 'design.png'),
      filters: [{ name: 'PNG', extensions: ['png'] }],
    });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, png);
    return r.filePath;
  });

  h('app:info', () => setup.appInfo());
}

const lock = app.requestSingleInstanceLock();
if (!lock) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => {
    registerIpc();
    housekeeping();
    mcp.setMcpChangeListener(() => send('mcp:changed', mcp.statuses()));
    semantic.setProgressListener((e) => send('index:event', e));
    quick.register(loadSettings().quickShortcut);
    createWindow();
    scheduler.start(execTask, () => send('tasks:changed', null));
    mcp.startAll();
    setup.watchSignin();
    // Détection de Ghidra en arrière-plan : décide si ses outils sont proposés à l'IA.
    ghidra.detect().then((g) => { if (g.found) send('mcp:changed', null); }).catch(() => {});
  });
  app.on('activate', () => { if (!win) createWindow(); });
  app.on('window-all-closed', () => app.quit());
  // Arrêt propre des serveurs MCP avant de quitter.
  let cleaned = false;
  app.on('before-quit', (e) => {
    quitting = true;
    if (cleaned) return;
    e.preventDefault();
    cleaned = true;
    const done = () => app.quit();
    Promise.race([mcp.stopAll(), new Promise((r) => setTimeout(r, 3000))]).finally(done);
  });
}
