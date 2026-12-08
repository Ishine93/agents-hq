// Serveur du QG des agents : HTTP + SSE sur 127.0.0.1, site statique, API du protocole (docs/protocole.md).
// Usage : node serveur/index.js [--demo] [--port 4747] [--no-open] [--replay D3|chemin/events.jsonl] [--vitesse 4]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { RACINE, REGLAGES, utiliserImmeubleDemo, etagesActifs, racines } from './config.js';
import * as plateforme from './plateforme.js';
import { etat, abonner, nbClients, instantane, chargerHistorique, appliquerEvenement, DOSSIERS_DIR, sauver, utiliserDossiers, emettre, modelesPublics, mcpPublic, alerte, comptesPublics, modificationsDe, archiverDossier, ressortirDossier, dossiersArchives } from './bus.js';
import { decouvrir, decouverteEnCache } from './decouverte.js';
import { changerMode } from './mcp.js';
import { resoudreDecision } from './decisions.js';
import { definirLienSite } from './notifications.js';
import { chargerEquipe, retirer as retirerAgent } from './equipe.js';
import { demarrerDetection, ajouterEtage, ignorerProjet } from './detection.js';
import { demarrerBonheur, recolter as recolterBonheur } from './bonheur.js';
import { simulerServices, initialiserServices, servicesPublics, demarrer as demarrerService, arreter as arreterService, journaux as journauxService, arreterTout } from './services.js';
import { cheminPiece, TYPES_IMAGES } from './pieces.js';
import { transcrire, etatDictee, prechargerDictee } from './dictee.js';
import { trouverCompte, compteConnecte, chargerComptes } from './comptes.js';
import { SPECTACLE, scenario as scenarioParCle } from './scenarios-demo.js';
import * as ordo from './ordonnanceur.js';
import { resoudre } from './permissions.js';
import * as dg from './dg.js';
import * as taches from './taches.js';
import { creerSimulation } from './simulation.js';
import { lancerControles } from './controles.js';
import { COUTS } from './travail.js';
import { routesReglages, ajouterEtages } from './api-reglages.js';
import { routeMcp, definirAdresseMcp } from './mcp-http.js';
import { modeDemo, pausesComptes, choisirDg } from './routeur.js';
import { routesNavigateur, etatApp, ouvrirApp } from './navigateur.js';
import { majIconeRaccourci } from './raccourci.js';
import { discuter, definirPersonnalite, oublier, bavarder, demarrerBavardages, utiliserDemo } from './personnages.js';
import { listeSkills, skillsClaudeCode, lireSkill, existe as existeSkill, idsSkills, creerSkill, modifierSkill, reglerSkill, supprimerSkill, importerFichier, importerClaudeCode } from './skills.js';
import { surChangement as surConso, consoPublique, demarrerSuiviLimites, surLimitesLues, limitesDe } from './conso.js';
import { t as tr } from './i18n.js';
import { questionTache, questionDg } from './questions.js';
import { verifierMaj, lancerMaj, majAuLancement, CODE_MISE_A_JOUR, installationDev } from './maj.js';
import { preparerNotes, notesPubliques, marquerVues } from './notes.js';
import { installerJournalRecent, lignesRecentes, construireRapport, personnelConnu, dernierPlantage } from './rapport.js';
import { rechercher } from './recherche-historique.js';
import { alerter } from './telephone.js';
import { nettoyerReglages } from './ia/claude.js';
import { surVerdictMoteur } from './session.js';
import { CODE_MOTEURS, moteursPublics, verifierMoteurs, demanderRetourLivree, demanderApplication, moteurDuCompte, versionInstallee, moteursAuto } from './moteurs.js';
import { demandeCorrection } from './rapport.js';

// Le SDK prévient, à chaque session, que canUseTool ne voit pas les outils autorisés d'office (lecture, outils du
// QG) : c'est voulu, et la répétition noyait la fenêtre du serveur. Les autres avertissements s'affichent comme avant.
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.code !== 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED') console.warn(`(node:${process.pid}) ${w.code ? `[${w.code}] ` : ''}${w.name}: ${w.message}`);
});

// dernières lignes affichées par le serveur, gardées en mémoire pour « Signaler un problème »
installerJournalRecent();

const decouverteEnCours = new Set();
const alerteQuestion = (dossierId, e) => alerte('erreur', tr('Question sans réponse : {raison}', { raison: e.message }), dossierId);

// ---------------------------------------------------------------- arguments
const args = process.argv.slice(2);
const option = (nom, defaut = null) => {
  const i = args.indexOf(`--${nom}`);
  return i >= 0 ? args[i + 1] ?? true : defaut;
};
const DEMO = args.includes('--demo');
const REPLAY = option('replay');
// notes de version à montrer une fois (après une mise à jour), avant que le QG n'écrive quoi que ce soit
preparerNotes({ silencieux: DEMO || !!REPLAY || installationDev() });
modeDemo(DEMO || !!REPLAY); // la simulation n'a pas de comptes : tout reste sur le compte de la demande
const VITESSE = Number(option('vitesse', 1)) || 1;
// la démo prend le port suivant : elle tourne à côté du QG sans le déranger
const PORT = Number(option('port', DEMO ? Number(REGLAGES.port) + 1 : REGLAGES.port));
const HOTE = REGLAGES.hote;
const OUVRIR = !args.includes('--no-open');

// Jeton local persistant : le lien http://127.0.0.1:PORT/?jeton=… reste valable entre deux redémarrages.
const FICHIER_JETON = path.join(RACINE, 'runtime', 'jeton.txt');
if (!fs.existsSync(FICHIER_JETON)) fs.writeFileSync(FICHIER_JETON, crypto.randomBytes(24).toString('hex'));
const JETON = fs.readFileSync(FICHIER_JETON, 'utf8').trim();

// ---------------------------------------------------------------- mise à jour au lancement
// Avant de reprendre le moindre dossier : si une version plus récente est publiée, le script de mise à jour
// prend le relais (il relance le QG avec --sans-maj) et on s'arrête ici.
if (!DEMO && !REPLAY && !args.includes('--sans-maj') && (await majAuLancement(REGLAGES))) await new Promise(() => {});

