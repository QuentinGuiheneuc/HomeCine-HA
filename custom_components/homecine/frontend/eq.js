/**
 * Rubrique Égaliseur, reprise de FrontHome (page EQ) : bandes et effets, par canal.
 * Les bandes partent avec « Enregistrer » ; les effets s'appliquent tout de suite.
 */

const TYPES = { // code du serveur → [nom, filtre du navigateur]
  0: ["Cloche", "peaking"], 5: ["Plateau grave", "lowshelf"], 6: ["Plateau aigu", "highshelf"],
  4: ["Passe-haut", "highpass"], 3: ["Passe-bas", "lowpass"],
  7: ["Plage gain"], 2: ["Passe-bande"], // sans filtre équivalent : voir gainPlage
};
const AJOUTS = { 0: [1000, 0], 5: [80, 1.5], 6: [10000, 1], 4: [80, 0], 3: [12000, 0] }; // Hz, dB
const SANS_GAIN = ["2", "3", "4"];
const estPlage = (b) => ["2", "7"].includes(b["@EQtype"]); // de @freq (0 possible) à @freq2, sans Q
const NOMBRES = [ // clé, nom, min, max, pas, unité
  ["gain_db", "Gain", -60, 12, 0.5, " dB"], ["delay_ms", "Délai", 0, 100, 0.1, " ms"],
  ["decorrelation", "Décorrélation", 0, 1, 0.05, ""], ["reverb", "Réverb", 0, 1, 0.05, ""],
];
const BOUTONS = [["mute", "Muet"], ["solo", "Solo"], ["invert", "Phase inversée"]];
const SALLE = [ // clé, nom, max, pas, unité, défaut
  ["size", "Taille", 1, 0.05, "", 0.5], ["damping", "Amorti", 1, 0.05, "", 0.5],
  ["predelay_ms", "Pré-délai", 100, 1, " ms", 0],
];
const F_MIN = 20;
const F_MAX = 20000;
const DB = 24; // hauteur de la courbe

const arrondi = (v, pas) => Number(v).toFixed(pas < 0.1 ? 2 : pas < 1 ? 1 : 0).replace(".", ",");
const hz = (f) => (f >= 1000 ? `${arrondi(f / 1000, 0.01)} kHz` : `${Math.round(f)} Hz`);

/** Réponse d'une plage à la fréquence `f` : formule de HomeCine-Serv (docs/eq-templates.md). */
export function gainPlage(b, f, rate) {
  const [de, a] = [Number(b["@freq"]), Number(b["@freq2"])];
  const passe = b["@EQtype"] === "2";
  const g = 10 ** ((Number(b["@dblevel"]) || 0) / 20);
  if (!(de < a)) return 1; // sans effet, comme sur le serveur
  if (de < 5 && a >= F_MAX) return passe ? 1 : g;
  const [t1, t2, t] = [de, a, f].map((v) => Math.tan((Math.PI * v) / rate));
  let o = Math.abs(t * t - t1 * t2) / (t * (t2 - t1));
  if (de < 5) o = t / t2;
  else if (a >= F_MAX) o = t1 / t;
  const o8 = Math.min(o ** 8, 1e30); // l'infini donnerait NaN
  return Math.sqrt(passe ? 1 / (1 + o8) : (o8 + g) / (o8 + 1 / g));
}

/** Bandes non enregistrées, gardées si on change de rubrique : profil → canal → bandes. */
const brouillons = {};
let dernier = null; // profil et canal ouverts

