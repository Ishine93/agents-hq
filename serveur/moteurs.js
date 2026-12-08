// Moteurs d'IA à jour tout seuls (1.0.13) : Claude Code (SDK Agent, dans node_modules du QG), Codex et les agents
// ACP que le QG a installés (runtime/codex, runtime/acp/<agent>). Chaque nouvelle version publiée sur npm (étiquette
// « latest », jamais « next » ni une préversion) est essayée, petite ou grande :
// 1. installée, puis essayée sans tokens dans un processus à part (moteurs-essai.js : le moteur démarre et donne
//    ses modèles) ;
// 2. surveillée sur ses premières sessions (période d'essai) : 3 démarrages réussis la valident, 2 pannes du moteur
//    avant cela la font refuser ;
// 3. refusée : plus jamais retentée, retour à la dernière version validée (sinon celle d'avant, sinon celle livrée
//    avec le QG). Le site propose alors une demande de correction sur GitHub, que l'utilisateur publie lui-même.
// L'installation se fait dans le gardien (serveur/gardien.js), avant le serveur : aucun moteur ne tourne, Windows ne
// bloque aucun fichier. Ce module ne charge donc ni le SDK ni les réglages du QG.
// Jamais dans une copie de travail (dossier tests/ ou SPEC.md), comme la mise à jour du QG.
// L'état est dans runtime/moteurs.json : un seul écrivain à la fois (le gardien quand le serveur est arrêté, le
// serveur sinon).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as plateforme from './plateforme.js';

const RACINE = plateforme.RACINE;

/** Code de sortie du serveur : « le gardien s'occupe des moteurs (mise à jour ou retour), puis relance ». */
export const CODE_MOTEURS = 43;
export const SUCCES_POUR_VALIDER = 3;
export const PANNES_POUR_REVENIR = 2;
const DELAI_REGISTRE_MS = 6000;
const DELAI_NPM_MS = 15 * 60 * 1000;
const DELAI_ESSAI_MS = 4 * 60 * 1000;
const PAQUET_CLAUDE = '@anthropic-ai/claude-agent-sdk';

// QG_MOTEURS_ETAT, QG_MOTEURS_REGISTRE, QG_MOTEURS_NPM, QG_MOTEURS_ESSAI : pour les tests (aucun téléchargement).
export const fichierEtat = (racine = RACINE) => process.env.QG_MOTEURS_ETAT || path.join(racine, 'runtime', 'moteurs.json');

const lireJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
};
const dossierPaquet = (racine, paquet) => path.join(racine, 'node_modules', ...paquet.split('/'));
const versionDans = (racine, paquet) => lireJson(path.join(dossierPaquet(racine, paquet), 'package.json'))?.version || null;

// ---------------------------------------------------------------- versions

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?$/;
/** Version publiée utilisable : x.y.z, sans préversion (-beta, -next…). */
export const versionStable = (v) => VERSION.test(String(v || '')) && !VERSION.exec(String(v))[4];

/** 1 si a > b, -1 si a < b, 0 si égales (une préversion passe avant sa version). */
export function comparerVersions(a, b) {
  const pa = VERSION.exec(String(a || '')) || [];
  const pb = VERSION.exec(String(b || '')) || [];
  for (let i = 1; i <= 3; i++) {
    const x = Number(pa[i] || 0);
    const y = Number(pb[i] || 0);
    if (x !== y) return x > y ? 1 : -1;
  }
  if (!!pa[4] !== !!pb[4]) return pa[4] ? -1 : 1;
  return 0;
}

// ---------------------------------------------------------------- catalogue

// Version de Codex livrée avec le QG (épinglée dans ia/codex-installation.js). Lue dans le fichier plutôt
// qu'importée : ce module ne charge pas les réglages du QG (le gardien s'en sert avant le serveur).
function codexLivre(racine) {
  try {
    return /VERSION_CODEX\s*=\s*'([^']+)'/.exec(fs.readFileSync(path.join(racine, 'serveur', 'ia', 'codex-installation.js'), 'utf8'))?.[1] || null;
  } catch {
    return null;
  }
}

/**
 * Moteurs présents sur ce poste que le QG sait mettre à jour : { id, nom, fournisseur, agent?, paquet, mode, dossier,
 * version (installée), livree (celle du QG), detail (Claude Code x.y.z) }. mode « projet » : dépendance du QG
 * (node_modules du QG, installée sans toucher package.json) ; « prefixe » : dossier à lui dans runtime/.
 */
