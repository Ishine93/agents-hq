// Essai d'un moteur juste installé (1.0.13), lancé par serveur/moteurs.js dans un processus à part : il charge la
// version qui vient d'arriver, jamais celle que le serveur aurait déjà en mémoire. Aucun token : le moteur démarre,
// on lui demande ses modèles (la découverte d'un compte connecté, qui rafraîchit au passage son cache), on le ferme.
// Sans compte connecté pour ce moteur, l'essai se limite au programme (il se lance et donne sa version).
// Usage : node serveur/moteurs-essai.js <claude|codex|acp:agent>
// Sortie : une dernière ligne JSON { ok, moteur, modeles, erreur } ; code 0 si l'essai passe.
import { spawn } from 'node:child_process';
import * as plateforme from './plateforme.js';

const id = process.argv[2] || 'claude';
const fin = (ok, extra = {}) => {
  console.log(JSON.stringify({ ok, moteur: id, ...extra }));
  process.exit(ok ? 0 : 1);
};

// Le programme répond-il à --version ? (code 0, dans le délai)
function repond(exe, args, delaiMs = 60000) {
  return new Promise((resolve) => {
    let sortie = '';
    let p;
    try {
      p = spawn(exe, [...args, '--version'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ ok: false, sortie: String(e?.message || e) });
      return;
    }
    p.stdout.on('data', (b) => (sortie += b));
    p.stderr.on('data', (b) => (sortie += b));
    const m = setTimeout(() => plateforme.tuerArbre(p.pid), delaiMs);
    p.on('error', (e) => (sortie += e.message));
    p.on('close', (code) => {
      clearTimeout(m);
      resolve({ ok: code === 0, sortie: sortie.trim().slice(-300) });
    });
  });
}

try {
  if (id === 'claude') {
    // les fonctions du SDK dont le QG se sert existent toujours
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    const manquantes = ['query', 'tool', 'createSdkMcpServer'].filter((f) => typeof sdk[f] !== 'function');
    if (manquantes.length) fin(false, { erreur: `le SDK n'a plus : ${manquantes.join(', ')}` });
    const v = await repond(plateforme.claudeExe(), []);
    if (!v.ok) fin(false, { erreur: `Claude Code ne démarre pas : ${v.sortie}` });
  } else if (id === 'codex') {
    const cmd = plateforme.codexCommande();
    const v = await repond(cmd.exe, cmd.args);
    if (!v.ok) fin(false, { erreur: `Codex ne démarre pas : ${v.sortie}` });
  }
  // découverte sur le premier compte connecté de ce moteur (modules chargés ici seulement : ils lisent les comptes)
  const { chargerComptes, compteConnecte } = await import('./comptes.js');
  const { moteurDuCompte } = await import('./moteurs.js');
  const compte = (chargerComptes().comptes || []).find((c) => moteurDuCompte(c) === id && compteConnecte(c));
  if (!compte) fin(true, { modeles: [], sansCompte: true });
  const { decouvrir } = await import('./decouverte.js');
  const d = await decouvrir(compte.id);
  if (d.erreur) fin(false, { erreur: String(d.erreur) });
  if (!d.modeles?.length && id !== 'codex' && !id.startsWith('acp:')) fin(false, { erreur: 'le moteur ne donne aucun modèle' });
  fin(true, { modeles: (d.modeles || []).map((m) => m.id) });
} catch (e) {
  fin(false, { erreur: String(e?.stack || e?.message || e).slice(0, 600) });
}
