import type { KronApi } from '../preload/preload';

export const kron: KronApi = (window as any).kron;

export function fmtBytes(n?: number | null) {
  if (n === null || n === undefined || !isFinite(n)) return '—';
  const u = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i >= 3 ? 1 : 0)} ${u[i]}`;
}

export function fmtDate(ts: number | string) {
  const d = new Date(ts);
  return d.toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/** Nom court affiché : « hf.co/x/Qwen3.5-9B-…-GGUF:Q4 » → « Qwen 3.5 9B ». */
export function modelLabel(name: string) {
  const m = /^hf\.co\/[^/]+\/qwen(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)b/i.exec(name);
  return m ? `Qwen ${m[1]} ${m[2]}B` : name;
}

/** Rôle suggéré pour les modèles connus du cahier des charges. */
export function modelRole(name: string) {
  if (/coder/i.test(name) && /qwen/i.test(name)) return 'Programmation';
  if (/deepseek-coder/i.test(name)) return 'Reverse engineering';
  if (/qwen3/i.test(name)) return 'Raisonnement & calcul';
  if (/qwen4/i.test(name)) return 'Polyvalent (raisonnement, code, images)';
  if (/^qwen2\.5:(0\.5|1\.5|3)b/i.test(name)) return 'Rapide';
  return '';
}
