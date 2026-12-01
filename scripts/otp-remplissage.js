// ==UserScript==
// @name         Remplissage du code de sécurité MEG (OTP)
// @namespace    https://nicolas.chassard/meg
// @version      1.1.0
// @description  v1.1.0 (2026-12-01) : sur la page de connexion RCA/MEG, remplit automatiquement le code de sécurité à
//               6 chiffres à partir de la clé secrète enregistrée dans l'extension, et coche « se souvenir de cet
//               appareil ». Ciblage resserré : ne remplit plus que le vrai champ de code de sécurité (plus jamais un
//               code postal, un n° de compte, un téléphone…). Nécessite l'extension ≥ 2.1.0 et une clé saisie dans la
//               fenêtre de l'extension.
// @author       Nicolas
// @match        https://connect.monespace.rca.fr/*
// @run-at       document-idle
// @noframes
// ==/UserScript==

// CHANGELOG
// 1.1.0 (2026-12-01) — correction : l'ancienne heuristique acceptait tout champ dont le libellé contenait « code »
//                      (code postal…) ou tout champ numérique court, et pouvait donc se coller dans le paramétrage d'un
//                      compte. Désormais : liste d'exclusion (postal, compte, comptable, téléphone, IBAN, adresse…),
//                      et remplissage réservé à un champ clairement « code de sécurité / vérification / authentification »
//                      — ou, à défaut, à un champ numérique court uniquement si la page est bien un écran
//                      d'authentification.
// 1.0.0 (2026-11-25) — première version. Le secret n'est jamais dans la page : l'extension (service worker) renvoie
//                      seulement les 6 chiffres via ATM.call('otp-code'). Ne valide pas le formulaire : l'utilisateur
//                      clique lui-même (réglage otpAutoSubmit pour valider automatiquement, désactivé par défaut).