// ---------------------------------------------------------------- moteur
// Démo : ses dossiers, son équipe, ses souvenirs et son immeuble fictif à elle (jamais ceux du vrai QG, qui
// peut tourner à côté) ; lancée depuis le QG (--neuve), elle repart de zéro.
if (DEMO) {
  const dossierDemo = path.join(RACINE, 'dossiers-demo');
  if (args.includes('--neuve')) {
    fs.rmSync(dossierDemo, { recursive: true, force: true });
    fs.rmSync(path.join(RACINE, 'runtime', 'equipe-demo.json'), { force: true });
  }
  utiliserDossiers('dossiers-demo');
  utiliserImmeubleDemo(dossierDemo, { neuf: args.includes('--neuve') });
  utiliserDemo(true, path.join(dossierDemo, 'memoires.json'));
  simulerServices();
}
if (!REPLAY) chargerEquipe(DEMO ? 'equipe-demo.json' : null);
if (!REPLAY) initialiserServices();
// Nouveaux jeux : port Rojo unique et proposition d'étage (pas en démo : la démo ne touche à aucun projet).
if (!REPLAY && !DEMO) demarrerDetection();
if (!REPLAY) demarrerBonheur({ demo: DEMO });
const moteur = DEMO
  ? creerSimulation()
  : { planifier: dg.planifier, reagir: dg.reagir, synthese: dg.synthese, produire: taches.produire, produireDirect: taches.produireDirect, verifier: taches.verifier, controler: (t, d, commandes, ctx) => lancerControles(commandes, ctx) };
const dernierId = REPLAY ? 0 : chargerHistorique();
// pauses des comptes (D4) : en mémoire seulement ; celles rejouées depuis le journal ne valent plus
if (etat.ordonnanceur?.pauses) etat.ordonnanceur = { ...etat.ordonnanceur, pauses: {} };
// Consommation en temps réel : le site reçoit les compteurs à chaque appel au modèle (au plus 1 fois/s).
surConso(() => emettre('conso', { conso: consoPublique() }));
ordo.initialiser(moteur, dernierId);
// Moteur à l'essai (1.0.13) : validé après ses premiers démarrages, ou refusé (retour à la version d'avant).
surVerdictMoteur((id, verdict) => {
  const publics = moteursPublics();
  const m = publics.moteurs.find((x) => x.id === id);
  emettre('moteurs', publics);
  if (verdict === 'valide') {
    alerte('info', tr('{nom} {version} a passé sa période d’essai : il reste.', { nom: m?.nom || id, version: m?.version || '' }));
    return;
  }
  const r = m?.retour || {};
  alerte('erreur', tr('{nom} {version} n’arrive pas à démarrer les sessions : le QG revient à la {retour} dès qu’aucune tâche ne tourne, puis reprend tes dossiers. Réglages › À propos : « Demander la correction » prévient l’auteur du QG.', { nom: m?.nom || id, version: r.depuis || '', retour: r.version || '' }));
  alerter('relance', tr('Moteur d’IA remis à la version d’avant'), tr('{nom} {version} ne marchait pas ici.', { nom: m?.nom || id, version: r.depuis || '' }));
  planifierRelanceMoteurs();
});

// ---------------------------------------------------------------- HTTP
// QG_WEB_DIR : servir une autre version du site (ex. web-next pendant sa mise au point).
const WEB = process.env.QG_WEB_DIR ? path.resolve(RACINE, process.env.QG_WEB_DIR) : path.join(RACINE, 'web');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.ico': 'image/x-icon',
};
const HOTES_OK = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p.length === 2));
}
// Un cookie par port : les cookies ne séparent pas les ports, et deux QG ouverts dans le même navigateur
// (ton QG et une copie de dev) s'écraseraient leur jeton. L'ancien nom reste accepté.
const COOKIE = `qg_jeton_${PORT}`;
const autorise = (req) => {
  const c = cookies(req);
  return c[COOKIE] === JETON || c.qg_jeton === JETON || req.headers['x-qg-jeton'] === JETON;
};

function json(res, statut, corps) {
  res.writeHead(statut, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(corps));
}

function lireBrut(req, limite) {
  return new Promise((resolve, reject) => {
    let taille = 0;
    const morceaux = [];
    req.on('data', (c) => {
      taille += c.length;
      if (taille > limite) {
        reject(new Error(tr('corps trop gros')));
        req.destroy();
      } else morceaux.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(morceaux)));
    req.on('error', reject);
  });
}

// Les messages avec images jointes (base64) peuvent peser lourd : 80 Mo pour ces routes, 256 Ko ailleurs.
async function lireCorps(req, limite = 256 * 1024) {
  const brut = await lireBrut(req, limite);
  if (!brut.length) return {};
  try {
    return JSON.parse(brut.toString('utf8'));
  } catch {
    throw new Error(tr('JSON invalide'));
  }
}

