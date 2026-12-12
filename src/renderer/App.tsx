import React, { Suspense, lazy, createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Icon, type IconName } from './components/Icon';
import { kron, modelLabel, modelRole } from './api';
import { isChatModel } from './modelPick';
import { applyTheme, loadTheme, type Theme } from './theme';
import type { ConversationHit, ConversationSummary, McpServerStatus, ModelRole, OllamaModel, OllamaStatus, Settings } from '../shared/types';
import { cleanError } from './errors';

const SEARCH_DEBOUNCE_MS = 200;
import { ConfirmHost } from './components/ConfirmHost';
import { OllamaSetup } from './components/OllamaSetup';
import { UpdateBanner } from './components/UpdateBanner';
import { ChatPage, savedMode } from './pages/ChatPage';

// Pages secondaires chargées à la demande : démarrage plus rapide.
const ModelsPage = lazy(() => import('./pages/ModelsPage').then((m) => ({ default: m.ModelsPage })));
const DesignPage = lazy(() => import('./pages/DesignPage').then((m) => ({ default: m.DesignPage })));
const ReversePage = lazy(() => import('./pages/ReversePage').then((m) => ({ default: m.ReversePage })));
const ExplorerPage = lazy(() => import('./pages/ExplorerPage').then((m) => ({ default: m.ExplorerPage })));
const McpPage = lazy(() => import('./pages/McpPage').then((m) => ({ default: m.McpPage })));
const PerformancePage = lazy(() => import('./pages/PerformancePage').then((m) => ({ default: m.PerformancePage })));
const ProvidersPage = lazy(() => import('./pages/ProvidersPage').then((m) => ({ default: m.ProvidersPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));

export type Section = 'chat' | 'models' | 'code' | 'design' | 'reverse' | 'explorer' | 'mcp' | 'perf' | 'providers' | 'settings';

interface Store {
  settings: Settings | null;
  saveSettings: (p: Partial<Settings>) => Promise<void>;
  models: OllamaModel[];
  refreshModels: () => Promise<void>;
  ollama: OllamaStatus;
  mcp: McpServerStatus[];
  model: string;
  setModel: (m: string) => void;
  warm: 'idle' | 'loading' | 'ready';
  conversations: ConversationSummary[];
  refreshConversations: () => Promise<void>;
  go: (s: Section, opts?: { conversationId?: string | null; attach?: { name: string; path: string; text: string } }) => void;
  toast: (msg: string, err?: boolean) => void;
}

const Ctx = createContext<Store>(null as any);
export const useStore = () => useContext(Ctx);

const NAV: { id: Section; label: string; ico: string }[] = [
  { id: 'chat', label: 'Chat', ico: 'chat' },
  { id: 'code', label: 'Code', ico: 'code' },
  { id: 'design', label: 'Design', ico: 'pen' },
  { id: 'reverse', label: 'Reverse Engineering', ico: 'search' },
  { id: 'explorer', label: 'Fichiers', ico: 'folder' },
  { id: 'mcp', label: 'Outils MCP', ico: 'plug' },
  { id: 'perf', label: 'Performances système', ico: 'chart' },
  { id: 'providers', label: 'Connecteurs IA', ico: 'link' },
  { id: 'models', label: 'Modèles', ico: 'cpu' },
  { id: 'settings', label: 'Paramètres', ico: 'sliders' },
];

export function App() {
  const [section, setSection] = useState<Section>('chat');
  const [reverseOpened, setReverseOpened] = useState(false);
  useEffect(() => { if (section === 'reverse') setReverseOpened(true); }, [section]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [models, setModels] = useState<OllamaModel[]>([]);
  const [ollama, setOllama] = useState<OllamaStatus>({ connected: false });
  const [mcp, setMcp] = useState<McpServerStatus[]>([]);
  const [model, setModelState] = useState('');
  const [warm, setWarm] = useState<'idle' | 'loading' | 'ready'>('idle');
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [activeConv, setActiveConv] = useState<Record<string, string | null>>({ chat: null, code: null });
  const [navKey, setNavKey] = useState<Record<string, number>>({ chat: 0, code: 0 }); // remonte la page de chat uniquement lors d'une navigation explicite
  const [pendingAttach, setPendingAttach] = useState<any>(null);
  const [toastMsg, setToastMsg] = useState<{ msg: string; err?: boolean } | null>(null);

  const toastTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const toast = useCallback((msg: string, err?: boolean) => {
    setToastMsg({ msg, err });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastMsg(null), 4500);
  }, []);

  const refreshModels = useCallback(async () => {
    const st = await kron.ollama.status();
    setOllama(st);
    if (!st.connected) { setModels([]); return; }
    try { setModels(await kron.ollama.models()); } catch (e: any) { toast(e.message, true); }
  }, [toast]);

  const refreshConversations = useCallback(async () => setConversations(await kron.conv.list()), []);

  useEffect(() => {
    kron.settings.get().then((s: Settings) => { setSettings(s); setModelState(s.defaultModel); });
    refreshModels();
    refreshConversations();
    kron.mcp.status().then(setMcp);
    const off = kron.mcp.onChanged((s) => { if (s) setMcp(s); else kron.mcp.status().then(setMcp); });
    // « Ouvrir dans Kron » depuis la question rapide.
    const offNav = kron.nav.onConversation((id: string) => { refreshConversations(); if (id) go('chat', { conversationId: id }); });
    // Une tâche planifiée vient d'écrire une conversation.
    const offTasks = kron.tasks.onChanged(() => refreshConversations());
    const t = setInterval(async () => {
      const st = await kron.ollama.status();
      setOllama((prev) => {
        if (prev.connected !== st.connected) refreshModels();
        return JSON.stringify(prev) === JSON.stringify(st) ? prev : st;
      });
    }, 5000);
    return () => { off(); offNav(); offTasks(); clearInterval(t); };
  }, []);

  // Ne jamais supposer qu'un modèle est installé : si le modèle choisi n'existe pas, on prend le premier disponible.
  useEffect(() => {
    const chat = models.filter(isChatModel);
    if (chat.length && !chat.some((m) => m.name === model)) setModelState(chat[0].name);
  }, [models]);

  // Préchargement du modèle sélectionné : la première question n'attend plus le chargement (~5 Go).
  useEffect(() => {
    if (!ollama.connected || !models.some((m) => m.name === model)) return;
    let cancelled = false;
    setWarm(models.find((m) => m.name === model)?.loaded ? 'ready' : 'loading');
    const t = setTimeout(async () => {
      await kron.ollama.warmup(model);
      if (cancelled) return;
      setWarm('ready');
      refreshModels();
    }, 400);
    return () => { cancelled = true; clearTimeout(t); };
  }, [model, ollama.connected, models.length]);

  const saveSettings = useCallback(async (p: Partial<Settings>) => {
    const s = await kron.settings.save(p);
    setSettings(s);
  }, []);

  const modelRef = React.useRef('');
  modelRef.current = model;
  const setModel = useCallback((m: string) => {
    if (!m || m === modelRef.current) return;
    setModelState(m);
    saveSettings({ defaultModel: m });
  }, [saveSettings]);

  const go: Store['go'] = (s, opts) => {
    if (opts && 'conversationId' in opts) { setActiveConv((a) => ({ ...a, [s]: opts.conversationId ?? null })); setNavKey((k) => ({ ...k, [s]: (k[s] || 0) + 1 })); }
    if (opts?.attach) setPendingAttach(opts.attach);
    setSection(s);
  };

  const store: Store = { settings, saveSettings, models, refreshModels, ollama, mcp, model, setModel, warm, conversations, refreshConversations, go, toast };
  const dc = mcp.find((m) => m.id === 'desktop-commander');
  const historyMode = section === 'code' ? 'code' : 'chat';
  const inMode = (c: ConversationSummary) => (historyMode === 'code' ? c.mode === 'code' : c.mode !== 'code' && c.mode !== 'reverse');
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<ConversationHit[] | null>(null);
  useEffect(() => {
    if (query.trim().length < 2) { setHits(null); return; }
    let stale = false;
    const t = setTimeout(async () => { const r = await kron.conv.search(query); if (!stale) setHits(r); }, SEARCH_DEBOUNCE_MS);
    return () => { stale = true; clearTimeout(t); };
  }, [query, conversations]);
  const history: (ConversationSummary & { snippet?: string })[] = (hits ?? conversations).filter(inMode);

  async function exportConv(id: string) {
    try {
      const p = await kron.conv.export(id);
      if (p) toast(`Conversation exportée : ${p}`);
    } catch (e: any) { toast(cleanError(e), true); }
  }

  return (
    <Ctx.Provider value={store}>
      <div className="app">
        <aside className="sidebar">
          <div className="brand">
            <div className="brand-mark">K</div>
            <div>
              <div className="brand-name">Kron</div>
              <div className="brand-sub">Interface locale · Ollama + MCP</div>
            </div>
          </div>
          <nav className="nav">
            {NAV.map((n) => (
              <button key={n.id} className={section === n.id ? 'active' : ''} onClick={() => setSection(n.id)}>
                <span className="ico"><Icon name={n.ico as IconName} size={18} /></span>{n.label}
              </button>
            ))}
          </nav>
          {(section === 'chat' || section === 'code') && (
            <>
              <div className="side-section">
                <span>{section === 'code' ? 'Projets récents' : 'Historique'}</span>
                <button className="btn ghost sm" title="Nouvelle conversation" onClick={() => go(section, { conversationId: null })} aria-label="Nouvelle conversation"><Icon name="plus" size={16} /></button>
              </div>
              <div className="history-search">
                <Icon name="search" size={14} />
                <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Rechercher dans l’historique" aria-label="Rechercher dans l’historique"
                  onKeyDown={(e) => { if (e.key === 'Escape') setQuery(''); }} />
                {query && <button className="x" title="Effacer" onClick={() => setQuery('')}>✕</button>}
              </div>
              <div className="history">
                {history.length === 0 && <div className="muted small" style={{ padding: '4px 10px' }}>{hits ? 'Aucun résultat' : 'Aucune conversation'}</div>}
                {history.map((c) => (
                  <div key={c.id} className={`history-item ${activeConv[section] === c.id ? 'active' : ''}`} onClick={() => go(section, { conversationId: c.id })} title={c.title}>
                    <span className="t">{c.title}{c.snippet && <span className="snip">{c.snippet}</span>}</span>
                    <button className="x" title="Exporter en Markdown" aria-label="Exporter en Markdown" onClick={(e) => { e.stopPropagation(); exportConv(c.id); }}><Icon name="file" size={13} /></button>
                    <button className="x" title="Supprimer" onClick={async (e) => {
                      e.stopPropagation();
                      if (!confirm(`Supprimer la conversation « ${c.title} » ?`)) return;
                      await kron.conv.delete(c.id);
                      if (activeConv[section] === c.id) go(section, { conversationId: null });
                      refreshConversations();
                    }}>✕</button>
                  </div>
                ))}
              </div>
            </>
          )}
          {!(section === 'chat' || section === 'code') && <div style={{ flex: 1 }} />}
          <div className="side-foot">
            <div className="row" title={ollama.error || ''}><span className={`dot ${ollama.connected ? 'ok' : 'err'}`} /> Ollama {ollama.connected ? <span className="muted">v{ollama.version}</span> : <span className="muted">hors ligne</span>}</div>
            <div className="row" title={dc?.error || ''}><span className={`dot ${dc?.state === 'connected' ? 'ok' : dc?.state === 'connecting' ? 'warn' : 'err'}`} /> MCP <span className="muted">{dc?.state === 'connected' ? `${dc.toolCount} outils` : dc?.state === 'connecting' ? 'connexion…' : dc?.state === 'disabled' ? 'désactivé' : 'erreur'}</span></div>
          </div>
        </aside>
        <main className="main">
          <TopBar section={section} />
          <div style={{ flexShrink: 0, maxHeight: '60vh', overflow: 'auto' }}><UpdateBanner /><OllamaSetup /></div>
          <div className="content">
            <div style={{ display: section === 'chat' ? 'contents' : 'none' }}><ChatPage key={'chat:' + navKey.chat} active={section === 'chat'} mode="chat" conversationId={activeConv.chat} onConversation={(id) => setActiveConv((a) => ({ ...a, chat: id }))} pendingAttach={pendingAttach} clearAttach={() => setPendingAttach(null)} /></div>
            <div style={{ display: section === 'code' ? 'contents' : 'none' }}><ChatPage key={'code:' + navKey.code} active={section === 'code'} mode="code" conversationId={activeConv.code} onConversation={(id) => setActiveConv((a) => ({ ...a, code: id }))} pendingAttach={null} clearAttach={() => {}} /></div>
            <Suspense fallback={null}>
            {section === 'models' && <ModelsPage />}
            {section === 'design' && <DesignPage />}
            {/* Gardée montée une fois ouverte : la décompilation Ghidra survit aux changements de section */}
            {reverseOpened && <div style={{ display: section === 'reverse' ? 'contents' : 'none' }}><ReversePage active={section === 'reverse'} /></div>}
            {section === 'explorer' && <ExplorerPage />}
            {section === 'mcp' && <McpPage />}
            {section === 'perf' && <PerformancePage />}
            {section === 'providers' && <ProvidersPage />}
            {section === 'settings' && <SettingsPage />}
            </Suspense>
          </div>
        </main>
      </div>
      <ConfirmHost />
      {toastMsg && <div className={`toast ${toastMsg.err ? 'err' : ''}`}>{toastMsg.msg}</div>}
    </Ctx.Provider>
  );
}

function TopBar({ section }: { section: Section }) {
  const { models, model, setModel, ollama, settings, saveSettings, refreshModels, warm } = useStore();
  const title = NAV.find((n) => n.id === section)?.label;
  const [theme, setTheme] = useState<Theme>(loadTheme);
  useEffect(() => { applyTheme(theme); }, [theme]);
  const [refreshed, setRefreshed] = useState(false);
  const installed = ollama.connected && models.some((m) => m.name === model);
  const ready = installed && warm === 'ready';
  // Le modèle choisi ici devient celui du mode en cours (Paramètres → Modèle par mode), pour qu'une nouvelle conversation le garde.
  function chooseModel(name: string) {
    // Lu au moment du choix : le mode du chat est gardé par la page Chat (localStorage), pas dans l'état de la barre.
    const role: ModelRole | null = section === 'chat' ? (savedMode() as ModelRole) : section === 'code' ? 'code' : section === 'reverse' ? 'reverse' : null;
    setModel(name);
    if (role && settings?.autoModel) saveSettings({ modeModels: { ...settings.modeModels, [role]: name } });
  }
  return (
    <header className="topbar">
      <h1>{title}</h1>
      <div className="seg theme-seg" role="group" aria-label="Thème de l’interface">
        <button type="button" className={theme === 'light' ? 'on' : ''} aria-pressed={theme === 'light'} title="Thème clair" aria-label="Thème clair" onClick={() => setTheme('light')}>
          <Icon name="sun" size={16} />
        </button>
        <button type="button" className={theme === 'dark' ? 'on' : ''} aria-pressed={theme === 'dark'} title="Thème sombre" aria-label="Thème sombre" onClick={() => setTheme('dark')}>
          <Icon name="moon" size={16} />
        </button>
      </div>
      <div className="row" style={{ minWidth: 0, flexShrink: 1 }}>
        <span className={`dot ${ollama.connected ? 'ok' : 'err'}`} title={ollama.connected ? 'Ollama connecté' : ollama.error} />
        {settings?.autoModel && <span className="tag info" title="Kron choisit le modèle selon le mode (Paramètres → Modèle par mode). Vous pouvez quand même en choisir un autre ici.">auto</span>}
        <select className="select" value={model} onChange={(e) => chooseModel(e.target.value)} disabled={!models.length}>
          {!models.length && <option>{ollama.connected ? 'Aucun modèle installé' : 'Ollama hors ligne'}</option>}
          {models.filter(isChatModel).map((m) => (
            <option key={m.name} value={m.name}>
              {m.loaded ? '● ' : '○ '}{modelLabel(m.name)}{modelRole(m.name) ? ` — ${modelRole(m.name)}` : ''}{m.capabilities?.includes('tools') ? '' : ' (outils : mode texte)'}
            </option>
          ))}
        </select>
        {installed && <span className={`tag ${ready ? 'ok' : 'warn'}`} title="Le modèle est préchargé en mémoire pour répondre plus vite">{ready ? 'prêt' : 'chargement…'}</span>}
        {/* Une fois actualisé et le modèle prêt, le bouton n'a plus d'utilité : il réapparaît si le modèle n'est plus prêt. */}
        {!(refreshed && ready) && <button className="btn ghost sm" title="Actualiser la liste des modèles" onClick={() => { setRefreshed(true); refreshModels(); }} aria-label="Actualiser la liste des modèles"><Icon name="refresh" size={15} /></button>}
</div>
    </header>
  );
}
