// ==UserScript==
// @name         Export Quadra : n° de facture dans la colonne Pièce
// @namespace    https://nicolas.chassard/meg
// @version      1.0.0
// @description  v1.0.0 (2026-12-01) : sur la page Export comptable de MEG, corrige un export Quadra (ASCII) en plaçant le
//               n° de facture (au lieu du n° comptable ACxxxxxx) dans le champ de référence de fin de ligne. Le n° de
//               facture est lu dans MEG (numeroFacture par n° comptable) ; repli sur le FEC fourni. Les PDF ne changent pas.
// @author       Nicolas
// @match        https://mon-expert-en-gestion.fr/ec/*
// @run-at       document-idle
// @noframes
// ==/UserScript==

// CHANGELOG
// 1.0.0 (2026-12-01) — première version. Champ réécrit : positions 232..251 (20 caractères), clé = N° pièce (pos. 149,
//                      10 car.). Résolution ACxxxxxx -> numeroFacture via /ac/rest/achats-simplifies (toutes pages),
//                      repli sur EcritureLib du FEC (texte après le nom du fournisseur). Lecture/écriture ZIP en local
//                      (DecompressionStream deflate-raw + archive « stockée »), aucun PDF modifié.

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

  // --------------------------------------------------------------------------
  // Jeton + entreprise courante
  // --------------------------------------------------------------------------
  let headerTok = null;
  const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    if (String(k).toLowerCase() === 'authorization' && /^Bearer /.test(v) && !this.__atm) headerTok = v;
    return origSetHeader.apply(this, arguments);
  };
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
      if (!tok || !ent) return reject(new Error('Session MEG non détectée : rechargez la page (F5).'));
      const x = new XMLHttpRequest();
      x.__atm = true;
      x.open('GET', API + path);
      x.withCredentials = true;
      origSetHeader.call(x, 'Authorization', tok);
      origSetHeader.call(x, 'X-IdEntreprise', ent);
      origSetHeader.call(x, 'Accept', 'application/json');
      x.timeout = 20000;
      x.onload = () => {
        if (x.status !== 200) return reject(new Error('HTTP ' + x.status + ' sur ' + path.split('?')[0]));
        try {
          resolve(JSON.parse(x.responseText));
        } catch (e) {
          reject(new Error('Réponse illisible'));
        }
      };
      x.onerror = x.ontimeout = () => reject(new Error('Erreur réseau sur ' + path.split('?')[0]));
      x.send();
    });
  }

  // ACxxxxxx -> numeroFacture, depuis les achats du dossier courant.
  async function mapDepuisMeg(ent) {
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
    return map;
  }

  // ACxxxxxx -> numeroFacture, repli depuis le FEC (texte après le nom du fournisseur dans EcritureLib).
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
    // End Of Central Directory
    let eocd = -1;
    for (let i = u8.length - 22; i >= 0 && i >= u8.length - 22 - 65536; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('archive ZIP illisible (fin introuvable)');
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
      const nameBytes = u8.subarray(off + 46, off + 46 + nameLen);
      const name = td.decode(nameBytes);
      // local header → data
      const lNameLen = dv.getUint16(lho + 26, true);
      const lExtraLen = dv.getUint16(lho + 28, true);
      const dataStart = lho + 30 + lNameLen + lExtraLen;
      const comp = u8.subarray(dataStart, dataStart + compSize);
      let data;
      if (method === 0) data = comp.slice();
      else if (method === 8) data = await inflateRaw(comp);
      else throw new Error('compression ZIP non gérée (' + method + ') pour ' + name);
      files.push({ name, data });
      off += 46 + nameLen + extraLen + commLen;
    }
    return files;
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
      const local = [];
      local.push(u32(0x04034b50), u16(20), u16(0), u16(0), u16(0), u16(0), u32(crc), u32(sz), u32(sz), u16(nameB.length), u16(0), nameB, f.data);
      const localBytes = concat(local);
      chunks.push(localBytes);
      const cen = [];
      cen.push(u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(0), u16(0), u32(crc), u32(sz), u32(sz), u16(nameB.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), nameB);
      central.push(concat(cen));
      offset += localBytes.length;
    }
    const centralBytes = concat(central);
    const eocd = concat([u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length), u32(centralBytes.length), u32(offset), u16(0)]);
    return concat([concat(chunks), centralBytes, eocd]);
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

  const latin1 = {
    decode: (u8) => {
      let s = '';
      for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
      return s;
    },
    encode: (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff),
  };

  // --------------------------------------------------------------------------
  // Correction de l'ASCII
  // --------------------------------------------------------------------------
  function corrigerAscii(ascii, map) {
    const crlf = ascii.includes('\r\n');
    let corrigees = 0;
    const manques = new Set();
    const sorties = ascii.split('\n').map((brute) => {
      const l = brute.replace(/\r$/, '');
      const fin = crlf && brute.endsWith('\r') ? '\r' : '';
      if (l.length < CHAMP + 1) return l + fin;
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
  // Interface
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
    modal = el('div', 'position:fixed;inset:0;z-index:2147483640;background:rgba(15,23,42,.45);display:flex;align-items:center;justify-content:center;font:13px/1.45 system-ui,Segoe UI,Arial');
    const box = el('div', 'background:#fff;border-radius:10px;width:min(640px,94vw);max-height:88vh;display:flex;flex-direction:column;box-shadow:0 18px 50px rgba(0,0,0,.35)');
    const head = el('div', 'display:flex;align-items:center;gap:10px;background:#5b45f5;color:#fff;padding:12px 16px;border-radius:10px 10px 0 0;font-weight:600;font-size:15px');
    head.append(el('span', 'flex:1', 'Export Quadra — n° de facture dans la colonne Pièce'));
    const x = el('button', 'background:none;border:0;color:#fff;font:700 16px system-ui;cursor:pointer', '✕');
    x.onclick = () => (modal.style.display = 'none');
    head.append(x);
    const body = el('div', 'padding:16px;overflow:auto');
    body.innerHTML =
      '<p style="margin:0 0 10px;color:#374151">Sélectionnez l\'export Quadra produit par MEG (le ZIP, ou directement le fichier ASCII). Le n° de facture remplacera le n° comptable (ACxxxxxx) dans le champ de référence de fin de ligne. Les PDF ne sont pas modifiés.</p>';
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
    const inQuadra = champ('Export Quadra de MEG (.zip ou .txt) — requis', '.zip,.txt');
    const inFec = champ('FEC (facultatif, utilisé seulement si un n° manque dans MEG)', '.txt,.zip');
    const btn = el('button', 'background:#5b45f5;color:#fff;border:0;border-radius:8px;padding:10px 18px;font:600 14px system-ui;cursor:pointer;margin-top:6px', 'Corriger et télécharger');
    body.append(btn);
    const log = el('div', 'margin-top:12px;font-size:12px;color:#374151;white-space:pre-wrap');
    body.append(log);
    btn.onclick = () => traiter(inQuadra.files[0], inFec.files[0], btn, log);
    box.append(head, body);
    modal.append(box);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.style.display = 'none';
    });
    document.body.appendChild(modal);
  }

  function logLine(log, texte, kind) {
    const color = { ok: '#047857', err: '#b91c1c', warn: '#b45309' }[kind] || '#374151';
    const d = el('div', `padding:2px 0;color:${color}`, texte);
    log.appendChild(d);
  }

  async function traiter(fichier, fecFichier, btn, log) {
    if (!fichier) {
      logLine(log, 'Choisissez d\'abord l\'export Quadra.', 'warn');
      return;
    }
    btn.disabled = true;
    const btnTxt = btn.textContent;
    btn.textContent = 'Traitement…';
    log.replaceChildren();
    try {
      const u8 = new Uint8Array(await fichier.arrayBuffer());
      const estZip = u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04;
      let fichiers = null; // entrées du zip
      let asciiNom, ascii;
      if (estZip) {
        fichiers = await unzip(u8);
        const txt = fichiers.find((f) => /\.txt$/i.test(f.name) && !/\.pdf$/i.test(f.name));
        if (!txt) throw new Error('aucun fichier .txt (ASCII) trouvé dans le ZIP.');
        asciiNom = txt.name;
        ascii = latin1.decode(txt.data);
      } else {
        asciiNom = fichier.name;
        ascii = latin1.decode(u8);
      }
      logLine(log, `ASCII lu : ${asciiNom} (${ascii.split(/\r?\n/).filter((l) => l).length} ligne(s)).`);

      // Résolution des n° de facture : MEG d'abord.
      let map = new Map();
      try {
        map = await mapDepuisMeg(entreprise());
        logLine(log, `MEG : ${map.size} correspondance(s) n° comptable → n° facture.`, 'ok');
      } catch (e) {
        logLine(log, 'MEG indisponible (' + (e.message || e) + ').', 'warn');
      }
      // Repli FEC pour les codes manquants.
      if (fecFichier) {
        const fu8 = new Uint8Array(await fecFichier.arrayBuffer());
        let fecTxt;
        if (fu8[0] === 0x50 && fu8[1] === 0x4b) {
          const fz = await unzip(fu8);
          const t = fz.find((f) => /\.txt$/i.test(f.name));
          fecTxt = t ? latin1.decode(t.data) : '';
        } else fecTxt = latin1.decode(fu8);
        const mf = mapDepuisFEC(fecTxt);
        let ajout = 0;
        for (const [k, v] of mf) if (!map.has(k)) {
          map.set(k, v);
          ajout++;
        }
        logLine(log, `FEC : ${mf.size} correspondance(s) lues, ${ajout} ajoutée(s) en complément.`, 'ok');
      }
      if (!map.size) throw new Error('aucune correspondance n° comptable → n° facture (ni MEG ni FEC).');

      const res = corrigerAscii(ascii, map);
      logLine(log, `${res.corrigees} ligne(s) corrigée(s).`, 'ok');
      if (res.manques.length) logLine(log, `${res.manques.length} pièce(s) sans n° de facture trouvé : ${res.manques.join(', ')} (laissées inchangées).`, 'warn');

      // Sortie
      const base = (fichier.name || 'export').replace(/\.(zip|txt)$/i, '');
      if (estZip) {
        const sortie = fichiers.map((f) => (f.name === asciiNom ? { name: f.name, data: latin1.encode(res.texte) } : f));
        telecharger(base + '_corrige.zip', zipStore(sortie), 'application/zip');
        logLine(log, `Téléchargé : ${base}_corrige.zip (ASCII corrigé + PDF inchangés).`, 'ok');
      } else {
        telecharger(base + '_corrige.txt', latin1.encode(res.texte), 'text/plain');
        logLine(log, `Téléchargé : ${base}_corrige.txt`, 'ok');
      }
    } catch (e) {
      logLine(log, 'Erreur : ' + (e.message || e), 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = btnTxt;
    }
  }

  function ensureLauncher() {
    if (document.getElementById(LAUNCH_ID)) return;
    const b = el(
      'button',
      'position:fixed;right:18px;bottom:18px;z-index:2147483630;background:#5b45f5;color:#fff;border:0;border-radius:24px;' +
        'padding:11px 18px;font:600 14px system-ui,Segoe UI,Arial;cursor:pointer;box-shadow:0 8px 24px rgba(91,69,245,.4)',
      '🔄 Corriger export Quadra'
    );
    b.id = LAUNCH_ID;
    b.type = 'button';
    b.title = 'Placer le n° de facture dans la colonne Pièce d\'un export Quadra';
    b.onclick = ouvrir;
    document.body.appendChild(b);
  }

  (window.ATM && ATM.onReady ? ATM.onReady : (f) => f())(() => {
    ensureLauncher();
    new MutationObserver(() => ensureLauncher()).observe(document.body, { childList: true, subtree: true });
  });
})();
