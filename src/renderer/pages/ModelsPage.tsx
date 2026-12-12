import React, { useEffect, useState } from 'react';
import { kron, fmtBytes, fmtDate, modelRole } from '../api';
import { useStore } from '../App';
import type { PullProgress, SystemStats } from '../../shared/types';
import { advise, type Verdict } from '../../shared/advisor';
import { ModelCompare } from '../components/ModelCompare';

const VERDICT: Record<Verdict, { label: string; cls: string; title: string }> = {
  ok: { label: 'fluide', cls: 'ok', title: 'Tient à l’aise dans la mémoire avec le contexte actuel' },
  tight: { label: 'limite', cls: 'warn', title: 'Tient tout juste : l’ordinateur risque de ralentir. Fermez d’autres applications ou réduisez le contexte.' },
  'too-big': { label: 'trop gros', cls: 'err', title: 'Demande plus de mémoire que disponible : très lent, voire impossible à charger' },
};

// « needGo » : mémoire à prévoir pour faire tourner le modèle confortablement.
const RECOMMENDED = [
  { name: 'qwen2.5:3b', role: 'Mode Rapide', size: '≈ 1,9 Go', needGo: 6 },
  { name: 'qwen2.5-coder:7b', role: 'Programmation', size: '≈ 4,7 Go', needGo: 10 },
  { name: 'qwen3:8b', role: 'Raisonnement et calcul', size: '≈ 5,2 Go', needGo: 10 },
  { name: 'deepseek-coder:6.7b', role: 'Reverse engineering', size: '≈ 3,8 Go', needGo: 8 },
  { name: 'ministral-3:3b', role: 'Rapide et léger (Mistral), lit les images', size: '≈ 3,0 Go', needGo: 6 },
  { name: 'gemma4:e2b-it-qat', role: 'Léger (Google), lit les images', size: '≈ 4,3 Go', needGo: 8 },
  { name: 'qwen2.5vl:3b', role: 'Lecture des captures d’écran', size: '≈ 3,2 Go', needGo: 8 },
  { name: 'hf.co/prism-ml/Bonsai-27B-gguf:Q1_0', role: 'Raisonnement : un 27B compressé en 1 bit', size: '≈ 3,8 Go', needGo: 8 },
  { name: 'devstral:24b', role: 'Design et code, le plus capable en local', size: '≈ 14 Go', needGo: 24 },
  { name: 'hf.co/bartowski/Qwen4-35B-A3B-GGUF:IQ3_XXS', role: 'Qwen4 polyvalent (MoE, 3B actifs) : la mémoire vidéo compte', size: '≈ 28,8 Go', needGo: 32 },
];

