// ==UserScript==
// @name         Export Quadra : n° de facture dans la colonne Pièce
// @namespace    https://nicolas.chassard/meg
// @version      1.1.0
// @description  v1.1.0 (2026-12-01) : sur la page Export comptable de MEG, corrige à la volée les exports Quadra. Quand on
//               clique sur « Télécharger les fichiers » pour un export au format Quadra, le n° de facture est placé dans le
//               champ de référence de fin de ligne (à la place du n° comptable ACxxxxxx) ; le fichier téléchargé est déjà
//               corrigé. Les exports d'un autre format (FEC…) sont laissés intacts. Le n° de facture vient de MEG
//               (numeroFacture par n° comptable). Un bouton « fichier » permet aussi de corriger un ZIP/ASCII déjà
//               enregistré. Les PDF ne sont jamais modifiés.
// @author       Nicolas
// @match        https://mon-expert-en-gestion.fr/ec/*
// @run-at       document-start
// @noframes
// ==/UserScript==

// CHANGELOG
// 1.1.0 (2026-12-01) — interception à la volée du bouton « Télécharger les fichiers » (XHR .../telechargement) : le ZIP
//                      renvoyé par MEG est corrigé puis remis à la page, sans double téléchargement ; repli automatique
//                      sur le téléchargement normal si la correction échoue. Détection du format : seuls les ASCII Quadra
//                      (enregistrements « M » à largeur fixe) sont corrigés.
// 1.0.0 (2026-12-01) — première version : correction manuelle d'un ZIP/ASCII sélectionné. Champ réécrit : positions
//                      232..251 (20 car.), clé = N° pièce (pos. 149, 10 car.). Résolution ACxxxxxx -> numeroFacture via
//                      /ac/rest/achats-simplifies ; repli FEC.