export function catalogue({ racine = RACINE } = {}) {
  const liste = [];
  const sdk = lireJson(path.join(dossierPaquet(racine, PAQUET_CLAUDE), 'package.json'));
  if (sdk?.version) {
    const lock = lireJson(path.join(racine, 'package-lock.json'));
    liste.push({
      id: 'claude', nom: 'Claude Code', fournisseur: 'claude', paquet: PAQUET_CLAUDE, mode: 'projet', dossier: racine,
      version: sdk.version, livree: lock?.packages?.[`node_modules/${PAQUET_CLAUDE}`]?.version || null, detail: sdk.claudeCodeVersion || null,
    });
  }
  const codex = path.join(racine, 'runtime', 'codex');
  const vCodex = versionDans(codex, '@openai/codex');
  if (vCodex) liste.push({ id: 'codex', nom: 'Codex', fournisseur: 'codex', paquet: '@openai/codex', mode: 'prefixe', dossier: codex, version: vCodex, livree: codexLivre(racine), detail: null });
  const acp = lireJson(path.join(racine, 'config', 'defauts', 'agents-acp.json'));
  for (const [agent, a] of Object.entries(acp?.agents || {})) {
    const npm = a?.installer?.npm;
    if (!npm?.paquet) continue;
    const dossier = path.join(racine, 'runtime', 'acp', agent);
    const v = versionDans(dossier, npm.paquet);
    if (v) liste.push({ id: `acp:${agent}`, nom: a.nomCourt || a.nom || agent, fournisseur: 'acp', agent, paquet: npm.paquet, mode: 'prefixe', dossier, version: v, livree: npm.version || null, detail: null });
  }
  return liste;
}

/**
 * Moteur dont se sert un compte (identifiant du catalogue). Un moteur que le QG n'a pas installé (Codex ou agent pris
 * dans le PATH) n'a pas de fiche dans l'état : rien n'est suivi pour lui.
 */
export function moteurDuCompte(compte) {
  if (!compte) return null;
  const f = compte.fournisseur || 'claude';
  return f === 'claude' ? 'claude' : f === 'codex' ? 'codex' : f === 'acp' && compte.agent ? `acp:${compte.agent}` : null;
}

/** Version installée d'un moteur, telle que la découverte la note (sa liste de modèles en dépend). */
export function versionInstallee(id, { racine = RACINE } = {}) {
  const m = catalogue({ racine }).find((x) => x.id === id);
  return m ? (m.detail ? `${m.version} (${m.detail})` : m.version) : null;
}

// ---------------------------------------------------------------- état (runtime/moteurs.json)

export function lireEtat(fichier = fichierEtat()) {
  const e = lireJson(fichier);
  return e && typeof e.moteurs === 'object' ? e : { moteurs: {} };
}

export function ecrireEtat(e, fichier = fichierEtat()) {
  fs.mkdirSync(path.dirname(fichier), { recursive: true });
  const provisoire = `${fichier}.${process.pid}.tmp`;
  fs.writeFileSync(provisoire, JSON.stringify(e, null, 2));
  fs.renameSync(provisoire, fichier); // jamais lu à moitié écrit
}

const fiche = (e, id) => {
  e.moteurs[id] ||= {};
  e.moteurs[id].refusees ||= {};
  return e.moteurs[id];
};

// Texte d'erreur gardé (et montré) : court, sans chemin personnel.
export function nettoyerErreur(texte, { racine = RACINE, home = process.env.USERPROFILE || process.env.HOME || '' } = {}) {
  let s = String(texte || '').replace(/\s+/g, ' ').trim();
  for (const [chemin, remplacement] of [[racine, '<QG>'], [home, '~']]) {
    if (!chemin) continue;
    for (const forme of new Set([chemin, chemin.replace(/\\/g, '/'), chemin.replace(/\\/g, '\\\\')])) s = s.split(forme).join(remplacement);
  }
  return s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/gi, '<e-mail>').slice(0, 600);
}

function refuser(f, version, raison, erreur) {
  f.refusees[version] = { date: Date.now(), raison, erreur: nettoyerErreur(erreur) };
}

/** Version vers laquelle revenir : la dernière validée, sinon celle d'avant, sinon celle livrée avec le QG. */
export function versionDeRetour(f, m) {
  for (const v of [f?.validee, f?.precedente, m?.livree]) if (v && v !== f?.essai?.version && !f?.refusees?.[v]) return v;
  return m?.livree || null;
}