(function () {
  'use strict';
  if (window.__atmOtp) return;
  window.__atmOtp = true;

  const TOAST_ID = 'atm-otp-toast';
  let lastFilled = ''; // dernier code que NOUS avons écrit (pour ne pas écraser la saisie de l'utilisateur)

  // Champs à ne JAMAIS remplir (même s'ils contiennent « code », ex. « code postal »).
  const RE_EXCLU = /postal|comptab|\bcompte\b|\bclient\b|iban|\brib\b|\bbic\b|\btva\b|siret|siren|t[eé]l[eé]phone|\btel\b|portable|mobile|adresse|\bville\b|\bpays\b|montant|\bprix\b|quantit|\bcp\b|\bnic\b|num[eé]ro\s*(de\s*)?(compte|client|dossier|siret)/i;
  // Signaux « code de sécurité » forts et moyens.
  const RE_FORT = /one-time-code|(^|[^a-z])otp([^a-z]|$)|totp|\bmfa\b|\b2fa\b/i;
  const RE_MOYEN = /code.{0,14}(s[eé]curit|v[eé]rificat|authentif|usage\s*unique|[àa]\s*usage|re[çc]u|sms)|(s[eé]curit|v[eé]rificat|authentif).{0,14}code|double\s*authentif|authentification\s*(forte|[àa]\s*deux)/i;

  // La page est-elle bien un écran d'authentification/code de sécurité ?
  function pageOtpContexte() {
    const txt = ((document.body && document.body.innerText) || '').slice(0, 20000).toLowerCase();
    return /code de s[eé]curit|code de v[eé]rification|code d.authentification|authentification\s*([àa]\s*deux|forte)|double authentification|code re[çc]u|envoy[eé]\s*par\s*(sms|e-?mail|courriel)|code\s*[àa]\s*usage\s*unique/.test(txt);
  }

  function libelle(i) {
    try {
      return (
        (i.labels && i.labels[0] && i.labels[0].textContent) ||
        (i.closest('label') && i.closest('label').textContent) ||
        (i.id && (document.querySelector(`label[for="${CSS.escape(i.id)}"]`) || {}).textContent) ||
        ''
      );
    } catch (e) {
      return '';
    }
  }

  // Champ de saisie du code à 6 chiffres. Ciblage prudent : on exclut d'abord, puis on n'accepte qu'un vrai champ
  // de code, ou un champ numérique court si la page est manifestement un écran d'authentification.
  function champOtp() {
    const ctx = pageOtpContexte();
    let faible = null;
    for (const i of document.querySelectorAll('input')) {
      const t = (i.type || 'text').toLowerCase();
      if (['hidden', 'password', 'checkbox', 'radio', 'submit', 'button', 'email', 'url', 'date', 'file', 'color', 'range'].includes(t)) continue;
      if (i.disabled || i.readOnly || i.offsetParent === null) continue;
      const ml = parseInt(i.getAttribute('maxlength') || '0', 10);
      if (ml === 1) continue; // « une case par chiffre » : non géré, on laisse l'utilisateur
      const sign = `${i.name} ${i.id} ${i.getAttribute('autocomplete') || ''} ${i.getAttribute('aria-label') || ''} ${i.placeholder || ''} ${libelle(i)}`.toLowerCase();
      if (RE_EXCLU.test(sign)) continue; // jamais : code postal, compte, téléphone…
      if (RE_FORT.test(sign) || RE_MOYEN.test(sign)) return i; // vrai champ de code de sécurité
      const numerique = i.inputMode === 'numeric' || t === 'tel' || t === 'number';
      if (ctx && numerique && ml >= 4 && ml <= 8 && !faible) faible = i; // sinon, seulement en contexte d'authentification
    }
    return faible;
  }

  function caseSouvenir() {
    for (const cb of document.querySelectorAll('input[type=checkbox]')) {
      if (cb.disabled || cb.offsetParent === null) continue;
      const lab =
        (cb.labels && cb.labels[0] && cb.labels[0].textContent) ||
        (cb.closest('label') && cb.closest('label').textContent) ||
        (cb.id && (document.querySelector(`label[for="${cb.id}"]`) || {}).textContent) ||
        cb.getAttribute('aria-label') ||
        '';
      if (/souvenir|confiance|cet appareil|ce navigateur|\bjours\b|remember|trust this/i.test(lab)) return cb;
    }
    return null;
  }

  function setValue(input, value) {
    const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function el(tag, css, text) {
    const e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (text != null) e.textContent = text;
    return e;
  }

  function toast(message, withButton) {
    let t = document.getElementById(TOAST_ID);
    if (!t) {
      t = el('div', 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;display:flex;gap:10px;align-items:center;' +
        'background:#5b45f5;color:#fff;padding:10px 14px;border-radius:8px;font:13px/1.4 system-ui,Segoe UI,Arial;box-shadow:0 6px 20px rgba(0,0,0,.3)');
      t.id = TOAST_ID;
      document.body.appendChild(t);
    }
    t.replaceChildren(el('span', 'flex:1', message));
    if (withButton) {
      const b = el('button', 'background:#fff;color:#5b45f5;border:0;border-radius:6px;padding:5px 10px;font:600 13px system-ui;cursor:pointer', 'Remplir le code');
      b.onclick = () => remplir(true);
      t.appendChild(b);
    }
    clearTimeout(t.__timer);
    t.__timer = setTimeout(() => t.remove(), 12000);
  }

  let enCours = false;
  async function remplir(forcer) {
    if (enCours) return;
    const input = champOtp();
    if (!input) return;
    // Ne pas écraser ce que l'utilisateur a tapé lui-même.
    if (!forcer && input.value && input.value !== lastFilled) return;
    if (!forcer && input.value === lastFilled && lastFilled) return;
    enCours = true;
    try {
      const r = await ATM.call('otp-code');
      if (!r || !r.hasSecret) {
        toast('Atelier MEG : aucun code de sécurité enregistré (cliquez sur l\'icône de l\'extension pour le configurer).');
        return;
      }
      setValue(input, r.code);
      lastFilled = r.code;
      try { input.focus(); } catch (e) {}
      const cb = caseSouvenir();
      if (cb && !cb.checked) {
        cb.click();
      }
      const autoSubmit = ATM.settings && ATM.settings.otpAutoSubmit;
      if (autoSubmit) {
        const form = input.closest('form');
        const btn = form && (form.querySelector('button[type=submit],input[type=submit]') ||
          [...form.querySelectorAll('button')].find((b) => /valider|connexion|continuer|vérifier|verifier/i.test(b.textContent)));
        if (btn) setTimeout(() => btn.click(), 150);
      }
      toast(`Atelier MEG : code rempli${cb ? ' · appareil mémorisé' : ''}. Vérifiez puis validez.`, true);
    } catch (e) {
      toast('Atelier MEG : code non rempli (' + (e.message || e) + ').', true);
    } finally {
      enCours = false;
    }
  }

  ATM.onReady(() => {
    let t = null;
    const planifier = () => {
      clearTimeout(t);
      t = setTimeout(() => remplir(false), 200);
    };
    new MutationObserver(planifier).observe(document.documentElement, { childList: true, subtree: true });
    planifier();
  });
})();
