// ==UserScript==
// @name         Filtrer la liste des dossiers (n° de dossier / utilisateur)
// @namespace    https://nicolas.chassard/meg
// @version      1.0.0
// @description  v1.0.0 (2026-12-03) : dans le sélecteur de dossiers (en-tête MEG), ajoute deux filtres — par n° de
//               dossier (code) et par utilisateur (client du dossier, ex. "Caroline Adamo"). Les n° de dossier viennent
//               de la liste des licences du cabinet ; les utilisateurs de chaque dossier sont chargés à la demande
//               (une seule fois, puis mis en cache). Affichage personnalisé LGA uniquement.
// @author       Nicolas
// @match        https://mon-expert-en-gestion.fr/*
// @run-at       document-start
// @noframes
// ==/UserScript==

// CHANGELOG
// 1.0.0 (2026-12-03) — première version.
//
// API (hôte rest.<domaine>, jeton : sessionStorage['0-meg-front'].authzData, repli authnResult.access_token /
//      '0-portail-cabinet-front', ou en-tête Authorization capté) :
//   GET /portail/rest/licences/search?page=1&recherche=&size=100&total=0&triColonne=NOM_DOSSIERS&triDirection=ASC
//       → { pager:{ total }, entreprises:[{ idEntrepriseEncrypte, codeDossier, nom }] }  (idEntrepriseEncrypte ==
//         id du bouton navigation_select_entreprise_<ID>).
//   GET /portail/rest/entreprises/{id}/clients → { clients:[{ prenom, nom, email }] }  (utilisateurs du dossier).