// ---------------------------------------------------------------- période d'essai (serveur)

// Erreurs qui ne disent rien du moteur : le compte (connexion, limite, facturation), un refus voulu du QG.
const ERREURS_COMPTE = new Set(['authentication_failed', 'rate_limit', 'billing_error', 'profil_refuse', 'role_non_pris_en_charge', 'bac_a_sable']);
// Réseau, service surchargé, session arrêtée : pas une panne du moteur.
const PASSAGERES = /ENOTFOUND|EAI_AGAIN|ECONNRE|ETIMEDOUT|socket hang up|fetch failed|network|overloaded|\b5\d\d\b|interrompu|interrupted|abort|cancel/i;

/**
 * Ce qu'une session dit du moteur : 'ok' (il a démarré la session), 'panne' (il n'a pas pu la démarrer pour une raison
 * qui lui est propre) ou null (rien à en tirer). Une erreur du modèle après le démarrage ne compte pas.
 */
export function verdictSession(sortie, { interrompue = false } = {}) {
  if (interrompue || !sortie) return null;
  if (sortie.init) return 'ok';
  if (sortie.limite || ERREURS_COMPTE.has(sortie.erreur)) return null;
  if (sortie.exception && PASSAGERES.test(sortie.exception)) return null;
  return 'panne';
}

/**
 * Note une session lancée sur un moteur à l'essai. Retourne null (rien de changé), 'valide' (la version passe la
 * période d'essai) ou 'retour' (version refusée : le gardien revient à la version d'avant à la prochaine relance).
 */
export function noterSession(moteurId, sortie, { interrompue = false, fichier = fichierEtat(), racine = RACINE, maintenant = Date.now() } = {}) {
  if (!moteurId) return null;
  const e = lireEtat(fichier);
  const f = e.moteurs[moteurId];
  if (!f?.essai) return null;
  const verdict = verdictSession(sortie, { interrompue });
  if (!verdict) return null;
  const essai = f.essai;
  if (verdict === 'ok') {
    essai.succes = (essai.succes || 0) + 1;
    if (essai.succes < SUCCES_POUR_VALIDER) {
      ecrireEtat(e, fichier);
      return null;
    }
    f.validee = essai.version;
    f.essai = null;
    ecrireEtat(e, fichier);
    return 'valide';
  }
  essai.pannes = (essai.pannes || 0) + 1;
  essai.erreurs = [...(essai.erreurs || []), nettoyerErreur(sortie.exception || sortie.erreur || 'session sans démarrage', { racine })].slice(-3);
  if (essai.pannes < PANNES_POUR_REVENIR) {
    ecrireEtat(e, fichier);
    return null;
  }
  refuser(f, essai.version, 'sessions', essai.erreurs.join(' | '));
  const m = catalogue({ racine }).find((x) => x.id === moteurId);
  f.retour = { version: versionDeRetour(f, m), depuis: essai.version, demande: maintenant };
  f.essai = null;
  ecrireEtat(e, fichier);
  return 'retour';
}

/**
 * « Appliquer maintenant » (Réglages › À propos) : la prochaine relance essaie les nouvelles versions même si la
 * mise à jour automatique est coupée (une seule fois).
 */
export function demanderApplication({ fichier = fichierEtat(), maintenant = Date.now() } = {}) {
  const e = lireEtat(fichier);
  e.appliquer = maintenant;
  ecrireEtat(e, fichier);
}

/** Un retour arrière attend-il une relance ? */
export const retourEnAttente = (fichier = fichierEtat()) => Object.values(lireEtat(fichier).moteurs).some((f) => f.retour);

/**
 * Demande, depuis le site, de revenir à la version livrée avec le QG (la version installée est refusée : plus de
 * nouvel essai tant qu'une version plus récente ne sort pas). Effectif à la prochaine relance.
 */
export function demanderRetourLivree(moteurId, { fichier = fichierEtat(), racine = RACINE, maintenant = Date.now() } = {}) {
  const m = catalogue({ racine }).find((x) => x.id === moteurId);
  if (!m?.livree) return false;
  const e = lireEtat(fichier);
  const f = fiche(e, moteurId);
  if (m.version !== m.livree) refuser(f, m.version, 'utilisateur', '');
  f.retour = { version: m.livree, depuis: m.version, demande: maintenant, parUtilisateur: true };
  f.essai = null;
  ecrireEtat(e, fichier);
  return true;
}