export function monter({ box, h, icon, iconButton, slider, toast, ws }) {
  let profils = [];
  let profil = null;
  let canal = null;
  let envoi = null; // effets en attente
  let suite = Promise.resolve();
  const canvas = h("canvas", { class: "courbe", role: "img", "aria-label": "Courbe du canal" });
  const taille = new ResizeObserver(() => courbe());

  const brouillon = () => brouillons[profil.id];
  const bandes = () => brouillon()?.[canal] || profil.bands[canal] || [];

  /** Première retouche d'un canal : on travaille sur une copie. */
  function modifier(change) {
    const copie = bandes().map((b) => ({ ...b }));
    const neuves = change(copie) || copie;
    neuves.forEach((b, i) => { b["@cell"] = String(i + 1); });
    brouillons[profil.id] = { ...brouillon(), [canal]: neuves };
    courbe();
    boutons();
  }

  // ── Courbe ───────────────────────────────────────────────────────────────

  function courbe() {
    const W = canvas.clientWidth;
    const H = canvas.clientHeight;
    if (!W || !profil) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    const css = getComputedStyle(canvas);
    const x = (f) => 40 + (Math.log(f / F_MIN) / Math.log(F_MAX / F_MIN)) * (W - 52);
    const y = (db) => 12 + ((DB - db) / (2 * DB)) * (H - 36);
    ctx.font = "11px system-ui, sans-serif";
    ctx.strokeStyle = css.getPropertyValue("--line");
    ctx.fillStyle = css.getPropertyValue("--muted");
    const trait = (x0, y0, x1, y1) => { ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); };
    ctx.textAlign = "right";
    for (let db = -DB; db <= DB; db += 12) {
      trait(40, y(db), W - 12, y(db));
      ctx.fillText(db, 34, y(db) + 4);
    }
    ctx.textAlign = "center";
    for (const f of [20, 100, 1000, 10000]) {
      trait(x(f), 12, x(f), H - 24);
      ctx.fillText(f >= 1000 ? `${f / 1000}k` : f, x(f), H - 8);
    }

    const haut = Math.min(F_MAX, profil.rate / 2 - 1);
    const freqs = Float32Array.from({ length: 400 }, (_, i) => F_MIN * (haut / F_MIN) ** (i / 399));
    const total = new Float32Array(400).fill(1);
    const mag = new Float32Array(400);
    const phase = new Float32Array(400);
    const audio = new OfflineAudioContext(1, 1, profil.rate);
    for (const b of bandes()) {
      if (b["@EQon"] !== "1") continue;
      if (estPlage(b)) {
        for (let i = 0; i < 400; i++) total[i] *= gainPlage(b, freqs[i], profil.rate);
        continue;
      }
      if (!(Number(b["@freq"]) > 0)) continue;
      const filtre = audio.createBiquadFilter();
      filtre.type = (TYPES[b["@EQtype"]] || TYPES[0])[1];
      filtre.frequency.value = Math.min(haut, Number(b["@freq"]));
      filtre.Q.value = Number(b["@Q"]) || 0.707;
      filtre.gain.value = SANS_GAIN.includes(b["@EQtype"]) ? 0 : Number(b["@dblevel"]) || 0;
      filtre.getFrequencyResponse(freqs, mag, phase);
      for (let i = 0; i < 400; i++) total[i] *= mag[i];
    }
    ctx.save();
    ctx.beginPath();
    ctx.rect(40, 12, W - 52, H - 36);
    ctx.clip();
    ctx.strokeStyle = css.getPropertyValue("--accent");
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    freqs.forEach((f, i) => ctx.lineTo(x(f), y(20 * Math.log10(Math.max(1e-6, total[i])))));
    ctx.stroke();
    ctx.restore();
  }

  // ── Bandes ───────────────────────────────────────────────────────────────

  /** Curseur avec sa valeur, écrite au fil du geste. */
  function reglage(nom, valeur, { min, max, step, texte, pendant, fini }) {
    const input = slider(`${nom}, ${canal}`, (v) => fini?.(v), { min, max, step });
    const lu = h("span", { class: "valeur" }, texte(valeur));
    input.addEventListener("input", () => {
      lu.textContent = texte(Number(input.value));
      pendant?.(Number(input.value));
    });
    input._set(valeur);
    return h("div", { class: "ligne" }, h("span", { class: "nom" }, nom), input, lu);
  }

  function carteBande(b, i) {
    const change = (cle, v) => modifier((l) => { l[i][cle] = String(v); });
    const type = h("select", { class: "champ", "aria-label": `Type de la bande ${i + 1}`,
      onchange: () => { change("@EQtype", type.value); dessiner(); } },
    // Une plage ne devient pas un autre type : sa fréquence de fin n'y aurait pas de sens.
    Object.entries(TYPES).filter(([code]) => estPlage({ "@EQtype": code }) === estPlage(b))
      .map(([code, [nom]]) => h("option", { value: code }, nom)));
    type.value = b["@EQtype"] in TYPES ? b["@EQtype"] : "0";
    const actif = b["@EQon"] === "1";
    // échelle logarithmique : autant de course pour les graves que pour les aigus
    const frequence = (nom, cle, f, min = 0) => {
      const lire = (v) => (v === -1 ? 0 : F_MIN * 10 ** (v / 1000)); // -1 : le cran « 0 Hz » d'une plage
      return reglage(nom, f > 0 ? 1000 * Math.log10(f / F_MIN) : -1, {
        min, max: 3000, step: 1, texte: (v) => hz(lire(v)), pendant: (v) => change(cle, Math.round(lire(v))) });
    };
    return h("div", { class: `carte${actif ? "" : " coupe"}` },
      h("div", { class: "carte-tete" }, h("h3", {}, `Bande ${i + 1}`), type,
        iconButton("mdi:power", `Bande ${i + 1}`, () => { change("@EQon", actif ? "0" : "1"); dessiner(); },
          { "aria-pressed": String(actif) }),
        iconButton("mdi:close", `Supprimer la bande ${i + 1}`, () => {
          modifier((l) => l.filter((_, j) => j !== i));
          dessiner();
        })),
      estPlage(b)
        ? [frequence("De", "@freq", Number(b["@freq"]), -1), frequence("À", "@freq2", Number(b["@freq2"]))]
        : frequence("Fréquence", "@freq", Math.max(F_MIN, Number(b["@freq"]) || 1000)),
      !SANS_GAIN.includes(b["@EQtype"]) && reglage("Gain", Number(b["@dblevel"]) || 0, {
        min: -36, max: 18, step: 0.1, texte: (v) => `${arrondi(v, 0.1)} dB`, pendant: (v) => change("@dblevel", v) }),
      !estPlage(b) && reglage("Largeur (Q)", Number(b["@Q"]) || 0.707, {
        min: 0.1, max: Math.max(20, Number(b["@Q"]) || 0), step: 0.01, texte: (v) => arrondi(v, 0.01),
        pendant: (v) => change("@Q", v) }));
  }

  const actions = h("div", { class: "ligne fin" });
  function boutons() {
    const touches = Object.keys(brouillon() || {});
    actions.replaceChildren(...(touches.length ? [
      h("button", { class: "bouton", onclick: () => { delete brouillons[profil.id]; dessiner(); } }, "Annuler"),
      h("button", { class: "bouton vif", title: `Canaux modifiés : ${touches.join(", ")}`, onclick: enregistrer },
        icon("mdi:content-save"), "Enregistrer"),
    ] : []));
  }

  async function enregistrer() {
    const p = profil;
    const envoyees = brouillons[p.id];
    // Le serveur l'accepterait, mais elle ne ferait rien.
    const vides = Object.keys(envoyees).filter((c) =>
      envoyees[c].some((b) => estPlage(b) && !(Number(b["@freq"]) < Number(b["@freq2"]))));
    if (vides.length) {
      toast(`Plage invalide sur ${vides.join(", ")} : « De » doit être plus bas que « À »`, true);
      return;
    }
    try {
      await ws("eq_bands", { profile_id: p.id, bands: envoyees });
    } catch (err) {
      toast(err.message, true);
      return;
    }
    p.bands = { ...p.bands, ...envoyees };
    // Retouché pendant l'envoi : ce brouillon-là reste à enregistrer.
    if (brouillons[p.id] === envoyees) delete brouillons[p.id];
    toast("Égaliseur enregistré");
    if (p === profil) boutons();
  }

  // ── Effets ───────────────────────────────────────────────────────────────

  function envoyerEffets() {
    if (!envoi) return;
    clearTimeout(envoi.timer);
    const { p } = envoi;
    envoi = null;
    // L'un après l'autre : deux écritures croisées laisseraient la plus ancienne.
    suite = suite.then(() => ws("eq_effects", {
      profile_id: p.id, channel_fx: p.channel_fx || {}, reverb_room: p.reverb_room || {}, fx_bypass: p.fx_bypass || [],
    })).catch((err) => toast(`Effets non appliqués : ${err.message}`, true));
  }

  function effets(part) {
    Object.assign(profil, part);
    clearTimeout(envoi?.timer);
    envoi = { p: profil, timer: setTimeout(envoyerEffets, 300) };
  }

  /** Une valeur par défaut retire la clé : le profil ne garde que ce qui change. */
  const garder = (o, defaut) => Object.fromEntries(Object.entries(o).filter(([k, v]) => !defaut(k, v)));
  function effet(cle, v) {
    const fx = garder({ ...profil.channel_fx?.[canal], [cle]: v },
      (_, x) => x == null || x === false || x === 0 || x.length === 0);
    effets({ channel_fx: garder({ ...profil.channel_fx, [canal]: fx }, (_, x) => !Object.keys(x).length) });
  }
  const bascule = (l = [], k) => (l.includes(k) ? l.filter((x) => x !== k) : [...l, k]);

  function carteEffets() {
    const fx = profil.channel_fx?.[canal] || {};
    const tous = profil.fx_bypass || [];
    const coupe = (k) => tous.includes(k) || Boolean(fx.bypass?.includes(k));
    const interrupteurs = (k, nom) => [
      iconButton("mdi:power", `${nom} sur ${canal}`, () => { effet("bypass", bascule(fx.bypass, k)); dessiner(); },
        { "aria-pressed": String(!coupe(k)), disabled: tous.includes(k) }),
      iconButton("mdi:power-plug", `${nom} sur tous les canaux`, () => {
        effets({ fx_bypass: bascule(tous, k) });
        dessiner();
      }, { "aria-pressed": String(!tous.includes(k)) }),
    ];
    const solos = Object.entries(profil.channel_fx || {})
      .filter(([, f]) => f.solo && !tous.includes("solo") && !f.bypass?.includes("solo")).map(([c]) => c);

    return h("section", { class: "carte" },
      h("div", { class: "carte-tete" }, h("h2", {}, `Effets de ${canal}`)),
      h("p", { class: "note" }, "Appliqués tout de suite. ",
        "Les deux interrupteurs coupent un effet sans perdre son réglage : sur ce canal, puis sur tous."),
      solos.length > 0 && h("p", { class: "note", role: "status" }, `Solo actif : seuls ${solos.join(", ")} sonnent.`),
      NOMBRES.map(([k, nom, min, max, step, unite]) => {
        const ligne = reglage(nom, fx[k] || 0, {
          min, max, step, texte: (v) => arrondi(v, step) + unite, fini: (v) => effet(k, v) });
        ligne.classList.add("empile");
        ligne.classList.toggle("coupe", coupe(k));
        return h("div", { class: "ligne" }, h("div", { class: "text" }, ligne), interrupteurs(k, nom));
      }),
      BOUTONS.map(([k, nom]) => h("div", { class: "ligne" },
        h("div", { class: `text${coupe(k) ? " coupe" : ""}` }, h("button", { class: "bouton", "aria-pressed": String(Boolean(fx[k])),
          onclick: () => { effet(k, !fx[k]); dessiner(); } }, nom)), interrupteurs(k, nom))));
  }

  function carteSalle() {
    return h("section", { class: "carte" },
      h("div", { class: "carte-tete" }, h("h2", {}, "Salle")),
      h("p", { class: "note" }, "Réverbération commune à tous les canaux, dosée par leur réglage Réverb."),
      SALLE.map(([k, nom, max, step, unite, defaut]) => reglage(nom, profil.reverb_room?.[k] ?? defaut, {
        min: 0, max, step, texte: (v) => arrondi(v, step) + unite,
        fini: (v) => effets({ reverb_room: garder({ ...profil.reverb_room, [k]: v },
          (cle, x) => x === SALLE.find(([c]) => c === cle)?.[5]) }) })));
  }

  // ── Page ─────────────────────────────────────────────────────────────────

  function dessiner() {
    dernier = { id: profil.id, canal };
    const choix = h("select", { class: "champ", "aria-label": "Profil", onchange: () => {
      profil = profils.find((p) => String(p.id) === choix.value);
      canal = profil.order.includes(canal) ? canal : profil.order[0];
      dessiner();
    } }, profils.map((p) => h("option", { value: p.id, disabled: Boolean(p.error) },
      p.error ? `${p.name} (illisible)` : p.name)));
    choix.value = profil.id;
    boutons();
    box.replaceChildren(
      h("div", { class: "barre" }, choix, actions),
      h("div", { class: "chips", role: "group", "aria-label": "Canal" }, profil.order.map((c) => {
        const fx = profil.channel_fx?.[c] || {};
        return h("button", { class: "chip", "aria-pressed": String(c === canal),
          onclick: () => { canal = c; dessiner(); } },
        `${c}${fx.mute ? " · muet" : ""}${fx.solo ? " · solo" : ""}${brouillon()?.[c] ? " •" : ""}`);
      })),
      canvas,
      h("div", { class: "barre", role: "group", "aria-label": "Ajouter une bande" }, Object.entries(AJOUTS).map(([type, [freq, gain]]) =>
        h("button", { class: "bouton", onclick: () => {
          modifier((l) => [...l, { "@EQon": "1", "@EQtype": type, "@dblevel": String(gain), "@freq": String(freq), "@Q": "0.9" }]);
          dessiner();
        } }, icon("mdi:plus"), TYPES[type][0]))),
      h("div", { class: "cartes", style: "margin-bottom: 14px" }, bandes().map(carteBande)),
      h("div", { class: "cartes" }, carteEffets(), carteSalle()));
    courbe();
  }

  ws("eq").then((liste) => {
    if (!box.isConnected) return;
    profils = liste;
    const lisibles = profils.filter((p) => !p.error);
    profil = lisibles.find((p) => p.id === dernier?.id) || lisibles[0];
    if (!profil) {
      box.replaceChildren(h("div", { class: "empty" }, "Aucun profil d'égaliseur dans HomeCine"));
      return;
    }
    canal = profil.order.includes(dernier?.canal) ? dernier.canal : profil.order[0];
    dessiner();
    taille.observe(canvas);
  }, (err) => box.replaceChildren(h("div", { class: "empty" }, err.message)));

  return {
    arreter() {
      taille.disconnect();
      envoyerEffets(); // un réglage fait juste avant de partir compte aussi
    },
  };
}