(function () {
  'use strict';
  if (window.__atmQuadra) return;
  window.__atmQuadra = true;

  const API = 'https://rest.mon-expert-en-gestion.fr';
  const CHAMP = 231; // position (0-based) du champ de référence de fin de ligne
  const LARG = 20; // largeur de ce champ
  const CLE_DEB = 148; // champ N° pièce (clé = ACxxxxxx)
  const CLE_FIN = 158;
  const LAUNCH_ID = 'atm-quadra-launch';
  const RE_DL = /\/ec\/rest\/entreprises\/[^/]+\/ecritures-comptables\/[0-9a-f-]{20,}\/telechargement\b/i;

  // --------------------------------------------------------------------------
  // Interception XHR : jeton + téléchargements Export comptable
  // --------------------------------------------------------------------------
  const X = XMLHttpRequest.prototype;
  const origOpen = X.open;
  const origSend = X.send;
  const origSetHeader = X.setRequestHeader;
  let headerTok = null;

  // Compteur de créations de blob : sert de filet de sécurité au téléchargement (voir X.send).
  let objUrlCount = 0;
  const origCreateURL = URL.createObjectURL.bind(URL);
  try {
    URL.createObjectURL = function (b) {
      objUrlCount++;
      return origCreateURL(b);
    };
  } catch (e) {}

  X.open = function (method, url) {
    this.__url = String(url);
    this.__get = String(method || 'GET').toUpperCase() === 'GET';
    this.__dl = !this.__bypass && this.__get && RE_DL.test(this.__url);
    this.__hdrs = {};
    return origOpen.apply(this, arguments);
  };
  X.setRequestHeader = function (k, v) {
    if (this.__hdrs) this.__hdrs[k] = v;
    if (String(k).toLowerCase() === 'authorization' && /^Bearer /.test(v) && !this.__bypass) headerTok = v;
    return origSetHeader.apply(this, arguments);
  };
  X.send = function (body) {
    if (!this.__dl || window.__atmQuadraNoIntercept) return origSend.apply(this, arguments);
    const xhr = this;
    const url = this.__url;
    const hdrs = this.__hdrs;
    (async () => {
      try {
        const { u8, filename } = await telechargerBrut(url, hdrs);
        let sortie = u8;
        try {
          const r = await corrigerPaquet(u8);
          if (r.estQuadra && r.corrigees > 0) {
            sortie = r.bytes;
            let msg = 'Export Quadra : ' + r.corrigees + ' n° de facture placé(s) dans la colonne Pièce';
            if (r.manques.length) msg += ' — ' + r.manques.length + ' pièce(s) sans n° (inchangée(s))';
            toast(msg, 'ok');
          }
        } catch (e) {
          // correction impossible → on laisse l'original (téléchargement normal)
          toast('Export Quadra non corrigé (' + (e.message || e) + ') : fichier d\'origine conservé.', 'warn');
        }
        // Rend le fichier à la page ; si celle-ci ne déclenche pas le téléchargement, on le fait nous-mêmes (un seul).
        const avant = objUrlCount;
        completer(xhr, sortie, url, filename);
        setTimeout(() => {
          if (objUrlCount === avant) telecharger(filename, sortie);
        }, 1500);
      } catch (e) {
        // repli : téléchargement normal de MEG
        try {
          origSend.call(xhr, body);
        } catch (_) {}
      }
    })();
  };

  // Récupère l'arraybuffer d'un téléchargement avec les mêmes en-têtes que la page.
  function telechargerBrut(url, hdrs) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.__bypass = true;
      x.open('GET', url);
      x.responseType = 'arraybuffer';
      x.withCredentials = true;
      let aAuth = false;
      for (const k in hdrs || {}) {
        try {
          origSetHeader.call(x, k, hdrs[k]);
          if (k.toLowerCase() === 'authorization') aAuth = true;
        } catch (e) {}
      }
      if (!aAuth) {
        const t = token();
        if (t) origSetHeader.call(x, 'Authorization', t);
      }
      x.timeout = 120000;
      x.onload = () => {
        if (x.status !== 200 || !x.response) return reject(new Error('HTTP ' + x.status));
        const cd = x.getResponseHeader('content-disposition') || '';
        const m = cd.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i);
        resolve({ u8: new Uint8Array(x.response), filename: m ? decodeURIComponent(m[1].trim()) : 'export.zip' });
      };
      x.onerror = x.ontimeout = () => reject(new Error('réseau'));
      x.send();
    });
  }

  // Pilote l'instance XHR de la page jusqu'à l'état « terminé » avec les octets fournis.
  function completer(xhr, u8, url, filename) {
    const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    const rt = xhr.responseType;
    const def = (p, v) => {
      try {
        Object.defineProperty(xhr, p, { configurable: true, get: () => v });
      } catch (e) {}
    };
    def('readyState', 4);
    def('status', 200);
    def('statusText', 'OK');
    def('responseURL', url);
    const cd = 'attachment; filename="' + filename + '"';
    const headers = 'content-type: application/octet-stream\r\ncontent-disposition: ' + cd + '\r\n';
    xhr.getAllResponseHeaders = () => headers;
    xhr.getResponseHeader = (n) => {
      n = String(n).toLowerCase();
      if (n === 'content-type') return 'application/octet-stream';
      if (n === 'content-disposition') return cd;
      return null;
    };
    const body = rt === 'blob' ? new Blob([ab], { type: 'application/octet-stream' }) : rt === 'text' || rt === '' ? latin1.decode(u8) : ab;
    def('response', body);
    if (rt === '' || rt === 'text') def('responseText', latin1.decode(u8));
    const emit = (type, progress) => {
      let ev;
      try {
        ev = new ProgressEvent(type, { lengthComputable: true, loaded: ab.byteLength, total: ab.byteLength });
      } catch (e) {
        ev = new Event(type);
      }
      try {
        xhr.dispatchEvent(ev);
      } catch (e) {}
    };
    emit('readystatechange');
    emit('load', true);
    emit('loadend', true);
  }

  // --------------------------------------------------------------------------
  // Jeton + entreprise courante
  // --------------------------------------------------------------------------
  function token() {
    try {
      const s = JSON.parse(sessionStorage.getItem('0-meg-front') || 'null');
      const t = s && (s.authzData || (s.authnResult && s.authnResult.access_token));
      if (t) return 'Bearer ' + t;
    } catch (e) {}
    return headerTok;
  }
  function entreprise() {
    const m = performance
      .getEntriesByType('resource')
      .map((e) => e.name)
      .join(' ')
      .match(/\/(?:ec|ac|portail|referentiel)\/rest\/entreprises\/([A-Z0-9]+___)/i);
    return m ? m[1] : null;
  }
  function getJson(path, ent) {
    return new Promise((resolve, reject) => {
      const tok = token();
      if (!tok || !ent) return reject(new Error('Session MEG non détectée (rechargez la page).'));
      const x = new XMLHttpRequest();
      x.__bypass = true;
      x.open('GET', API + path);
      x.withCredentials = true;
      origSetHeader.call(x, 'Authorization', tok);
      origSetHeader.call(x, 'X-IdEntreprise', ent);
      origSetHeader.call(x, 'Accept', 'application/json');
      x.timeout = 20000;
      x.onload = () => {
        if (x.status !== 200) return reject(new Error('HTTP ' + x.status + ' ' + path.split('?')[0]));
        try {
          resolve(JSON.parse(x.responseText));
        } catch (e) {
          reject(new Error('réponse illisible'));
        }
      };
      x.onerror = x.ontimeout = () => reject(new Error('réseau'));
      x.send();
    });
  }

  // ACxxxxxx -> numeroFacture (achats du dossier), avec cache court.
  let cacheMap = null;
  let cacheAt = 0;
  async function mapAchats() {
    if (cacheMap && Date.now() - cacheAt < 300000) return cacheMap;
    const ent = entreprise();
    const map = new Map();
    for (let page = 0; page < 400; page++) {
      const r = await getJson(`/ac/rest/achats-simplifies?page=${page}&size=50&sort=dateAjout,desc`, ent);
      for (const a of (r && r.data) || []) {
        const code = (a.numeroComptableAchat || '').trim().toUpperCase();
        const fac = (a.numeroFacture || '').trim();
        if (code && fac && !map.has(code)) map.set(code, fac);
      }
      if (!r || page + 1 >= (r.totalPages || 1)) break;
    }
    cacheMap = map;
    cacheAt = Date.now();
    return map;
  }

  // Repli FEC : ACxxxxxx -> n° facture (texte d'EcritureLib après le nom du fournisseur).
  function mapDepuisFEC(texte) {
    const map = new Map();
    const lignes = texte.split(/\r?\n/).filter((l) => l.length);
    if (!lignes.length) return map;
    const hdr = lignes[0].split('\t').map((h) => h.trim().toUpperCase());
    const ix = (n) => hdr.indexOf(n);
    const iPR = ix('PIECEREF'),
      iLIB = ix('ECRITURELIB'),
      iAUX = ix('COMPAUXLIB'),
      iCPT = ix('COMPTELIB');
    if (iPR < 0 || iLIB < 0) return map;
    for (let i = 1; i < lignes.length; i++) {
      const c = lignes[i].split('\t');
      const pr = (c[iPR] || '').trim().toUpperCase();
      const lib = (c[iLIB] || '').trim();
      const base = ((iAUX >= 0 && c[iAUX]) || (iCPT >= 0 && c[iCPT]) || '').trim();
      const fac = base && lib.startsWith(base) ? lib.slice(base.length).trim() : lib;
      if (pr && fac && !map.has(pr)) map.set(pr, fac);
    }
    return map;
  }

  // --------------------------------------------------------------------------
  // ZIP : lecture (store + deflate-raw) et écriture (store)
  // --------------------------------------------------------------------------
  const CRC = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return (u8) => {
      let c = 0xffffffff;
      for (let i = 0; i < u8.length; i++) c = t[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
  })();

  async function inflateRaw(bytes) {
    const ds = new DecompressionStream('deflate-raw');
    const buf = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
    return new Uint8Array(buf);
  }

  async function unzip(u8) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let eocd = -1;
    for (let i = u8.length - 22; i >= 0 && i >= u8.length - 22 - 65536; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('ZIP illisible');
    const nEnt = dv.getUint16(eocd + 10, true);
    let off = dv.getUint32(eocd + 16, true);
    const td = new TextDecoder('utf-8');
    const files = [];
    for (let e = 0; e < nEnt; e++) {
      if (dv.getUint32(off, true) !== 0x02014b50) break;
      const method = dv.getUint16(off + 10, true);
      const compSize = dv.getUint32(off + 20, true);
      const nameLen = dv.getUint16(off + 28, true);
      const extraLen = dv.getUint16(off + 30, true);
      const commLen = dv.getUint16(off + 32, true);
      const lho = dv.getUint32(off + 42, true);
      const name = td.decode(u8.subarray(off + 46, off + 46 + nameLen));
      const lNameLen = dv.getUint16(lho + 26, true);
      const lExtraLen = dv.getUint16(lho + 28, true);
      const dataStart = lho + 30 + lNameLen + lExtraLen;
      const comp = u8.subarray(dataStart, dataStart + compSize);
      let data;
      if (method === 0) data = comp.slice();
      else if (method === 8) data = await inflateRaw(comp);
      else throw new Error('compression ' + method + ' non gérée');
      files.push({ name, data });
      off += 46 + nameLen + extraLen + commLen;
    }
    return files;
  }

  function concat(arrs) {
    let n = 0;
    for (const a of arrs) n += a.length;
    const out = new Uint8Array(n);
    let p = 0;
    for (const a of arrs) {
      out.set(a, p);
      p += a.length;
    }
    return out;
  }

  function zipStore(files) {
    const enc = new TextEncoder();
    const chunks = [];
    const central = [];
    let offset = 0;
    const u16 = (n) => new Uint8Array([n & 255, (n >> 8) & 255]);
    const u32 = (n) => new Uint8Array([n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255]);
    for (const f of files) {
      const nameB = enc.encode(f.name);
      const crc = CRC(f.data);
      const sz = f.data.length;
      const localBytes = concat([u32(0x04034b50), u16(20), u16(0), u16(0), u16(0), u16(0), u32(crc), u32(sz), u32(sz), u16(nameB.length), u16(0), nameB, f.data]);
      chunks.push(localBytes);
      central.push(concat([u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(0), u16(0), u32(crc), u32(sz), u32(sz), u16(nameB.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), nameB]));
      offset += localBytes.length;
    }
    const centralBytes = concat(central);
    const eocd = concat([u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length), u32(centralBytes.length), u32(offset), u16(0)]);
    return concat([concat(chunks), centralBytes, eocd]);
  }

  const latin1 = {
    decode: (u8) => {
      let s = '';
      for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
      return s;
    },
    encode: (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff),
  };

  // --------------------------------------------------------------------------
  // Détection + correction de l'ASCII
  // --------------------------------------------------------------------------
  // Un ASCII Quadra : enregistrements « M » à largeur fixe (>= 240), sans tabulation.
  function estAsciiQuadra(ascii) {
    const l = ascii.split(/\r?\n/).find((x) => x.length);
    return !!l && l[0] === 'M' && l.length >= 240 && l.indexOf('\t') === -1;
  }

  function corrigerAscii(ascii, map) {
    const crlf = ascii.includes('\r\n');
    let corrigees = 0;
    const manques = new Set();
    const sorties = ascii.split('\n').map((brute) => {
      const l = brute.replace(/\r$/, '');
      const fin = crlf && brute.endsWith('\r') ? '\r' : '';
      if (l.length < CHAMP + 1 || l[0] !== 'M') return l + fin;
      const code = l.slice(CLE_DEB, CLE_FIN).trim().toUpperCase();
      if (!code) return l + fin;
      const fac = map.get(code);
      if (!fac) {
        if (/^AC\d/i.test(code)) manques.add(code);
        return l + fin;
      }
      const champ = fac.slice(0, LARG).padEnd(LARG, ' ');
      let l2 = l.slice(0, CHAMP) + champ + l.slice(CHAMP + LARG);
      l2 = l2.length > l.length ? l2.slice(0, l.length) : l2.padEnd(l.length, ' ');
      corrigees++;
      return l2 + fin;
    });
    return { texte: sorties.join('\n'), corrigees, manques: [...manques] };
  }

  // Corrige un paquet (ZIP ou ASCII brut). `fecTexte` facultatif pour le repli.
  async function corrigerPaquet(u8, fecTexte) {
    const estZip = u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04;
    let fichiers = null;
    let asciiNom = null;
    let ascii;
    if (estZip) {
      fichiers = await unzip(u8);
      const cand = fichiers.filter((f) => /\.txt$/i.test(f.name));
      const q = cand.find((f) => estAsciiQuadra(latin1.decode(f.data)));
      if (!q) return { estQuadra: false, corrigees: 0, manques: [], bytes: u8 };
      asciiNom = q.name;
      ascii = latin1.decode(q.data);
    } else {
      ascii = latin1.decode(u8);
      if (!estAsciiQuadra(ascii)) return { estQuadra: false, corrigees: 0, manques: [], bytes: u8 };
    }
    let map = new Map();
    try {
      map = await mapAchats();
    } catch (e) {
      if (!fecTexte) throw e;
    }
    if (fecTexte) {
      const mf = mapDepuisFEC(fecTexte);
      for (const [k, v] of mf) if (!map.has(k)) map.set(k, v);
    }
    if (!map.size) throw new Error('aucune correspondance n° comptable → n° facture');
    const res = corrigerAscii(ascii, map);
    let bytes = u8;
    if (res.corrigees > 0) {
      bytes = estZip ? zipStore(fichiers.map((f) => (f.name === asciiNom ? { name: f.name, data: latin1.encode(res.texte) } : f))) : latin1.encode(res.texte);
    }
    return { estQuadra: true, corrigees: res.corrigees, manques: res.manques, bytes };
  }

  function telecharger(nom, u8, type) {
    const url = URL.createObjectURL(new Blob([u8], { type: type || 'application/octet-stream' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = nom;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      a.remove();
    }, 2000);
  }

  // --------------------------------------------------------------------------
  // Petites notifications
  // --------------------------------------------------------------------------
  function toast(texte, kind) {
    const bg = kind === 'warn' ? '#b45309' : kind === 'err' ? '#b91c1c' : '#047857';
    const t = el('div', 'position:fixed;left:18px;bottom:18px;z-index:2147483646;max-width:440px;background:' + bg + ';color:#fff;padding:11px 15px;border-radius:8px;font:500 13px/1.4 system-ui,Segoe UI,Arial;box-shadow:0 8px 24px rgba(0,0,0,.3)', texte);
    document.body.appendChild(t);
    setTimeout(() => {
      t.style.transition = 'opacity .4s';
      t.style.opacity = '0';
      setTimeout(() => t.remove(), 400);
    }, 6000);
  }

  // --------------------------------------------------------------------------
  // Interface (correction manuelle d'un fichier)
  // --------------------------------------------------------------------------
  function el(tag, css, text) {
    const e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (text != null) e.textContent = text;
    return e;
  }

  let modal = null;
  function ouvrir() {
    if (modal) {
      modal.style.display = 'flex';
      return;
    }
    modal = el('div', 'position:fixed;inset:0;z-index:2147483645;background:rgba(15,23,42,.45);display:flex;align-items:center;justify-content:center;font:13px/1.45 system-ui,Segoe UI,Arial');
    const box = el('div', 'background:#fff;border-radius:10px;width:min(640px,94vw);max-height:88vh;display:flex;flex-direction:column;box-shadow:0 18px 50px rgba(0,0,0,.35)');
    const head = el('div', 'display:flex;align-items:center;gap:10px;background:#5b45f5;color:#fff;padding:12px 16px;border-radius:10px 10px 0 0;font-weight:600;font-size:15px');
    head.append(el('span', 'flex:1', 'Corriger un export Quadra déjà enregistré'));
    const x = el('button', 'background:none;border:0;color:#fff;font:700 16px system-ui;cursor:pointer', '✕');
    x.onclick = () => (modal.style.display = 'none');
    head.append(x);
    const body = el('div', 'padding:16px;overflow:auto');
    body.innerHTML =
      '<p style="margin:0 0 10px;color:#374151">En principe, il suffit de cliquer sur « Télécharger les fichiers » : les exports Quadra sont corrigés automatiquement. Cet outil sert à corriger un ZIP/ASCII Quadra déjà enregistré sur le poste. Les PDF ne sont pas modifiés.</p>';
    const champ = (labelTxt, accept) => {
      const wrap = el('label', 'display:block;margin:10px 0;font-weight:600;color:#1f2430');
      wrap.append(el('div', 'margin-bottom:4px', labelTxt));
      const inp = el('input', 'display:block;font:inherit');
      inp.type = 'file';
      inp.accept = accept;
      wrap.append(inp);
      body.append(wrap);
      return inp;
    };
    const inQuadra = champ('Export Quadra (.zip ou .txt) — requis', '.zip,.txt');
    const inFec = champ('FEC (facultatif, utilisé seulement si un n° manque dans MEG)', '.txt,.zip');
    const btn = el('button', 'background:#5b45f5;color:#fff;border:0;border-radius:8px;padding:10px 18px;font:600 14px system-ui;cursor:pointer;margin-top:6px', 'Corriger et télécharger');
    body.append(btn);
    const log = el('div', 'margin-top:12px;font-size:12px;color:#374151;white-space:pre-wrap');
    body.append(log);
    btn.onclick = () => traiterManuel(inQuadra.files[0], inFec.files[0], btn, log);
    box.append(head, body);
    modal.append(box);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.style.display = 'none';
    });
    document.body.appendChild(modal);
  }

  function logLine(log, texte, kind) {
    const color = { ok: '#047857', err: '#b91c1c', warn: '#b45309' }[kind] || '#374151';
    log.appendChild(el('div', `padding:2px 0;color:${color}`, texte));
  }

  async function lireFec(f) {
    if (!f) return undefined;
    const u8 = new Uint8Array(await f.arrayBuffer());
    if (u8[0] === 0x50 && u8[1] === 0x4b) {
      const fz = await unzip(u8);
      const t = fz.find((x) => /\.txt$/i.test(x.name));
      return t ? latin1.decode(t.data) : '';
    }
    return latin1.decode(u8);
  }

  async function traiterManuel(fichier, fecFichier, btn, log) {
    if (!fichier) {
      logLine(log, 'Choisissez d\'abord l\'export Quadra.', 'warn');
      return;
    }
    btn.disabled = true;
    const t0 = btn.textContent;
    btn.textContent = 'Traitement…';
    log.replaceChildren();
    try {
      const u8 = new Uint8Array(await fichier.arrayBuffer());
      const fec = await lireFec(fecFichier);
      const r = await corrigerPaquet(u8, fec);
      if (!r.estQuadra) {
        logLine(log, 'Ce fichier n\'est pas un export Quadra (aucune ligne « M » à largeur fixe). Rien à corriger.', 'warn');
        return;
      }
      logLine(log, `${r.corrigees} ligne(s) corrigée(s).`, 'ok');
      if (r.manques.length) logLine(log, `${r.manques.length} pièce(s) sans n° de facture : ${r.manques.join(', ')} (inchangées).`, 'warn');
      const estZip = u8[0] === 0x50 && u8[1] === 0x4b;
      const base = (fichier.name || 'export').replace(/\.(zip|txt)$/i, '');
      if (estZip) {
        telecharger(base + '_corrige.zip', r.bytes, 'application/zip');
        logLine(log, `Téléchargé : ${base}_corrige.zip (PDF inchangés).`, 'ok');
      } else {
        telecharger(base + '_corrige.txt', r.bytes, 'text/plain');
        logLine(log, `Téléchargé : ${base}_corrige.txt`, 'ok');
      }
    } catch (e) {
      logLine(log, 'Erreur : ' + (e.message || e), 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = t0;
    }
  }

  function ensureLauncher() {
    if (document.getElementById(LAUNCH_ID)) return;
    const b = el(
      'button',
      'position:fixed;right:18px;bottom:18px;z-index:2147483630;background:#5b45f5;color:#fff;border:0;border-radius:24px;' +
        'padding:9px 15px;font:600 13px system-ui,Segoe UI,Arial;cursor:pointer;box-shadow:0 8px 24px rgba(91,69,245,.4);opacity:.85',
      'Corriger un export Quadra (fichier)'
    );
    b.id = LAUNCH_ID;
    b.type = 'button';
    b.title = 'Corriger un ZIP/ASCII Quadra déjà enregistré (le clic sur « Télécharger les fichiers » corrige déjà automatiquement)';
    b.onclick = ouvrir;
    document.body.appendChild(b);
  }

  function demarrer() {
    ensureLauncher();
    new MutationObserver(() => ensureLauncher()).observe(document.body, { childList: true, subtree: true });
    // préchauffe la correspondance n° comptable → n° facture
    mapAchats().catch(() => {});
  }

  if (document.body) (window.ATM && ATM.onReady ? ATM.onReady : (f) => f())(demarrer);
  else document.addEventListener('DOMContentLoaded', () => (window.ATM && ATM.onReady ? ATM.onReady : (f) => f())(demarrer));
})();