const AVEC_PIECES = /^\/api\/dossiers(\/D\d+\/(repondre|completer))?$/;
const AUDIO = { 'audio/webm': '.webm', 'audio/ogg': '.ogg', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/mp4': '.m4a', 'audio/mpeg': '.mp3' };

function servirPiece(res, dossierId, fichier) {
  const chemin = cheminPiece(dossierId, decodeURIComponent(fichier));
  if (!chemin) return json(res, 404, { erreur: tr('image introuvable') });
  res.writeHead(200, { 'Content-Type': TYPES_IMAGES[path.extname(chemin).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'private, max-age=86400' });
  fs.createReadStream(chemin).pipe(res);
}

function servirStatique(req, res, chemin) {
  const rel = decodeURIComponent(chemin === '/' ? '/index.html' : chemin);
  const fichier = path.resolve(WEB, '.' + rel);
  if (!fichier.startsWith(WEB + path.sep) && fichier !== WEB) return json(res, 403, { erreur: tr('interdit') });
  fs.readFile(fichier, (err, data) => {
    if (err) return json(res, 404, { erreur: tr('introuvable') });
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(fichier).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

function flux(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(`data: ${JSON.stringify(instantane())}\n\n`);
  const desabonner = abonner((ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`));
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => {
    clearInterval(ping);
    desabonner();
  });
}

// Informations techniques jointes à un rapport (rien de personnel : le rapport est nettoyé ensuite).
function diagnostic() {
  const { comptes } = chargerComptes();
  const parFournisseur = {};
  for (const c of comptes) {
    const f = (parFournisseur[c.fournisseur || 'claude'] = parFournisseur[c.fournisseur || 'claude'] || { n: 0, connectes: 0 });
    f.n++;
    try {
      if (compteConnecte(c)) f.connectes++;
    } catch {
      /* état inconnu */
    }
  }
  const mac = plateforme.estMac();
  return {
    version: notesPubliques().actuelle,
    demo: DEMO,
    systeme: `${mac ? 'macOS (Darwin ' + os.release() + ')' : os.version?.() || os.type()} ${mac ? '' : os.release() + ' '}${process.arch}`.replace(/\s+/g, ' ').trim(),
    node: process.version,
    langue: REGLAGES.langue || 'fr',
    comptes: Object.entries(parFournisseur).map(([f, x]) => `${f} ${x.n} (${x.connectes} connecté${x.connectes > 1 ? 's' : ''})`).join(', '),
    etages: etagesActifs().length,
    enCours: [...etat.dossiers.values()].filter((d) => d.etat === 'en_cours').length,
    lignes: lignesRecentes(60),
    plantage: dernierPlantage(RACINE),
  };
}

async function api(req, res, chemin) {
  if (req.method === 'GET' && chemin === '/api/flux') return flux(req, res);
  if (req.method === 'GET' && chemin === '/api/etat') return json(res, 200, instantane());
  if (req.method === 'GET' && chemin === '/api/dossiers/archives') return json(res, 200, { dossiers: dossiersArchives() });
  if (req.method === 'GET' && chemin === '/api/recherche') return json(res, 200, rechercher(new URL(req.url, 'http://127.0.0.1').searchParams.get('q')));
  if (req.method === 'GET' && chemin === '/api/notes') return json(res, 200, notesPubliques());
  if (req.method === 'GET' && chemin === '/api/mcp') return json(res, 200, mcpPublic());
  if (req.method === 'GET' && chemin === '/api/dictee') return json(res, 200, etatDictee);
  if (req.method === 'GET' && chemin === '/api/services') return json(res, 200, servicesPublics());
  if (req.method === 'GET' && chemin === '/api/moteurs') return json(res, 200, moteursPublics());
  if (req.method === 'GET' && chemin === '/api/maj') {
    try {
      return json(res, 200, await verifierMaj({ forcer: new URL(req.url, 'http://127.0.0.1').searchParams.has('forcer') }));
    } catch (e) {
      return json(res, 502, { erreur: e.message });
    }
  }
  let m;
  if (req.method === 'GET' && (m = chemin.match(/^\/api\/services\/([^/]+)\/journaux$/))) {
    const [etageId, type] = decodeURIComponent(m[1]).split(':');
    return json(res, 200, { lignes: journauxService(etageId, type, 400) });
  }
  if (req.method === 'GET' && (m = chemin.match(/^\/api\/pieces\/(D\d+)\/([^/]+)$/))) return servirPiece(res, m[1], m[2]);
  // skills : la bibliothèque (et ceux de Claude Code à importer), ou le texte d'un skill
  if (req.method === 'GET' && chemin === '/api/skills') return json(res, 200, { skills: listeSkills(), claudeCode: skillsClaudeCode() });
  if (req.method === 'GET' && (m = chemin.match(/^\/api\/skills\/([a-z0-9-]+)$/))) {
    if (!existeSkill(m[1])) return json(res, 404, { erreur: tr('skill inconnu') });
    return json(res, 200, { id: m[1], texte: lireSkill(m[1]) });
  }
  // code écrit par un agent (diffs), y compris après un redémarrage (relu dans le journal du dossier)
  if (req.method === 'GET' && (m = chemin.match(/^\/api\/taches\/(D\d+-T\d+)\/modifications$/))) return json(res, 200, { modifications: modificationsDe(m[1]) });
  if (req.method === 'GET' || !REPLAY) {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (await routesReglages(req, res, chemin, { json, lireBrut, lireCorps, url, demo: DEMO })) return;
    // navigateur du QG : vérifier qu'un site s'affiche dans la page, ou l'ouvrir dans une fenêtre avec ta session
    if (chemin.startsWith('/api/navigateur/')) {
      const corps = req.method === 'POST' ? await lireCorps(req, 16 * 1024) : {};
      const lien = `http://${HOTE}:${PORT}/?jeton=${JETON}`;
      if (await routesNavigateur(req, res, chemin, { json, url, corps, lien, publier: () => emettre('navigateur_app', etatApp()) })) return;
    }
  }
  if (req.method !== 'POST') return json(res, 405, { erreur: tr('méthode non permise') });

  // Dictée : corps = audio brut enregistré par le site.
  if (chemin === '/api/dictee') {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim();
    const audio = await lireBrut(req, 60 * 1024 * 1024);
    if (!audio.length) return json(res, 400, { erreur: tr('audio vide') });
    const r = await transcrire(audio, AUDIO[type] || '.webm');
    return json(res, 200, r);
  }
  // Bouton « Fermer » (1.0.7) : le même arrêt propre que la fermeture de la fenêtre noire (état enregistré,
  // dossiers en cours repris au prochain lancement), avec le code 41 : la fenêtre de lancement se ferme aussi.
  // Avant la garde du replay : un replay se ferme aussi.
  if (chemin === '/api/quitter') {
    setTimeout(() => arreter(CODE_FERMER), 100); // la réponse part d'abord
    return json(res, 200, { ok: true });
  }
  // notes de version montrées après une mise à jour : vues, elles ne s'ouvrent plus toutes seules
  if (chemin === '/api/notes/vu') {
    marquerVues();
    return json(res, 200, { ok: true });
  }
  // « Signaler un problème » (1.0.8) : le texte prêt à publier, nettoyé ; c'est la page qui ouvre GitHub
  if (chemin === '/api/rapport') {
    const saisie = await lireCorps(req, 64 * 1024);
    return json(res, 200, construireRapport(saisie, diagnostic(), personnelConnu({
      racine: RACINE, jeton: JETON, etages: etagesActifs(), racines: racines(), prenom: REGLAGES.utilisateur || '', comptes: chargerComptes().comptes,
    })));
  }
  if (REPLAY) return json(res, 403, { erreur: tr('mode replay : lecture seule') });

  // Skills : import d'un fichier (corps brut : SKILL.md, .skill ou .zip)
  if (chemin === '/api/skills/importer') {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      const ids = await importerFichier(url.searchParams.get('nom') || 'skill.md', await lireBrut(req, 9 * 1024 * 1024));
      emettre('skills', { skills: listeSkills() });
      return json(res, 200, { ids });
    } catch (e) {
      return json(res, 400, { erreur: e.message });
    }
  }
  const corps = await lireCorps(req, AVEC_PIECES.test(chemin) ? 80 * 1024 * 1024 : 256 * 1024);
  // Skills : créer, modifier, régler (mode, pour qui, étages), supprimer, importer depuis Claude Code
  if ((m = chemin.match(/^\/api\/skills\/(creer|importer-claude)$/)) || (m = chemin.match(/^\/api\/skills\/([a-z0-9-]+)\/(modifier|regler|supprimer)$/))) {
    try {
      let r = { ok: true };
      if (m[1] === 'creer') r = { id: creerSkill({ nom: corps.nom, description: corps.description, instructions: corps.instructions }) };
      else if (m[1] === 'importer-claude') r = { id: importerClaudeCode(String(corps.chemin || '')) };
      else if (m[2] === 'modifier') modifierSkill(m[1], String(corps.texte || ''));
      else if (m[2] === 'regler') r = { reglage: reglerSkill(m[1], corps) };
      else supprimerSkill(m[1]);
      emettre('skills', { skills: listeSkills() });
      return json(res, 200, r);
    } catch (e) {
      return json(res, 400, { erreur: e.message });
    }
  }
  if (chemin === '/api/dossiers') {
    const texte = String(corps.texte || '').trim();
    if (!texte) return json(res, 400, { erreur: tr('demande vide') });
    if (texte.length > 20000) return json(res, 400, { erreur: tr('demande trop longue') });
    const compte = trouverCompte(corps.compte);
    if (!DEMO && !compte) return json(res, 409, { erreur: tr('Aucun compte IA : ajoute-en un dans Réglages › Comptes IA') });
    if (!DEMO && !compteConnecte(compte)) {
      return json(res, 409, { erreur: tr("{compte} n'est pas connecté : connecte-le dans Réglages › Comptes IA", { compte: compte.nom }) });
    }
    // compte qui exécute les tâches (Réglages › Comptes IA › Agents de la demande) : doit exister et être connecté
    const agents = REGLAGES.compteAgents ? trouverCompte(REGLAGES.compteAgents) : null;
    const compteAgents = agents && agents.id === REGLAGES.compteAgents && agents.id !== compte?.id && (DEMO || compteConnecte(agents)) ? agents.id : null;
    if (REGLAGES.compteAgents && !compteAgents && agents && agents.id !== compte?.id && !DEMO) {
      return json(res, 409, { erreur: tr("{compte} (compte des agents) n'est pas connecté : connecte-le ou change le réglage dans Réglages › Comptes IA", { compte: agents.nom }) });
    }
    // compte du DG : celui de Réglages › Priorités › DG s'il est connecté, sinon celui de la demande (son modèle et
    // son effort viennent du même réglage : ordonnanceur.creerDossier)
    const cDg = DEMO ? null : choisirDg(compte?.id);
    // skills choisis à l'envoi (🧩) : seulement des skills de la bibliothèque
    const connus = new Set(idsSkills());
    const skills = (Array.isArray(corps.skills) ? corps.skills : []).filter((s) => s && connus.has(s.id) && ['dg', 'tous', 'demande'].includes(s.pour)).map((s) => ({ id: s.id, pour: s.pour }));
    const skillsExclus = (Array.isArray(corps.skillsExclus) ? corps.skillsExclus : []).filter((id) => connus.has(id));
    // niveau de coût choisi à l'envoi (pastille de la barre d'envoi) ; absent : celui des réglages
    if (corps.travail != null && !COUTS.includes(corps.travail?.cout)) return json(res, 400, { erreur: tr('niveau de coût inconnu : {cout}', { cout: String(corps.travail?.cout ?? corps.travail) }) });
    const travail = corps.travail != null ? { cout: corps.travail.cout } : null;
    // demande directe (1.0.10) : un agent seul, sans DG, avec le modèle et l'effort choisis à l'envoi
    if (corps.direct) {
      const modele = String(corps.direct.modele || '').trim();
      const effort = String(corps.direct.effort || '').trim();
      if (!modele || !/^[\w.:\-[\]/]{1,80}$/.test(modele)) return json(res, 400, { erreur: tr('modèle inconnu : {modele}', { modele }) });
      if (effort && !/^[a-z]{2,12}$/.test(effort)) return json(res, 400, { erreur: tr('effort inconnu : {effort}', { effort }) });
      const dd = ordo.creerDossierDirect({ texte, etageAffiche: String(corps.etageAffiche || 'hall'), compte: compte?.id || null, modele, effort: effort || null, pieces: corps.pieces || [], skills, skillsExclus, travail });
      return json(res, 200, { id: dd.id });
    }
    // départ programmé (1.0.11) : { a: heure en ms } ou { type: 'reinit' } (remise à zéro de la fenêtre de 5 h du compte des agents)
    let departA = null;
    if (corps.depart?.type === 'reinit') {
      const l = limitesDe(compteAgents || compte?.id);
      const reinit = l?.fenetres?.five_hour?.reinit;
      if (!(reinit > Date.now())) return json(res, 409, { erreur: tr('Heure de remise à zéro inconnue pour ce compte : choisis une heure.') });
      departA = reinit + 60000;
    } else if (corps.depart?.a != null) {
      departA = Number(corps.depart.a);
      if (!Number.isFinite(departA) || departA < Date.now() - 60000 || departA > Date.now() + 7 * 86400e3) return json(res, 400, { erreur: tr('Heure de départ invalide.') });
    }
    const d = ordo.creerDossier({ texte, etageAffiche: String(corps.etageAffiche || 'hall'), compte: compte?.id || null, compteAgents, dg: cDg && cDg.id !== compte?.id ? { compte: cDg.id } : null, pieces: corps.pieces || [], skills, skillsExclus, travail, departA });
    return json(res, 200, { id: d.id });
  }
  if (chemin === '/api/bonheur/recolter') {
    return json(res, 200, await recolterBonheur({ sansModele: DEMO }));
  }
  if (chemin === '/api/etages/ajouter-lot') return json(res, 200, ajouterEtages(corps.projets));
  if ((m = chemin.match(/^\/api\/etages\/(ajouter|ignorer)$/))) {
    // { dossier, nom } (un projet) ou { dossiers: [...], nom, type, libelleType } (étage libre, le premier dossier est le principal)
    const liste = m[1] === 'ajouter' && Array.isArray(corps.dossiers) ? corps.dossiers.map((d) => String(d || '').trim()).filter(Boolean) : null;
    const dossier = liste ? liste[0] : String(corps.dossier || '');
    if (!dossier) return json(res, 400, { erreur: tr('dossier requis') });
    try {
      if (m[1] === 'ignorer') {
        ignorerProjet(dossier);
        return json(res, 200, { ok: true });
      }
      return json(res, 200, ajouterEtage(liste || dossier, { nom: corps.nom || null, type: corps.type || null, libelleType: corps.libelleType || null }));
    } catch (e) {
      return json(res, 409, { erreur: e.message });
    }
  }
  if ((m = chemin.match(/^\/api\/services\/(demarrer|arreter)$/))) {
    const etageId = String(corps.etage || '');
    const type = String(corps.type || '');
    if (m[1] === 'arreter') return arreterService(etageId, type) ? json(res, 200, { ok: true }) : json(res, 409, { erreur: tr("ce serveur n'a pas été lancé par le QG") });
    try {
      return json(res, 200, await demarrerService(etageId, type, 'toi'));
    } catch (e) {
      return json(res, 409, { erreur: e.message });
    }
  }
  if ((m = chemin.match(/^\/api\/equipe\/(A\d+)\/retirer$/))) {
    return retirerAgent(m[1]) ? json(res, 200, { ok: true }) : json(res, 409, { erreur: tr('agent inconnu, déjà retiré ou occupé') });
  }
  if ((m = chemin.match(/^\/api\/decisions\/(Q\d+)$/))) {
    const ok = resoudreDecision(m[1], corps.choix || null, String(corps.texte || '').trim() || null);
    return ok ? json(res, 200, { ok: true }) : json(res, 404, { erreur: tr('question inconnue ou déjà traitée') });
  }
  if (chemin === '/api/mcp/decouvrir') {
    const compte = trouverCompte(corps.compte);
    if (!compteConnecte(compte)) return json(res, 409, { erreur: tr("{compte} n'est pas connecté", { compte: compte.nom }) });
    await decouvrir(compte.id);
    emettre('mcp', { mcp: mcpPublic(), modeles: modelesPublics() });
    return json(res, 200, mcpPublic());
  }
  if (chemin === '/api/mcp') {
    const cible = corps.cible === 'etage' ? 'etage' : 'compte';
    if (!corps.id || !corps.nom) return json(res, 400, { erreur: tr('id et nom requis') });
    changerMode(cible, String(corps.id), String(corps.nom), String(corps.mode));
    emettre('mcp', { mcp: mcpPublic(), modeles: modelesPublics() });
    return json(res, 200, mcpPublic());
  }
  // mini-jeu des personnages : discussion, personnalité, mémoire (aucun effet sur le travail)
  if (chemin === '/api/personnages/discuter') {
    discuter(String(corps.cle || ''), corps.texte).catch(() => null); // la réponse arrive par le flux (« discussion »)
    return json(res, 200, { ok: true });
  }
  if (chemin === '/api/personnages/personnalite') {
    definirPersonnalite(String(corps.cle || '').slice(0, 30), corps.texte);
    return json(res, 200, { ok: true });
  }
  if (chemin === '/api/personnages/oublier') {
    oublier({ cle: corps.cle || null, souvenir: corps.souvenir || null, relation: corps.relation || null, tout: corps.tout === true, relations: corps.relations === true });
    return json(res, 200, { ok: true });
  }
  if (chemin === '/api/personnages/bavarder') {
    const r = await bavarder({ force: true });
    return r ? json(res, 200, r) : json(res, 409, { erreur: tr('Personne à faire bavarder : il faut au moins deux collègues au même étage.') });
  }
  if ((m = chemin.match(/^\/api\/dossiers\/(D\d+)\/(repondre|completer|annuler|supprimer|retablir|archiver|ressortir|lancer)$/))) {
    const d = etat.dossiers.get(m[1]);
    if (!d && m[2] === 'retablir') return json(res, 409, { erreur: tr('Trop tard : le dossier {id} est déjà effacé.', { id: m[1] }) });
    if (!d) return json(res, 404, { erreur: tr('dossier inconnu') });
    if (m[2] === 'annuler') ordo.annulerDossier(d);
    else if (m[2] === 'lancer') {
      if (!ordo.lancerMaintenant(d)) return json(res, 409, { erreur: tr("Ce dossier n'est pas programmé.") });
    } else if (m[2] === 'supprimer') return json(res, 200, { ok: true, ...ordo.supprimerDossier(d) });
    else if (m[2] === 'retablir') {
      if (!ordo.annulerSuppression(d)) return json(res, 409, { erreur: tr('Trop tard : le dossier {id} est déjà effacé.', { id: d.id }) });
    } else if (m[2] === 'archiver') {
      if (!archiverDossier(d)) return json(res, 409, { erreur: tr('Seul un dossier terminé, annulé ou en échec peut être archivé.') });
    } else if (m[2] === 'ressortir') {
      if (!ressortirDossier(d)) return json(res, 409, { erreur: tr('Ce dossier est déjà dans l’onglet Dossiers.') });
    } else {
      const texte = String(corps.texte || '').trim();
      if (!texte) return json(res, 400, { erreur: tr('message vide') });
      if (d.archive) ressortirDossier(d); // compléter ou répondre à un dossier archivé le remet dans la liste
      if (m[2] === 'repondre') ordo.repondre(d, texte, corps.pieces || []);
      else ordo.completer(d, texte, corps.pieces || []);
    }
    return json(res, 200, { ok: true });
  }
  if ((m = chemin.match(/^\/api\/taches\/(D\d+-T\d+)\/(annuler|valider|question|consigne)$/))) {
    const t = etat.taches.get(m[1]);
    if (!t) return json(res, 404, { erreur: tr('tâche inconnue') });
    if (m[2] === 'annuler') ordo.annulerTache(t);
    else if (m[2] === 'valider') ordo.validerUtilisateur(t, corps.decision === 'pass' ? 'pass' : 'fail');
    else {
      const texte = String(corps.texte || '').trim().slice(0, 4000);
      if (!texte) return json(res, 400, { erreur: tr('message vide') });
      if (m[2] === 'consigne') await ordo.consigneDirecte(t, texte);
      else {
        // La réponse arrive plus tard dans le fil : on ne fait pas attendre le site.
        if (DEMO) return json(res, 409, { erreur: tr('Pas de question en mode démo : les agents sont simulés.') });
        if (!t.x?.session) return json(res, 409, { erreur: tr("{nom} n'a pas encore commencé : il n'y a pas encore de conversation à interroger.", { nom: t.prenom || t.ref }) });
        questionTache(t, texte).catch((e) => alerteQuestion(t.dossier, e));
      }
    }
    return json(res, 200, { ok: true });
  }
  if ((m = chemin.match(/^\/api\/dossiers\/(D\d+)\/question-dg$/))) {
    const d = etat.dossiers.get(m[1]);
    if (!d) return json(res, 404, { erreur: tr('dossier inconnu') });
    const texte = String(corps.texte || '').trim().slice(0, 4000);
    if (!texte) return json(res, 400, { erreur: tr('message vide') });
    if (DEMO) return json(res, 409, { erreur: tr('Pas de question en mode démo : les agents sont simulés.') });
    if (!d.x?.dgSession) return json(res, 409, { erreur: tr("Le DG n'a pas encore commencé ce dossier.") });
    questionDg(d, texte).catch((e) => alerteQuestion(d.id, e));
    return json(res, 200, { ok: true });
  }
  if ((m = chemin.match(/^\/api\/permissions\/(P\d+)$/))) {
    const ok = resoudre(m[1], ['allow', 'allow_session'].includes(corps.decision) ? corps.decision : 'deny');
    return ok ? json(res, 200, { ok: true }) : json(res, 404, { erreur: tr('demande inconnue ou déjà traitée') });
  }
  if (chemin === '/api/maj/lancer') {
    try {
      const m = await verifierMaj({ forcer: true });
      if (!m.disponible) return json(res, 409, { erreur: tr('Tu as déjà la dernière version ({version}).', { version: m.actuelle }) });
      // code 42 : lancer.bat ferme sa fenêtre tout de suite (la mise à jour relance le QG dans une autre)
      lancerMaj(() => arreter(CODE_MISE_A_JOUR));
      return json(res, 200, { ok: true, version: m.derniere });
    } catch (e) {
      return json(res, 409, { erreur: e.message });
    }
  }
  // Moteurs d'IA (1.0.13, Réglages › À propos) : vérifier npm, appliquer maintenant (relance), revenir à la version
  // livrée avec le QG, préparer une demande de correction sur GitHub (c'est la page qui l'ouvre).
  if (chemin === '/api/moteurs/verifier') {
    await verifierMoteurs();
    const publics = moteursPublics();
    emettre('moteurs', publics);
    return json(res, 200, publics);
  }
  if (chemin === '/api/moteurs/appliquer' || chemin === '/api/moteurs/revenir') {
    if (DEMO) return json(res, 409, { erreur: tr('Pas de moteur à changer en mode démo : les agents sont simulés.') });
    if (installationDev()) return json(res, 409, { erreur: tr('Installation de développement : les moteurs ne changent pas tout seuls ici.') });
    if (chemin === '/api/moteurs/revenir' && !demanderRetourLivree(String(corps.moteur || ''))) return json(res, 409, { erreur: tr('Pas de version livrée connue pour ce moteur.') });
    if (chemin === '/api/moteurs/appliquer') demanderApplication(); // même si la mise à jour automatique est coupée
    planifierRelanceMoteurs();
    emettre('moteurs', moteursPublics());
    return json(res, 200, { ok: true, attente: sessionsEnCours() });
  }
  if (chemin === '/api/moteurs/signaler') {
    const m = moteursPublics().moteurs.find((x) => x.id === corps.moteur);
    if (!m) return json(res, 404, { erreur: tr('moteur inconnu') });
    return json(res, 200, await demandeCorrection(m, String(corps.version || ''), { qg: notesPubliques().actuelle }));
  }
  // Démo (Réglages › À propos) : une autre instance, simulée, dans sa propre fenêtre et sur son propre port.
  if (chemin === '/api/demo/lancer') {
    if (DEMO) return json(res, 409, { erreur: tr('Tu es déjà dans la démo.') });
    const port = PORT + 1;
    const lienDemo = `http://${HOTE}:${port}/?jeton=${JETON}`;
    if (await portRepond(port)) {
      if (!(REGLAGES.ouvrirEnApp !== false && ouvrirApp(lienDemo))) plateforme.ouvrirUrl(lienDemo);
      return json(res, 200, { ok: true, deja: true });
    }
    // lancer-demo.bat (lancer-demo.command sur Mac) dans sa propre fenêtre de terminal
    plateforme.ouvrirTerminal('QG des agents - demo', [path.join(RACINE, plateforme.script('lancer-demo')), '--port', String(port), '--neuve', '--spectacle'], { cwd: RACINE });
    return json(res, 200, { ok: true });
  }
  if (chemin === '/api/demo/quitter') {
    if (!DEMO) return json(res, 409, { erreur: tr('Ce n’est pas la démo.') });
    json(res, 200, { ok: true });
    setTimeout(() => arreter(0), 300);
    return;
  }
  if (chemin === '/api/urgence') {
    ordo.urgence();
    return json(res, 200, { ok: true });
  }
  if (chemin === '/api/reprendre') {
    if (typeof corps.compte === 'string' && corps.compte) ordo.reprendreCompte(corps.compte);
    else ordo.reprendre();
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { erreur: tr('route inconnue') });
}

const serveur = http.createServer(async (req, res) => {
  try {
    if (!HOTES_OK.has(req.headers.host || '')) return json(res, 403, { erreur: tr('hôte refusé') });
    const url = new URL(req.url, `http://${req.headers.host}`);
    const chemin = url.pathname;
    // outils du QG en MCP HTTP pour les agents Codex : jeton par session (pas le jeton du site)
    if (chemin === '/mcp/agents') return await routeMcp(req, res, chemin, { lireCorps, json });
    if (chemin.startsWith('/api/')) {
      const origine = req.headers.origin;
      if (origine && !HOTES_OK.has(origine.replace(/^https?:\/\//, ''))) return json(res, 403, { erreur: tr('origine refusée') });
      if (!autorise(req)) return json(res, 401, { erreur: tr('ouvre le QG avec {script} (lien avec jeton)', { script: plateforme.script('lancer') }) });
      return await api(req, res, chemin);
    }
    if (chemin === '/' && url.searchParams.get('jeton')) {
      if (url.searchParams.get('jeton') !== JETON) return json(res, 401, { erreur: tr('jeton invalide') });
      res.writeHead(302, { 'Set-Cookie': `${COOKIE}=${JETON}; HttpOnly; SameSite=Strict; Path=/`, Location: '/' });
      return res.end();
    }
    if (req.method !== 'GET') return json(res, 405, { erreur: tr('méthode non permise') });
    return servirStatique(req, res, chemin);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { erreur: String(e?.message || e) });
  }
});

// Port déjà pris, le plus souvent par un autre QG ouvert : un message clair au lieu d'une pile d'erreur.
serveur.on('error', (e) => {
  if (e.code !== 'EADDRINUSE') throw e;
  console.error(tr('Le port {port} est déjà pris, sans doute par un autre QG ouvert. Ferme-le, ou lance celui-ci sur un autre port : {script} --port {autre} (ou change « port » dans config/reglages.json).', { port: PORT, script: plateforme.script('lancer'), autre: PORT + 10 }));
  process.exit(1);
});

serveur.listen(PORT, HOTE, () => {
  const lien = `http://${HOTE}:${PORT}/?jeton=${JETON}`;
  definirLienSite(lien);
  definirAdresseMcp(`http://${HOTE}:${PORT}/mcp/agents`);
  const { comptes } = chargerComptes();
  console.log(`QG des agents — ${DEMO ? 'MODE DÉMO (aucune session Claude)' : REPLAY ? `REPLAY ${REPLAY} ×${VITESSE}` : 'mode réel'}`);
  console.log(`Ouvre : ${lien}`);
  for (const c of comptes) console.log(`  ${c.nom} : ${compteConnecte(c) ? 'connecté' : `non connecté (Réglages › Comptes, ou ${plateforme.script('ajouter-un-compte')})`}`);
  // fenêtre application du QG (navigateur complet) si elle est installée, sinon le navigateur habituel
  if (OUVRIR && !(REGLAGES.ouvrirEnApp !== false && ouvrirApp(lien))) plateforme.ouvrirUrl(lien);
  if (!DEMO && !REPLAY) nettoyerReglages(); // réglages des sessions Claude (1.0.9) servis depuis plus d'une semaine
  if (REPLAY) lancerReplay();
  else ordo.reprendreDossiers(); // dossiers interrompus par un arrêt : ils repartent
  // chien de garde (1.0.8) : sessions muettes depuis trop longtemps ; serveur relancé par serveur/gardien.js
  if (!DEMO && !REPLAY) setInterval(() => ordo.surveillerSilences(), 60000).unref();
  // mise à jour pendant que le QG tourne (1.0.9) : avant, elle n'était cherchée qu'au lancement
  if (!DEMO && !REPLAY && !installationDev()) {
    setTimeout(surveillerMaj, 10 * 60 * 1000).unref();
    setInterval(surveillerMaj, INTERVALLE_MAJ_MS).unref();
  }
  const relance = Number(process.env.QG_RELANCE_APRES_PLANTAGE) || 0;
  if (relance) {
    const texte = tr('Le QG a planté et s’est relancé tout seul : les dossiers en cours reprennent. Si ça se répète, Réglages › À propos › « Signaler un problème ».');
    alerte('info', texte);
    alerter('relance', tr('QG relancé après un plantage'), tr('Les dossiers en cours reprennent.'));
  }
  if (!REPLAY) prechargerDictee();
  // mini-jeu : en démo, des répliques toutes prêtes (aucun token)
  // démo lancée depuis le QG : le grand scénario démarre tout seul
  if (DEMO && args.includes('--spectacle')) lancerSpectacle();
  if (!REPLAY) demarrerBavardages();
  if (!DEMO && !REPLAY) majIconeRaccourci();
  if (!DEMO && !REPLAY) {
    // En pause sur une limite d'usage : relecture toutes les 5 min, pour reprendre dès qu'il y a de la marge.
    demarrerSuiviLimites({ urgent: () => !!etat.ordonnanceur?.pause?.limite || Object.values(pausesComptes()).some((p) => p.type === 'quota') });
    // Forfait changé (Pro → Max…) : la découverte en cache garde l'ancien forfait et ses modèles, on la refait.
    // (la découverte dit « Claude Max », la lecture des limites « max » : on compare le mot du forfait)
    const forfait = (s) => String(s || '').toLowerCase().replace(/^claude\s+/, '').split(/\s+/)[0];
    surLimitesLues((id, l) => {
      const avant = decouverteEnCache(id)?.abonnement;
      if (!l.abonnement || !avant || forfait(avant) === forfait(l.abonnement) || decouverteEnCours.has(id)) return;
      console.log(`Forfait de ${id} changé (${avant} → ${l.abonnement}) : relecture des modèles et connecteurs.`);
      decouverteEnCours.add(id);
      decouvrir(id)
        .then(() => {
          emettre('mcp', { mcp: mcpPublic(), modeles: modelesPublics() });
          emettre('comptes', comptesPublics());
        })
        .catch((e) => console.error('découverte', id, e.message))
        .finally(() => decouverteEnCours.delete(id));
    });
  }
  // Découverte (sans tokens) des modèles et MCP de chaque compte connecté : la première, et celles faites avec une
  // autre version du moteur ou il y a plus d'un jour (1.0.13 : un nouveau modèle apparaît sans rien faire).
  if (!DEMO && !REPLAY) rafraichirDecouvertes();
});

// ---------------------------------------------------------------- démo : le grand scénario
// Démo lancée depuis le QG : les demandes partent toutes seules, l'une après l'autre (scenarios-demo.js).
function lancerSpectacle() {
  for (const { scenario: cle, apres, etage } of SPECTACLE) {
    setTimeout(() => {
      const sc = scenarioParCle(cle);
      ordo.creerDossier({ texte: sc.texte(), etageAffiche: etage, compte: trouverCompte().id, scenario: cle });
    }, apres);
  }
}

// ---------------------------------------------------------------- replay
function lancerReplay() {
  const fichier = /^D\d+$/.test(REPLAY) ? path.join(DOSSIERS_DIR, REPLAY, 'events.jsonl') : path.resolve(REPLAY);
  const evenements = fs.readFileSync(fichier, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  if (!evenements.length) return;
  const t0 = evenements[0].t;
  setTimeout(() => {
    for (const ev of evenements) setTimeout(() => appliquerEvenement(ev), (ev.t - t0) / VITESSE);
  }, 2000);
}

// Un QG répond-il déjà sur ce port ? (la démo, déjà ouverte)
function portRepond(port) {
  return new Promise((ok) => {
    const r = http.get({ host: HOTE, port, path: '/', timeout: 1500 }, (x) => {
      x.resume();
      ok(true);
    });
    r.on('error', () => ok(false));
    r.on('timeout', () => {
      r.destroy();
      ok(false);
    });
  });
}

// Toutes les 3 h : une nouvelle version publiée ? Mise à jour automatique cochée, aucun dossier en cours et site
// fermé : elle s'installe comme au lancement (le QG se relance seul, sans ouvrir le navigateur). Sinon le site la
// propose avec un bouton « Installer ».
const INTERVALLE_MAJ_MS = Number(process.env.QG_INTERVALLE_MAJ_MS) || 3 * 3600 * 1000;
async function surveillerMaj() {
  await surveillerMoteurs(); // (npm, pas GitHub : à part)
  let m;
  try {
    m = await verifierMaj({ forcer: true });
  } catch {
    return; // hors ligne, GitHub qui limite : on réessaiera
  }
  if (!m.disponible || m.dev) return;
  const occupe = [...etat.dossiers.values()].some((d) => d.etat === 'en_cours');
  if (REGLAGES.miseAJourAuto !== false && !occupe && nbClients() === 0) {
    console.log(tr('Nouvelle version {version} disponible (tu as la {actuelle}) : mise à jour automatique, le QG se relance tout seul.', { version: m.derniere, actuelle: m.actuelle }));
    lancerMaj(() => arreter(CODE_MISE_A_JOUR));
    return;
  }
  emettre('maj', { version: m.derniere, actuelle: m.actuelle });
}

// ---------------------------------------------------------------- moteurs d'IA (1.0.13)
// Une session tourne-t-elle ? (tâche, vérification ou DG) : un moteur ne se remplace pas pendant qu'il travaille.
const ETATS_SESSION = new Set(['briefing', 'running', 'permission', 'verifying', 'rework']);
const sessionsEnCours = () => [...etat.taches.values()].some((t) => ETATS_SESSION.has(t.etat)) || ordo.etatInterne.dgOccupe.size > 0;
const ATTENTE_MAX_MOTEURS_MS = Number(process.env.QG_ATTENTE_MOTEURS_MS) || 20 * 60 * 1000;

// Changer de moteur (nouvelle version, retour à celle d'avant) : le gardien le fait pendant une relance (code 43).
// On attend qu'aucune session ne tourne (20 min au plus : un moteur en panne ne finit pas ses sessions).
let relanceMoteurs = null;
function planifierRelanceMoteurs() {
  if (relanceMoteurs || DEMO || REPLAY || installationDev()) return;
  const depuis = Date.now();
  const essayer = () => {
    if (sessionsEnCours() && Date.now() - depuis < ATTENTE_MAX_MOTEURS_MS) return;
    clearInterval(relanceMoteurs);
    console.log(tr('Moteurs d’IA : relance du QG pour changer de version (les dossiers en cours reprennent).'));
    arreter(CODE_MOTEURS);
  };
  relanceMoteurs = setInterval(essayer, 15000);
  setTimeout(essayer, 500); // la réponse de l'API part d'abord
}

// Toutes les 3 h (avec la mise à jour du QG) : une nouvelle version d'un moteur ? Réglage coché, rien en cours et
// site fermé : relance pour l'essayer. Sinon le site la montre (Réglages › À propos) ; elle s'essaiera au lancement.
async function surveillerMoteurs() {
  if (DEMO || REPLAY || installationDev()) return;
  let attente = [];
  try {
    attente = await verifierMoteurs();
  } catch {
    return;
  }
  // découvertes de plus d'un jour : relues sans tokens (nouveaux modèles côté compte)
  rafraichirDecouvertes();
  if (!attente.length) return;
  emettre('moteurs', moteursPublics());
  const occupe = [...etat.dossiers.values()].some((d) => d.etat === 'en_cours');
  if (moteursAuto() && !occupe && nbClients() === 0) planifierRelanceMoteurs();
}

// Découverte périmée : jamais faite, faite avec une autre version du moteur (ses modèles ont pu changer) ou il y a
// plus d'un jour. Elle ne coûte aucun token.
const UN_JOUR_MS = 24 * 3600 * 1000;
function decouvertePerimee(c, maintenant = Date.now()) {
  const d = decouverteEnCache(c.id);
  if (!d) return true;
  const moteur = moteurDuCompte(c);
  const version = moteur ? versionInstallee(moteur) : null;
  return (version && d.moteur !== version) || maintenant - (d.date || 0) > UN_JOUR_MS;
}
function rafraichirDecouvertes() {
  for (const c of chargerComptes().comptes || []) {
    if (!compteConnecte(c) || !decouvertePerimee(c) || decouverteEnCours.has(c.id)) continue;
    decouverteEnCours.add(c.id);
    decouvrir(c.id)
      .then(() => {
        emettre('mcp', { mcp: mcpPublic(), modeles: modelesPublics() });
        emettre('comptes', comptesPublics());
      })
      .catch((e) => console.error('découverte', c.id, e.message))
      .finally(() => decouverteEnCours.delete(c.id));
  }
}

let arretEnCours = false;
const CODE_FERMER = 41; // bouton « Fermer » : lancer.bat, lancer.command et les lanceurs de la démo se ferment sans attendre
// (en gestionnaire de signal, le premier argument est le nom du signal : on quitte alors avec 0)
function arreter(code) {
  if (arretEnCours) return;
  arretEnCours = true;
  // 1) on enregistre l'état tel quel (les tâches en cours seront reprises au prochain démarrage),
  // 2) on coupe les sessions Claude et les serveurs du sous-sol, 3) on quitte.
  for (const id of etat.dossiers.keys()) {
    try {
      sauver(id);
    } catch {
      /* rien */
    }
  }
  ordo.arreterSessions();
  arreterTout(); // les serveurs du sous-sol lancés par le QG s'arrêtent avec lui
  console.log('Arrêt : état enregistré, les dossiers en cours reprendront au prochain lancement.');
  setTimeout(() => process.exit(typeof code === 'number' ? code : 0), 1500);
}
process.on('SIGINT', arreter); // Ctrl+C dans la fenêtre
process.on('SIGTERM', arreter);
process.on('SIGHUP', arreter); // fenêtre de lancer.bat (Windows) ou du Terminal de lancer.command (Mac) fermée