(function () {
  'use strict';
  if (window.__atmFiltreDossiers) return;
  window.__atmFiltreDossiers = true;

  const ITEM_PREFIX = 'navigation_select_entreprise_';
  const HEADER_ID = 'navigation_select_entreprise_afficher';
  const BAR_ID = 'atm-filtre-dossiers';
  const STYLE_ID = 'atm-filtre-dossiers-style';
  const HIDE_CLASS = 'atm-filtre-cache';
  const CODE_KEY = 'filtre-dossiers-codes-v1';
  const CLIENTS_KEY = 'filtre-dossiers-clients-v1';
  const LOCK_KEY = 'filtre-dossiers-verrou';
  const MAX_AGE = 24 * 3600e3; // 24 h
  const PARALLELE = 6;

  const lga = () => {
    try {
      return localStorage.getItem('atm-meg-affichage') !== 'classique';
    } catch (e) {
      return true;
    }
  };

  const norm = (s) =>
    String(s || '')
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .trim();

  // --------------------------------------------------------------------------
  // Jeton (repli sur l'en-tête capté)
  // --------------------------------------------------------------------------
  let headerToken = null;
  const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    if (!this.__atmFd && String(k).toLowerCase() === 'authorization' && /^Bearer /.test(v)) headerToken = v;
    return origSetHeader.apply(this, arguments);
  };
  function token() {
    for (const cle of ['0-meg-front', '0-portail-cabinet-front']) {
      try {
        const o = JSON.parse(sessionStorage.getItem(cle) || 'null');
        if (o) {
          if (o.authzData) return 'Bearer ' + o.authzData;
          if (o.authnResult && o.authnResult.access_token) return 'Bearer ' + o.authnResult.access_token;
        }
      } catch (e) {}
    }
    return headerToken;
  }
  const apiBase = () => 'https://rest.' + location.hostname + '/portail/rest';

  function get(path) {
    return new Promise((resolve) => {
      const tok = token();
      if (!tok) return resolve(null);
      const x = new XMLHttpRequest();
      x.__atmFd = true;
      x.open('GET', apiBase() + path);
      x.withCredentials = true;
      origSetHeader.call(x, 'Authorization', tok);
      origSetHeader.call(x, 'Accept', 'application/json');
      x.timeout = 20000;
      x.onload = () => {
        if (x.status !== 200) return resolve(null);
        try {
          resolve(JSON.parse(x.responseText));
        } catch (e) {
          resolve(null);
        }
      };
      x.onerror = x.ontimeout = () => resolve(null);
      x.send();
    });
  }

  // --------------------------------------------------------------------------
  // Données : codes (id -> {code,nom}) et clients (id -> {s:"…normalisé…", n:[noms]})
  // --------------------------------------------------------------------------
  let codes = {}; // id -> { code, nom }
  let clients = {}; // id -> { s, n }  (chargés à la demande)
  let codesPrets = false;
  let clientsEnCours = false;
  let progress = { done: 0, total: 0 };

  const loadCodeCache = () => ATM.getValue(CODE_KEY, null).then((c) => (c && Date.now() - c.t < MAX_AGE && c.map ? ((codes = c.map), (codesPrets = true), true) : false)).catch(() => false);
  const saveCodeCache = () => ATM.setValue(CODE_KEY, { t: Date.now(), map: codes }).catch(() => {});
  const loadClientsCache = () => ATM.getValue(CLIENTS_KEY, null).then((c) => (c && Date.now() - c.t < MAX_AGE && c.map ? ((clients = c.map), true) : false)).catch(() => false);
  const saveClientsCache = () => ATM.setValue(CLIENTS_KEY, { t: Date.now(), map: clients }).catch(() => {});

  async function chargerCodes() {
    if (codesPrets) return;
    if (await loadCodeCache()) {
      appliquer();
      return;
    }
    const map = {};
    let page = 1;
    for (let garde = 0; garde < 40; garde++) {
      const q = `/licences/search?page=${page}&recherche=&size=100&total=0&triColonne=NOM_DOSSIERS&triDirection=ASC`;
      const r = await get(q);
      const arr = (r && r.entreprises) || [];
      for (const e of arr) if (e.idEntrepriseEncrypte) map[e.idEntrepriseEncrypte] = { code: String(e.codeDossier || ''), nom: e.nom || '' };
      const total = (r && r.pager && r.pager.total) || 0;
      if (!arr.length || Object.keys(map).length >= total) break;
      page++;
    }
    codes = map;
    codesPrets = true;
    saveCodeCache();
    appliquer();
  }

  async function prendreVerrou(pageId) {
    const v = await ATM.getValue(LOCK_KEY, null).catch(() => null);
    if (v && v.page !== pageId && Date.now() - v.t < 60e3) return false;
    await ATM.setValue(LOCK_KEY, { page: pageId, t: Date.now() }).catch(() => {});
    return true;
  }

  const pageId = Math.random().toString(36).slice(2);
  async function chargerClients() {
    if (clientsEnCours) return;
    clientsEnCours = true;
    try {
      await chargerCodes();
      await loadClientsCache();
      const ids = Object.keys(codes).filter((id) => !clients[id]);
      if (!ids.length) {
        majStatut();
        return;
      }
      if (!(await prendreVerrou(pageId))) {
        // un autre onglet charge déjà : on se contente du cache progressif
        clientsEnCours = false;
        setTimeout(() => {
          loadClientsCache().then(() => {
            appliquer();
          });
        }, 4000);
        return;
      }
      progress = { done: 0, total: ids.length };
      majStatut();
      let i = 0;
      let depuis = 0;
      await Promise.all(
        Array.from({ length: PARALLELE }, async () => {
          while (i < ids.length) {
            const id = ids[i++];
            const r = await get('/entreprises/' + encodeURIComponent(id) + '/clients');
            const liste = (r && r.clients) || [];
            const noms = liste.map((c) => `${c.prenom || ''} ${c.nom || ''}`.trim()).filter(Boolean);
            const s = norm(liste.map((c) => `${c.prenom || ''} ${c.nom || ''} ${c.email || ''}`).join(' | '));
            clients[id] = { s, n: noms };
            progress.done++;
            if (++depuis >= 25) {
              depuis = 0;
              saveClientsCache();
              ATM.setValue(LOCK_KEY, { page: pageId, t: Date.now() }).catch(() => {});
              majStatut();
              appliquer();
            }
          }
        })
      );
      saveClientsCache();
      ATM.setValue(LOCK_KEY, null).catch(() => {});
    } finally {
      clientsEnCours = false;
      progress = { done: 0, total: 0 };
      majStatut();
      appliquer();
    }
  }

  // --------------------------------------------------------------------------
  // Filtre + interface
  // --------------------------------------------------------------------------
  const filtre = { code: '', user: '' };

  function listItems() {
    return [...document.querySelectorAll(`.liste-entreprises button[id^="${ITEM_PREFIX}"]`)];
  }
  const idOf = (b) => b.id.slice(ITEM_PREFIX.length);

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = `.${HIDE_CLASS}{display:none !important;}
      #${BAR_ID}{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:6px 8px;border-bottom:1px solid #ececf3;background:#faf9ff}
      #${BAR_ID} input{flex:1 1 120px;min-width:90px;border:1px solid #d7d7e2;border-radius:6px;padding:5px 8px;font:13px system-ui,Segoe UI,Arial;outline:none}
      #${BAR_ID} input:focus{border-color:#5b45f5}
      #${BAR_ID} .atm-fd-info{flex-basis:100%;font:11px system-ui;color:#6b7280;display:flex;align-items:center;gap:8px}
      #${BAR_ID} .atm-fd-clear{background:none;border:0;color:#5b45f5;cursor:pointer;font:600 12px system-ui;padding:0 2px}`;
    (document.head || document.documentElement).appendChild(st);
  }

  function ensureBar() {
    if (!lga()) return;
    const items = listItems();
    if (!items.length) return;
    const liste = items[0].closest('.liste-entreprises');
    if (!liste) return;
    let bar = document.getElementById(BAR_ID);
    if (bar && bar.isConnected) return;
    ensureStyle();
    bar = document.createElement('div');
    bar.id = BAR_ID;
    const mkInput = (ph, key) => {
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.placeholder = ph;
      inp.value = filtre[key];
      inp.autocomplete = 'off';
      inp.spellcheck = false;
      inp.addEventListener('mousedown', (e) => e.stopPropagation());
      inp.addEventListener('click', (e) => e.stopPropagation());
      inp.addEventListener('keydown', (e) => e.stopPropagation());
      inp.addEventListener('input', () => {
        filtre[key] = inp.value;
        if (key === 'user' && norm(inp.value)) chargerClients();
        appliquer();
      });
      if (key === 'user') inp.addEventListener('focus', () => chargerClients());
      return inp;
    };
    const inCode = mkInput('N° de dossier', 'code');
    const inUser = mkInput('Utilisateur (ex. Caroline Adamo)', 'user');
    const info = document.createElement('div');
    info.className = 'atm-fd-info';
    const span = document.createElement('span');
    span.className = 'atm-fd-txt';
    span.style.flex = '1';
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'atm-fd-clear';
    clear.textContent = 'Effacer';
    clear.addEventListener('mousedown', (e) => e.stopPropagation());
    clear.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      filtre.code = '';
      filtre.user = '';
      inCode.value = '';
      inUser.value = '';
      appliquer();
    });
    info.append(span, clear);
    bar.append(inCode, inUser, info);
    liste.parentElement.insertBefore(bar, liste);
    // lance le chargement des codes dès l'ouverture (léger)
    chargerCodes();
    appliquer();
  }

  function appliquer() {
    if (!lga()) return;
    const items = listItems();
    if (!items.length) return;
    const qCode = norm(filtre.code).replace(/\s+/g, '');
    const toksUser = norm(filtre.user).split(/\s+/).filter(Boolean);
    let visibles = 0;
    for (const b of items) {
      const id = idOf(b);
      let ok = true;
      if (qCode) {
        const c = codes[id];
        ok = !!c && norm(c.code).replace(/\s+/g, '').includes(qCode);
      }
      if (ok && toksUser.length) {
        const cl = clients[id];
        if (!cl) ok = false; // pas encore chargé → on masque en attendant
        else ok = toksUser.every((t) => cl.s.includes(t));
      }
      b.classList.toggle(HIDE_CLASS, !ok);
      if (ok) visibles++;
    }
    majStatut(visibles, items.length);
  }

  function majStatut(visibles, total) {
    const bar = document.getElementById(BAR_ID);
    if (!bar) return;
    const span = bar.querySelector('.atm-fd-txt');
    if (!span) return;
    const actif = norm(filtre.code) || norm(filtre.user);
    let t;
    if (clientsEnCours && progress.total) {
      t = `Chargement des utilisateurs… ${progress.done}/${progress.total}`;
    } else if (actif && total != null) {
      t = `${visibles} / ${total} dossier(s)`;
      if (norm(filtre.user) && Object.keys(clients).length < Object.keys(codes).length) t += ' · utilisateurs partiellement chargés';
    } else {
      t = total != null ? `${total} dossier(s)` : '';
    }
    if (span.textContent !== t) span.textContent = t;
  }

  // --------------------------------------------------------------------------
  // Démarrage
  // --------------------------------------------------------------------------
  ATM.onReady(() => {
    loadCodeCache().catch(() => {});
    loadClientsCache().catch(() => {});
    let t = null;
    const planifier = () => {
      clearTimeout(t);
      t = setTimeout(() => {
        ensureBar();
        appliquer();
      }, 80);
    };
    new MutationObserver(planifier).observe(document.body, { childList: true, subtree: true });
    planifier();
  });
})();