// ---------------------------------------------------------------- npm

/** Dernière version stable publiée sur npm (étiquette « latest »), ou null (hors ligne, registre muet…). */
export async function derniereVersion(paquet, { delaiMs = DELAI_REGISTRE_MS, registre = process.env.QG_MOTEURS_REGISTRE } = {}) {
  if (registre && !/^https?:/i.test(registre)) {
    const v = lireJson(registre)?.[paquet];
    return versionStable(v) ? v : null;
  }
  const base = (registre || 'https://registry.npmjs.org').replace(/\/$/, '');
  const r = await fetch(`${base}/${paquet}/latest`, { headers: { Accept: 'application/json', 'User-Agent': 'QG-des-agents' }, signal: AbortSignal.timeout(delaiMs) }).catch(() => null);
  if (!r?.ok) return null;
  const v = (await r.json().catch(() => null))?.version;
  return versionStable(v) ? v : null;
}

/** Commande npm : { exe, args } (args avant « install … »), ou null. */
export function commandeNpm({ env = process.env, existe = fs.existsSync } = {}) {
  if (env.QG_MOTEURS_NPM) return { exe: process.execPath, args: [env.QG_MOTEURS_NPM] };
  const cli = plateforme.npmCli();
  if (existe(cli)) return { exe: plateforme.nodeOuCourant(), args: [cli] };
  const voisin = plateforme.estWindows()
    ? path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return existe(voisin) ? { exe: process.execPath, args: [voisin] } : null;
}

const NPM_COMMUNS = ['--no-audit', '--no-fund', '--no-update-notifier', '--loglevel', 'error'];
/**
 * Arguments npm pour mettre un moteur à une version. Moteur du QG (mode projet) : la version livrée revient avec
 * « npm ci » (exactement l'arbre testé du package-lock), une autre s'installe sans toucher package.json.
 */
export function argumentsNpm(m, version) {
  if (m.mode === 'projet') return version && version === m.livree ? ['ci', '--omit=dev', ...NPM_COMMUNS] : ['install', `${m.paquet}@${version}`, '--no-save', '--omit=dev', ...NPM_COMMUNS];
  return ['install', '--prefix', m.dossier, `${m.paquet}@${version}`, '--save-exact', ...NPM_COMMUNS];
}

function executer(exe, args, { cwd, delaiMs, env = process.env }) {
  return new Promise((resolve) => {
    let sortie = '';
    let p;
    try {
      p = spawn(exe, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, sortie: String(e?.message || e) });
      return;
    }
    const garder = (b) => {
      sortie = (sortie + b).slice(-4000);
    };
    p.stdout.on('data', garder);
    p.stderr.on('data', garder);
    const minuterie = setTimeout(() => {
      garder('\n(délai dépassé)');
      plateforme.tuerArbre(p.pid);
    }, delaiMs);
    p.on('error', (e) => garder(`\n${e.message}`));
    p.on('close', (code) => {
      clearTimeout(minuterie);
      resolve({ code: code ?? -1, sortie });
    });
  });
}

async function mettreVersion(m, version, { racine = RACINE } = {}) {
  const npm = commandeNpm();
  if (!npm) return { ok: false, erreur: 'npm introuvable' };
  if (m.mode === 'prefixe') fs.mkdirSync(m.dossier, { recursive: true });
  const r = await executer(npm.exe, [...npm.args, ...argumentsNpm(m, version)], { cwd: m.mode === 'projet' ? racine : m.dossier, delaiMs: DELAI_NPM_MS });
  const apres = catalogue({ racine }).find((x) => x.id === m.id)?.version;
  if (r.code === 0 && apres === version) return { ok: true };
  return { ok: false, erreur: r.code === 0 ? `npm a terminé, mais la version installée est ${apres || 'absente'}` : `npm (code ${r.code}) : ${r.sortie.trim().slice(-400)}` };
}

