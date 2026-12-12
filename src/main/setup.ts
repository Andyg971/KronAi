// Premier démarrage : détecter Ollama, proposer son installation, le démarrer.
// Aucune installation n'est lancée sans un clic de l'utilisateur ET une confirmation native.
import { app, dialog, shell } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import * as ollama from './ollama';
import { loadSettings } from './store';
import type { OllamaSetup, SetupEvent } from '../shared/types';

export const OLLAMA_DOWNLOAD_URL = 'https://ollama.com/download';

/** Commande d'installation officielle, par plateforme. Constante : jamais fournie par un modèle. */
function installerFor(platform: string): { kind: OllamaSetup['installer']['kind']; command: string; label: string } {
  if (platform === 'win32') return { kind: 'winget', command: 'winget install --id Ollama.Ollama --accept-package-agreements --accept-source-agreements', label: 'winget (gestionnaire de paquets Windows)' };
  if (platform === 'darwin') return { kind: 'brew', command: 'brew install --cask ollama', label: 'Homebrew' };
  return { kind: 'script', command: 'curl -fsSL https://ollama.com/install.sh | sh', label: 'script officiel Ollama' };
}

function candidateBinaries(): string[] {
  const home = os.homedir();
  if (process.platform === 'win32') {
    return [
      path.join(process.env['LOCALAPPDATA'] || path.join(home, 'AppData', 'Local'), 'Programs', 'Ollama', 'ollama.exe'),
      path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Ollama', 'ollama.exe'),
    ];
  }
  if (process.platform === 'darwin') {
    return ['/usr/local/bin/ollama', '/opt/homebrew/bin/ollama', '/Applications/Ollama.app/Contents/Resources/ollama', path.join(home, '.local', 'bin', 'ollama')];
  }
  return ['/usr/local/bin/ollama', '/usr/bin/ollama', path.join(home, '.local', 'bin', 'ollama')];
}

function run(cmd: string, args: string[], timeout = 8000): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || '') + String(stderr || '') });
    });
  });
}

/** Trouve le binaire ollama : d'abord dans le PATH, puis aux emplacements d'installation habituels. */
async function findBinary(): Promise<{ binary?: string; version?: string }> {
  const onPath = await run('ollama', ['--version']);
  if (onPath.ok) return { binary: 'ollama', version: /([0-9]+\.[0-9]+\.[0-9]+)/.exec(onPath.out)?.[1] };
  for (const b of candidateBinaries()) {
    if (!fs.existsSync(b)) continue;
    const r = await run(b, ['--version']);
    return { binary: b, version: r.ok ? /([0-9]+\.[0-9]+\.[0-9]+)/.exec(r.out)?.[1] : undefined };
  }
  return {};
}

export async function status(): Promise<OllamaSetup> {
  const inst = installerFor(process.platform);
  const [{ binary, version }, api] = await Promise.all([findBinary(), ollama.status()]);
  let available = false;
  if (inst.kind === 'winget') available = (await run('winget', ['--version'], 6000)).ok;
  else if (inst.kind === 'brew') available = (await run('brew', ['--version'], 6000)).ok;
  return {
    installed: !!binary,
    binary,
    version: api.version || version,
    running: api.connected,
    error: api.error,
    installer: { ...inst, available },
    downloadUrl: OLLAMA_DOWNLOAD_URL,
    platform: process.platform,
  };
}

export function openDownloadPage() {
  return shell.openExternal(OLLAMA_DOWNLOAD_URL);
}