export function ModelsPage() {
  const { models, refreshModels, ollama, model, setModel, toast, settings, saveSettings } = useStore();
  const [sys, setSys] = useState<SystemStats | null>(null);
  useEffect(() => { kron.system.stats().then(setSys).catch(() => {}); }, []);
  const ramGo = sys ? Math.round(sys.mem.total / 1e9) : 0;
  const [pulls, setPulls] = useState<Record<string, PullProgress>>({});
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    refreshModels();
    return kron.ollama.onPullProgress((p: PullProgress) => {
      setPulls((x) => ({ ...x, [p.model]: p }));
      if (p.done) {
        if (p.error) toast(`${p.model} : ${p.error}`, true); else toast(`${p.model} téléchargé ✔`);
        refreshModels();
        setTimeout(() => setPulls((x) => { const y = { ...x }; delete y[p.model]; return y; }), 1500);
      }
    });
  }, []);

  async function pull(m: string) {
    const n = m.trim();
    if (!n) return;
    if (!/^[\w.\-/:]+$/.test(n)) return toast('Nom de modèle invalide (ex. llama3.2:3b)', true);
    setPulls((x) => ({ ...x, [n]: { model: n, status: 'démarrage…' } }));
    await kron.ollama.pull(n);
    setName('');
  }

  async function del(m: string) {
    if (!confirm(`Supprimer définitivement le modèle « ${m} » d’Ollama ?\nIl faudra le retélécharger pour l’utiliser à nouveau.`)) return;
    setBusy(true);
    try { await kron.ollama.delete(m); toast(`${m} supprimé`); await refreshModels(); } catch (e: any) { toast(e.message, true); }
    setBusy(false);
  }

  // un modèle créé à partir d'un autre (ollama create) compte comme son modèle d'origine
  const installed = new Set(models.flatMap((m) => (m.parentModel ? [m.name, m.parentModel] : [m.name])));
  const [platform, setPlatform] = useState('');
  useEffect(() => { kron.app.info().then((i: any) => setPlatform(i.platform)).catch(() => {}); }, []);
  const vram = sys ? sys.gpu.reduce((t, g) => t + (g.vramTotal || 0), 0) : 0;
  const advice = sys && settings ? advise(sys.mem.total, models, model, sys.gpu.map((g) => g.name), platform, settings.numCtx, vram) : null;
  const verdictOf = (name: string) => advice?.installed.find((x) => x.name === name)?.verdict;

  return (
    <div className="page">
      <div className="row" style={{ marginBottom: 18 }}>
        <div>
          <h2>Gestion des modèles</h2>
          <p className="lead" style={{ margin: 0 }}>Modèles réellement installés dans Ollama, détectés via l’API locale.</p>
        </div>
        <div className="spacer" />
        <span className="pill"><span className={`dot ${ollama.connected ? 'ok' : 'err'}`} />{ollama.connected ? `Ollama v${ollama.version} connecté` : 'Ollama hors ligne'}</span>
        <button className="btn" onClick={refreshModels}>⟳ Actualiser</button>
      </div>

      {!ollama.connected && (
        <div className="notice err" style={{ marginBottom: 16 }}>
          <strong>Ollama est injoignable sur localhost:11434.</strong> {ollama.error} Lancez l’application Ollama ou exécutez <code>ollama serve</code> dans un terminal.
        </div>
      )}

      <div className="card" style={{ marginBottom: 16 }}>
        <h3>Modèles installés <span className="tag">{models.length}</span></h3>
        {models.length === 0 ? <div className="empty">Aucun modèle détecté.</div> : (
          <table className="table">
            <thead><tr><th>Modèle</th><th>Usage</th><th>Taille</th><th>Détails</th><th>État</th><th>Outils</th><th /></tr></thead>
            <tbody>
              {models.map((m) => (
                <tr key={m.name}>
                  <td className="mono">{m.name} {m.name === model && <span className="tag info">actif</span>}</td>
                  <td>{modelRole(m.name) || <span className="muted">—</span>}</td>
                  <td>{fmtBytes(m.size)}</td>
                  <td className="small muted">{[m.parameterSize, m.quantization, m.family].filter(Boolean).join(' · ')}<br />modifié {fmtDate(m.modifiedAt)}</td>
                  <td>{m.loaded ? <span className="tag ok">chargé</span> : <span className="tag">installé · non chargé</span>}
                    {verdictOf(m.name) && <span className={`tag ${VERDICT[verdictOf(m.name)!].cls}`} style={{ marginLeft: 4 }} title={VERDICT[verdictOf(m.name)!].title}>{VERDICT[verdictOf(m.name)!].label}</span>}</td>
                  <td>{m.capabilities?.includes('tools') ? <span className="tag ok" title="Tool calling natif d’Ollama">natif</span> : <span className="tag warn" title="Kron utilise un protocole texte de secours">texte</span>}{m.capabilities?.includes('thinking') && <span className="tag info" style={{ marginLeft: 4 }}>réflexion</span>}</td>
                  <td>
                    <div className="row" style={{ justifyContent: 'flex-end' }}>
                      {m.name !== model && <button className="btn sm" onClick={() => setModel(m.name)}>Utiliser</button>}
                      {m.loaded && <button className="btn sm ghost" onClick={async () => { await kron.ollama.unload(m.name); refreshModels(); }} title="Libérer la mémoire">Décharger</button>}
                      <button className="btn sm danger" disabled={busy} onClick={() => del(m.name)}>Supprimer</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {advice && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h3>Conseiller</h3>
          <p className="small muted" style={{ marginTop: 0 }}>
            {ramGo} Go de mémoire{vram ? ` + ${Math.round(vram / 1e9)} Go de mémoire vidéo` : ''}, dont environ {fmtBytes(advice.usable)} utilisables par un modèle (le reste est laissé au système). {advice.gpuNote}
          </p>
          <div className="row wrap" style={{ marginBottom: 10 }}>
            <span>Contexte conseillé{model ? <> pour <span className="mono">{model}</span></> : ''} : <b>{advice.numCtx.toLocaleString('fr-FR')} tokens</b></span>
            {settings && settings.numCtx !== advice.numCtx
              ? <button className="btn sm" onClick={async () => { await saveSettings({ numCtx: advice.numCtx }); toast(`Contexte réglé sur ${advice.numCtx} tokens.`); }} title={`Actuellement ${settings.numCtx}. Un contexte plus grand permet des conversations et fichiers plus longs, mais prend plus de mémoire.`}>Appliquer (actuellement {settings.numCtx})</button>
              : <span className="tag ok">déjà appliqué</span>}
          </div>
          {advice.suggested.length > 0 ? (
            <table className="table">
              <thead><tr><th>Usage</th><th>Modèle le plus capable qui tient</th><th>Mémoire estimée</th><th /></tr></thead>
              <tbody>
                {advice.suggested.map((c) => (
                  <tr key={c.name}>
                    <td>{c.role}</td>
                    <td className="mono">{c.name}</td>
                    <td>{fmtBytes(c.need)}{c.verdict !== 'ok' && <span className={`tag ${VERDICT[c.verdict].cls}`} style={{ marginLeft: 4 }} title={VERDICT[c.verdict].title}>{VERDICT[c.verdict].label}</span>}</td>
                    <td style={{ textAlign: 'right' }}>{installed.has(c.name) ? <span className="tag ok">installé</span> : pulls[c.name] ? null : <button className="btn sm" disabled={!ollama.connected} onClick={() => pull(c.name)}>Télécharger</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <div className="small muted">Mémoire trop juste pour les modèles proposés : essayez un modèle de 1 à 2 milliards de paramètres (ex. qwen2.5:1.5b).</div>}
          <p className="small muted" style={{ marginBottom: 0 }}>Estimations à partir de la taille du modèle et du contexte, pas des mesures. La colonne « État » du tableau des modèles installés indique aussi s’ils tiennent.</p>
        </div>
      )}

      <ModelCompare />

      <div className="grid g2">
        <div className="card">
          <h3>Modèles prévus pour Kron</h3>
          {RECOMMENDED.map((r) => (
            <div key={r.name} className="row" style={{ padding: '8px 0', borderBottom: '1px solid var(--line)' }}>
              <div style={{ flex: 1 }}>
                <div className="mono">{r.name}</div>
                <div className="small muted">{r.role} · {r.size}</div>
              </div>
              {installed.has(r.name) ? <span className="tag ok">installé</span> : pulls[r.name] ? null : (
                <button
                  className={ramGo && r.needGo > ramGo ? 'btn sm' : 'btn sm primary'}
                  disabled={!ollama.connected}
                  title={ramGo && r.needGo > ramGo ? `Ce modèle demande environ ${r.needGo} Go ; cet ordinateur en a ${ramGo}. Il tournera très lentement, voire pas du tout.` : undefined}
                  onClick={() => {
                    if (ramGo && r.needGo > ramGo && !window.confirm(`${r.name} demande environ ${r.needGo} Go de mémoire, cet ordinateur en a ${ramGo}.\n\nLe téléchargement fait ${r.size.replace('≈ ', '')} et le modèle risque d’être inutilisable ici.\n\nTélécharger quand même ?`)) return;
                    pull(r.name);
                  }}
                >Télécharger</button>
              )}
            </div>
          ))}
          <p className="small muted" style={{ marginBottom: 0 }}>
            {ramGo ? `Cet ordinateur dispose de ${ramGo} Go de mémoire : comptez environ le double de la taille du modèle pour qu’il tourne à l’aise. ` : ''}
            Kron décharge automatiquement l’ancien modèle quand vous en changez (réglable dans Paramètres).
          </p>
        </div>
        <div className="card">
          <h3>Télécharger un autre modèle</h3>
          <div className="row">
            <input className="input mono" placeholder="ex. llama3.2:3b, mistral:7b, phi4…" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && pull(name)} />
            <button className="btn primary" disabled={!ollama.connected || !name.trim()} onClick={() => pull(name)}>Télécharger</button>
          </div>
          <p className="small muted">Noms disponibles sur ollama.com/library. Le téléchargement est fait par Ollama lui-même.</p>
          {Object.values(pulls).map((p) => (
            <div key={p.model} style={{ marginTop: 10 }}>
              <div className="row small"><span className="mono">{p.model}</span><span className="muted">{p.status}</span><div className="spacer" />{p.total ? `${fmtBytes(p.completed)} / ${fmtBytes(p.total)}` : ''}<button className="btn sm ghost" onClick={() => kron.ollama.pullCancel(p.model)}>Annuler</button></div>
              <div className="progress" style={{ marginTop: 4 }}><div style={{ width: p.total ? `${((p.completed || 0) / p.total) * 100}%` : '5%' }} /></div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