/** Essai sans tokens, dans un processus à part (il charge la version juste installée) : { ok, erreur, modeles }. */
export async function essayer(m, { racine = RACINE } = {}) {
  const script = process.env.QG_MOTEURS_ESSAI || path.join(racine, 'serveur', 'moteurs-essai.js');
  const r = await executer(plateforme.nodeOuCourant(), [script, m.id], { cwd: racine, delaiMs: DELAI_ESSAI_MS });
  const ligne = r.sortie.trim().split(/\r?\n/).reverse().find((l) => l.startsWith('{'));
  let j = null;
  try {
    j = ligne ? JSON.parse(ligne) : null;
  } catch {
    /* sortie illisible */
  }
  if (r.code === 0 && j?.ok) return { ok: true, modeles: j.modeles || [] };
  return { ok: false, erreur: j?.erreur || r.sortie.trim().slice(-400) || `code ${r.code}` };
}

// Un programme en marche ne se remplace pas sous Windows : on n'installe rien tant que Claude Code tourne (une
// autre instance du QG sur ce dossier, par exemple).
function fichierLibre(f) {
  if (!plateforme.estWindows() || !fs.existsSync(f)) return true;
  try {
    fs.closeSync(fs.openSync(f, 'r+'));
    return true;
  } catch (e) {
    return !['EBUSY', 'EPERM', 'EACCES'].includes(e.code);
  }
}

// ---------------------------------------------------------------- gardien

/** Copie de travail (dossier tests/ ou SPEC.md) : rien ne se met à jour tout seul. */
export const installationDev = (racine = RACINE) => fs.existsSync(path.join(racine, 'tests')) || fs.existsSync(path.join(racine, 'SPEC.md'));

/** Réglage « mettre à jour les moteurs tout seuls » (vrai par défaut), lu sans charger les réglages du QG. */
export function moteursAuto(racine = RACINE) {
  for (const f of ['reglages.json', path.join('defauts', 'reglages.json')]) {
    const v = lireJson(path.join(racine, 'config', f))?.moteursAuto;
    if (typeof v === 'boolean') return v;
  }
  return true;
}

async function revenir(m, f, journal, racine) {
  const cible = f.retour?.version || versionDeRetour(f, m);
  // la version qu'on quitte n'est jamais retentée, même si personne ne l'a notée refusée (filet de sécurité)
  const depuis = f.retour?.depuis || m.version;
  if (depuis && depuis !== cible && !f.refusees[depuis]) refuser(f, depuis, 'sessions', '');
  delete f.retour;
  if (!cible || cible === m.version) return;
  journal(`${m.nom} : retour à la version ${cible} (la ${m.version} ne marche pas ici)…`);
  const r = await mettreVersion(m, cible, { racine });
  if (r.ok) {
    f.version = cible;
    journal(`${m.nom} : version ${cible} remise.`);
    return;
  }
  f.retour = { version: cible, depuis: m.version, demande: Date.now() };
  journal(`${m.nom} : retour à la ${cible} impossible (${nettoyerErreur(r.erreur, { racine }).slice(0, 200)}). Il sera retenté au prochain lancement.`);
}

/**
 * Au lancement, avant le serveur : retours arrière en attente, puis, si le réglage le permet, chaque moteur passe à
 * la dernière version publiée qui n'a pas été refusée (installation, essai, ou retour à la version d'avant).
 * @returns { saute?: raison, changes: [{ id, de, vers, ok, erreur? }] }
 */