/** Démarre Ollama (application de la barre des tâches si présente, sinon « ollama serve »). */
export async function start(emit: (e: SetupEvent) => void = () => {}): Promise<{ ok: boolean; detail: string }> {
  const { binary } = await findBinary();
  if (!binary) return { ok: false, detail: 'Ollama n’est pas installé sur cet ordinateur.' };
  emit({ type: 'log', text: 'Démarrage d’Ollama…' });
  try {
    if (process.platform === 'win32') {
      const tray = path.join(path.dirname(binary === 'ollama' ? path.join(process.env['LOCALAPPDATA'] || os.homedir(), 'Programs', 'Ollama', 'x') : binary), 'ollama app.exe');
      if (fs.existsSync(tray)) spawn(tray, [], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      else spawn(binary, ['serve'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      if (fs.existsSync('/Applications/Ollama.app')) spawn('open', ['-a', 'Ollama'], { detached: true, stdio: 'ignore' }).unref();
      else spawn(binary, ['serve'], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn(binary, ['serve'], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (e: any) {
    return { ok: false, detail: `Lancement impossible : ${e.message}` };
  }
  // Attendre que l'API réponde (le chargement du service prend quelques secondes).
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const st = await ollama.status();
    if (st.connected) { emit({ type: 'log', text: `Ollama v${st.version} est en ligne.` }); return { ok: true, detail: `Ollama v${st.version} démarré.` }; }
    emit({ type: 'log', text: `Attente de la réponse d’Ollama… (${i + 1}/20)` });
  }
  return { ok: false, detail: 'Ollama a été lancé mais ne répond pas encore. Vérifiez l’icône Ollama près de l’horloge, puis réessayez.' };
}

const SIGNIN_POLL_MS = 3000;

/** true : compte Ollama connecté ; false : pas connecté ; null : Ollama injoignable. */
async function signedIn(): Promise<boolean | null> {
  try {
    const r = await fetch(loadSettings().ollamaUrl + '/api/me', { method: 'POST', signal: AbortSignal.timeout(3000) });
    if (r.ok) return !!(await r.json().catch(() => null))?.email;
    // 404 : version d'Ollama sans comptes, on arrête de surveiller (sans fermer de fenêtre).
    if (r.status === 404) return true;
    return r.status === 401 || r.status === 403 ? false : null;
  } catch {
    return null;
  }
}

/** Ferme la fenêtre de l'application Ollama (WM_CLOSE) : elle se range dans la barre des tâches, le serveur continue. */
function closeOllamaWindow() {
  const ps = `Add-Type -Namespace K -Name W -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);';
Get-Process -Name 'ollama app' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [void][K.W]::PostMessage($_.MainWindowHandle, 0x10, 0, 0) }`;
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true }, () => {});
}

/**
 * Première connexion au compte Ollama : dès que le compte passe de « non connecté » à « connecté »,
 * ferme la fenêtre d'Ollama qui présente ses services. Rien à faire si le compte est déjà connecté.
 */
export function watchSignin() {
  if (process.platform !== 'win32') return;
  let wasSignedOut = false;
  const tick = async () => {
    const s = await signedIn();
    if (s === true) {
      if (wasSignedOut) closeOllamaWindow();
      return;
    }
    if (s === false) wasSignedOut = true;
    setTimeout(tick, SIGNIN_POLL_MS);
  };
  tick();
}

/**
 * Installe Ollama avec le gestionnaire de paquets du système.
 * Deux garde-fous : la commande est une constante de Kron, et une boîte de dialogue native doit être validée.
 */
export async function install(emit: (e: SetupEvent) => void): Promise<{ ok: boolean; detail: string }> {
  const inst = installerFor(process.platform);
  if (inst.kind === 'script') {
    await openDownloadPage();
    return { ok: false, detail: 'Sur Linux, installez Ollama avec le script officiel, puis revenez ici.' };
  }
  const r = await dialog.showMessageBox({
    type: 'warning',
    buttons: ['Installer Ollama', 'Annuler'],
    defaultId: 0,
    cancelId: 1,
    title: 'Installer Ollama',
    message: `Kron va installer Ollama avec ${inst.label}.`,
    detail: `Commande exécutée :\n\n${inst.command}\n\nCela télécharge et installe un logiciel depuis la source officielle du gestionnaire de paquets. Rien d’autre ne sera modifié.`,
  });
  if (r.response !== 0) return { ok: false, detail: 'Installation annulée.' };

  emit({ type: 'log', text: `$ ${inst.command}` });
  const [cmd, ...args] = inst.kind === 'winget'
    ? ['winget', 'install', '--id', 'Ollama.Ollama', '--accept-package-agreements', '--accept-source-agreements']
    : ['brew', 'install', '--cask', 'ollama'];

  const code = await new Promise<number>((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true });
    const feed = (d: Buffer) => d.toString().split(/\r?\n/).forEach((l) => { if (l.trim()) emit({ type: 'log', text: l.trim() }); });
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    child.on('error', (e) => { emit({ type: 'log', text: `Échec : ${e.message}` }); resolve(-1); });
    child.on('close', (c) => resolve(c ?? -1));
    setTimeout(() => { try { child.kill(); } catch { /* terminé */ } }, 15 * 60_000);
  });

  if (code !== 0) {
    return { ok: false, detail: `L’installation a échoué (code ${code}). Installez Ollama depuis ${OLLAMA_DOWNLOAD_URL}.` };
  }
  emit({ type: 'log', text: 'Installation terminée, démarrage d’Ollama…' });
  const started = await start(emit);
  return started.ok ? { ok: true, detail: 'Ollama est installé et en ligne.' } : { ok: true, detail: `Ollama est installé. ${started.detail}` };
}

export function appInfo() {
  return { version: app.getVersion(), userData: app.getPath('userData'), platform: process.platform, arch: process.arch };
}