export async function preparerMoteurs({ racine = RACINE, journal = (l) => console.log(l), fichier = fichierEtat(racine), forcer = !!process.env.QG_MOTEURS_FORCER, maintenant = Date.now() } = {}) {
  if (installationDev(racine) && !forcer) return { saute: 'dev', changes: [] };
  const e = lireEtat(fichier);
  const changes = [];
  const moteurs = catalogue({ racine });
  for (const m of moteurs) {
    const f = e.moteurs[m.id];
    if (f?.retour) {
      await revenir(m, f, journal, racine);
      ecrireEtat(e, fichier);
    }
  }
  // réglage coupé : rien ne s'installe, sauf demande explicite (« Appliquer maintenant », valable une fois)
  const demande = !!e.appliquer;
  delete e.appliquer;
  if (!moteursAuto(racine) && !demande) {
    ecrireEtat(e, fichier);
    return { saute: 'reglage', changes };
  }
  for (const m of catalogue({ racine })) {
    const f = fiche(e, m.id);
    f.version = m.version;
    const derniere = await derniereVersion(m.paquet);
    f.verifie = maintenant;
    if (!derniere) continue; // hors ligne : on réessaiera
    f.derniere = derniere;
    if (comparerVersions(derniere, m.version) <= 0 || f.refusees[derniere]) continue;
    const exe = path.join(racine, 'node_modules', '@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`, plateforme.estWindows() ? 'claude.exe' : 'claude');
    if (m.id === 'claude' && !fichierLibre(exe)) {
      journal(`${m.nom} ${derniere} attendra : Claude Code est en marche (une autre fenêtre du QG ?).`);
      continue;
    }
    journal(`${m.nom} : nouvelle version ${derniere} (tu as la ${m.version}). Installation et essai, sans tokens…`);
    const change = { id: m.id, de: m.version, vers: derniere, ok: false };
    changes.push(change);
    const installe = await mettreVersion(m, derniere, { racine });
    const essai = installe.ok ? await essayer({ ...m, version: derniere }, { racine }) : installe;
    if (essai.ok) {
      f.precedente = m.version;
      f.version = derniere;
      // version déjà validée ici (retour de la version livrée après une mise à jour du QG) : pas de nouvel essai
      f.essai = f.validee === derniere ? null : { version: derniere, debut: maintenant, succes: 0, pannes: 0, erreurs: [] };
      change.ok = true;
      journal(`${m.nom} ${derniere} : essai réussi.${f.essai ? ' Ses premières sessions sont surveillées.' : ''}`);
    } else {
      refuser(f, derniere, installe.ok ? 'essai' : 'installation', essai.erreur);
      change.erreur = nettoyerErreur(essai.erreur, { racine });
      journal(`${m.nom} ${derniere} : ${installe.ok ? 'essai raté' : 'installation ratée'} (${change.erreur.slice(0, 200)}). Retour à la ${m.version}.`);
      const r = await mettreVersion(m, m.version, { racine });
      if (!r.ok) {
        f.retour = { version: m.version, depuis: derniere, demande: maintenant };
        journal(`${m.nom} : retour à la ${m.version} impossible pour l'instant (${nettoyerErreur(r.erreur, { racine }).slice(0, 200)}). Il sera retenté au prochain lancement.`);
      }
    }
    ecrireEtat(e, fichier);
  }
  ecrireEtat(e, fichier);
  return { changes };
}

/** Une version plus récente attend-elle d'être essayée ? (lu dans l'état : la dernière vérification) */
export function majEnAttente({ racine = RACINE, fichier = fichierEtat(racine) } = {}) {
  const e = lireEtat(fichier);
  return catalogue({ racine })
    .map((m) => ({ m, f: e.moteurs[m.id] }))
    .filter(({ m, f }) => f?.derniere && comparerVersions(f.derniere, m.version) > 0 && !f.refusees?.[f.derniere])
    .map(({ m, f }) => ({ id: m.id, nom: m.nom, version: m.version, derniere: f.derniere }));
}

/** Vérifie npm maintenant (sans rien installer) et note la dernière version de chaque moteur. */
export async function verifierMoteurs({ racine = RACINE, fichier = fichierEtat(racine), maintenant = Date.now() } = {}) {
  const e = lireEtat(fichier);
  for (const m of catalogue({ racine })) {
    const v = await derniereVersion(m.paquet);
    if (!v) continue;
    const f = fiche(e, m.id);
    f.derniere = v;
    f.verifie = maintenant;
  }
  ecrireEtat(e, fichier);
  return majEnAttente({ racine, fichier });
}

/** État pour le site (Réglages › À propos). */
export function moteursPublics({ racine = RACINE, fichier = fichierEtat(racine) } = {}) {
  const e = lireEtat(fichier);
  return {
    auto: moteursAuto(racine),
    dev: installationDev(racine),
    moteurs: catalogue({ racine }).map((m) => {
      const f = e.moteurs[m.id] || {};
      const refusees = Object.entries(f.refusees || {})
        .map(([version, r]) => ({ version, ...r }))
        .sort((a, b) => b.date - a.date);
      return {
        id: m.id, nom: m.nom, version: m.version, detail: m.detail, livree: m.livree, derniere: f.derniere || null, verifie: f.verifie || null,
        disponible: !!(f.derniere && comparerVersions(f.derniere, m.version) > 0 && !f.refusees?.[f.derniere]),
        validee: f.validee || null, essai: f.essai ? { version: f.essai.version, succes: f.essai.succes || 0, pannes: f.essai.pannes || 0, objectif: SUCCES_POUR_VALIDER } : null,
        retour: f.retour || null, refusees,
      };
    }),
  };
}
