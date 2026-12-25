/**
 * Rubrique Appareils, reprise de FrontHome (page Devices) : volumes de chaque appareil, puis sa fiche.
 * La configuration ALSA (bus, zones, PCM) et l'ajout d'appareils restent dans FrontHome.
 */

const ONGLETS = [
  ["infos", "Infos"], ["volumes", "Volumes"], ["vban", "VBAN et sortie"], ["bt", "Bluetooth"],
  ["ecran", "Écran et batterie"], ["snap", "Clients Snapcast"],
];
const SENS = [["output", "Sortie", "mdi:volume-high", "mdi:volume-off"], ["input", "Entrée", "mdi:microphone", "mdi:microphone-off"]];
const CANAUX = { // canaux 0 et 1 d'une paire
  Avant: ["Gauche", "Droite"], Centre: ["Centre", "Caisson"], Arriere: ["Gauche", "Droite"], Lateral: ["Gauche", "Droite"],
};
const BATTERIE = { idle: "au repos", charging: "en charge", fast_charging: "charge rapide", discharge: "sur batterie" };
const SILENCE = 12000; // HomeCine envoie la liste toutes les 2 s

export function monter({ box, h, icon, iconButton, liste, routage, curseur, occupe, toast, ws, hass }) {
  let appareils = null;
  let vus = "";
  let alerte = null;
  const sons = {}; // ip → son
  let tous = false;
  let ouvert = null; // appareil dont la fiche est affichée
  let onglet = "infos";
  let arrete = false;
  let stop = null;
  let attente = null;
  let veille = null;
  const deplies = new Set();

  const vide = (texte) => h("div", { class: "empty" }, texte);
  const etat = (texte, vif) => h("span", { class: `etat${vif ? " vif" : ""}` }, texte);
  const ligne = (nom, ...valeur) => h("div", { class: "ligne" }, h("span", { class: "nom" }, nom), h("div", { class: "text" }, valeur));
  const carte = (titre, actions, ...contenu) => h("section", { class: "carte" },
    h("div", { class: "carte-tete" }, h("h2", {}, titre), actions), contenu);
  const bouton = (texte, onclick, props = {}) => h("button", { class: "bouton", onclick, ...props }, texte);
  const bascule = (texte, actif, onclick) => bouton(texte, onclick, { "aria-pressed": String(Boolean(actif)) });

  // ── Liste ────────────────────────────────────────────────────────────────

  const coupe = (mute) => /on|yes|1|true/i.test(String(mute ?? "")); // « on » = coupé
  function niveau(cote) {
    if (cote.masterPercent != null) return Math.round(cote.masterPercent);
    const v = Object.values(cote.volume || {}).map(Number).filter(Number.isFinite);
    return v.length ? Math.round(v.reduce((a, b) => a + b) / v.length) : 0;
  }
  const commander = (a, method, params = {}) =>
    ws("device_command", { ip: a.ip, method, ...params }).catch((err) => toast(err.message, true));

  function reglageSon(a, [sens, nom, plein, muet]) {
    const cote = sons[a.ip]?.[sens];
    if (!cote) return null;
    const est = coupe(cote.mute);
    const canaux = sens === "output" ? Object.entries(cote.volume || {}) : [];
    const cle = a.ip;
    const details = canaux.length > 0 && h("details", { open: deplies.has(cle), ontoggle: () => {
      if (details.open) deplies.add(cle);
      else deplies.delete(cle);
    } }, h("summary", {}, `${canaux.length} canaux`),
    canaux.map(([canal, v]) => h("div", { class: "ligne" }, h("span", { class: "nom" }, canal),
      curseur(`${canal}, ${a.name}`, Math.round(v), (percent) => {
        cote.volume[canal] = percent;
        commander(a, "Set.output.channel", { channel: canal, percent });
      }))));
    return h("div", {},
      h("div", { class: "ligne" }, h("span", { class: "nom" }, nom),
        curseur(`${nom} de ${a.name}`, niveau(cote), (percent) => {
          cote.masterPercent = percent;
          for (const canal in cote.volume) cote.volume[canal] = percent; // tous les canaux suivent
          commander(a, `Set.${sens}.volume`, { percent });
          dessiner(true);
        }),
        iconButton(est ? muet : plein, `${est ? "Rétablir" : "Couper"} : ${nom.toLowerCase()} de ${a.name}`,
          () => commander(a, `Toggle.${sens}.mute`), { "data-cle": `${sens}-${a.ip}` })),
      details);
  }

  function carteAppareil(a) {
    const son = sons[a.ip];
    return h("section", { class: `carte${a.online ? "" : " coupe"}` },
      h("div", { class: "carte-tete" },
        h("div", { class: "text" }, h("h2", { class: "line" }, a.name || "Sans nom"),
          h("div", { class: "line sub" }, [a.ip, a.type, a.description].filter(Boolean).join(" · "))),
        etat(a.online ? "En ligne" : "Hors ligne", a.online)),
      a.online && (son ? SENS.map((sens) => reglageSon(a, sens)) : h("p", { class: "note" }, "Pas encore de son reçu de cet appareil")),
      a.online && h("div", { class: "ligne" }, h("span", { class: "text line sub" }, son?.pcm || ""),
        bouton("Ouvrir", () => { ouvert = a; dessinerFiche(); }, { "aria-label": `Ouvrir ${a.name}` })));
  }

  function dessiner(force = false) {
    clearTimeout(attente);
    if (ouvert) return;
    if (!appareils) {
      box.replaceChildren(vide(alerte || "Connexion aux appareils…"), h("div", { class: "barre" }, bouton("Actualiser", suivre)));
      return;
    }
    if (!force && occupe()) {
      attente = setTimeout(dessiner, 300);
      return;
    }
    const cle = box.getRootNode().activeElement?.dataset?.cle;
    const enLigne = appareils.filter((a) => a.online);
    const montres = tous ? appareils : enLigne;
    box.replaceChildren(
      h("div", { class: "barre" },
        h("span", { class: "sub" }, `${enLigne.length} en ligne · ${appareils.length - enLigne.length} hors ligne`),
        bascule("Montrer hors ligne", tous, () => { tous = !tous; dessiner(true); })),
      montres.length ? h("div", { class: "cartes" }, montres.map(carteAppareil)) : vide("Aucun appareil en ligne"));
    if (cle) box.querySelector(`[data-cle="${CSS.escape(cle)}"]`)?.focus();
  }

  // ── Fiche ────────────────────────────────────────────────────────────────

  function dessinerFiche() {
    const a = ouvert;
    const zone = h("div", {});
    box.replaceChildren(
      h("div", { class: "barre" },
        h("button", { class: "bouton", onclick: () => { ouvert = null; dessiner(true); } }, icon("mdi:arrow-left"), "Appareils"),
        h("h2", { style: "margin: 0" }, a.name), h("span", { class: "sub" }, a.ip)),
      h("div", { class: "chips", role: "group", "aria-label": "Fiche" }, ONGLETS.map(([id, nom]) =>
        h("button", { class: "chip", "aria-pressed": String(id === onglet), onclick: () => { onglet = id; dessinerFiche(); } }, nom))),
      zone);
    FICHES[onglet](a, zone);
  }

  const agent = (a, method, path, body) => ws("agent", { ip: a.ip, port: Number(a.port), method, path, ...(body && { body }) });
  const nomUrl = (nom) => encodeURIComponent(nom);

  /** Lance une action ; `suite` reçoit la réponse. Les boutons de la zone attendent. */
  async function agir(zone, action, suite, message) {
    zone.inert = true;
    try {
      const reponse = await action;
      if (message) toast(message);
      if (zone.isConnected) suite?.(reponse);
    } catch (err) {
      toast(err.message, true);
    } finally {
      zone.inert = false;
    }
  }

  /** Remplit la zone avec ce que rend `charger` ; ignoré si on a changé d'onglet entre-temps. */
  async function remplir(zone, charger, montrer, patience = "Chargement…") {
    zone.replaceChildren(vide(patience));
    let contenu;
    try {
      contenu = montrer(await charger());
    } catch (err) {
      contenu = [vide(err.message), h("div", { class: "barre" }, bouton("Réessayer", dessinerFiche))];
    }
    zone.replaceChildren(h("div", { class: "cartes" }, contenu));
  }

  const go = (octets) => `${(octets / 1024 ** 3).toFixed(1).replace(".", ",")} Go`;
  function duree(s) {
    const j = Math.floor(s / 86400);
    const heures = Math.floor((s % 86400) / 3600);
    return [j && `${j} j`, heures && `${heures} h`, `${Math.floor((s % 3600) / 60)} min`].filter(Boolean).join(" ");
  }
  const enVban = (v) => (v.alive ? `en marche${v.uptimeSec != null ? ` depuis ${duree(v.uptimeSec)}` : ""}` : v.starting ? "démarrage" : "arrêté");
  /** Une route en échec vaut { error }, ou { level: "error" } pour la batterie. */
  const lue = (v) => (v && !v.error && v.level !== "error" ? v : null);

  function infos(a, zone) {
    const mode = (m) => [m.canaux && `${m.canaux} canaux`, m.bits && `${m.bits} bits`, m.formats.join("/"),
      m.continu ? `${m.debits[0]} à ${m.debits[1]} Hz` : `${m.debits.join(", ")} Hz`].filter(Boolean).join(" · ");
    const cours = (e) => (e ? [e.format, e.canaux && `${e.canaux} canaux`, e.debit && `${e.debit} Hz`].filter(Boolean).join(" · ") : "libre");
    remplir(zone, () => agent(a, "GET", "/info"), (info) => {
      const s = info.systeme;
      const ups = lue(info["/ups/status"]);
      const vban = lue(info["/vban/status"]);
      const date = (iso) => new Date(iso).toLocaleString("fr");
      return [
        carte("Santé", null,
          ligne("Machine", `${s.hostname} · ${s.os}`),
          (s.temperatures || []).map((t) => ligne(t.capteur, t.celsius == null ? "illisible" : `${t.celsius.toFixed(1).replace(".", ",")} °C`)),
          ligne("Charge", s.charge.map((c) => c.toFixed(2).replace(".", ",")).join(" / ")),
          ligne("Mémoire", `${go(s.memoire.total - s.memoire.libre)} / ${go(s.memoire.total)}`),
          ligne("Allumé depuis", duree(s.uptime_s)),
          ligne("Horloge", date(s.heure), s.ntp === false && " · non synchronisée"),
          ups && ligne("Batterie", `${ups.battery.percent} % · ${BATTERIE[ups.state] || ups.state}`),
          vban && ligne("VBAN", enVban(vban))),
        carte("Réseau", null, s.reseau.map((r) => ligne(r.interface, r.ip, h("div", { class: "sub" }, r.mac)))),
        carte("Cartes son", null, info.son ? info.son.map((c) => h("details", {},
          h("summary", {}, `${c.nom} (${c.id})`),
          Object.entries(c.actuel).map(([pcm, e]) => ligne(pcm, cours(e))),
          c.lecture.map((m) => ligne("Lecture", mode(m))), c.capture.map((m) => ligne("Capture", mode(m)))))
          : h("p", { class: "note" }, "Non disponible sur ce système.")),
      ];
    }, "Interrogation de l'appareil… jusqu'à une dizaine de secondes.");
  }

  function volumes(a, zone) {
    const regler = (path) => agent(a, "GET", path).catch((err) => { toast(err.message, true); if (zone.isConnected) volumes(a, zone); });
    remplir(zone, () => Promise.all([agent(a, "GET", "/amixser/sources"), agent(a, "GET", "/amixser/paires")]),
      ([sources, paires]) => sources.map((s) => carte(s.libelle, null, s.present ? [
        h("div", { class: "ligne" }, h("span", { class: "nom" }, "Volume"),
          curseur(`Volume de ${s.libelle}`, s.pourcent ?? 0, (v) => regler(`/amixser/sources/${nomUrl(s.nom)}/${v}`))),
        paires.filter((p) => p.source === s.nom).map((p) => (CANAUX[p.paire] || ["Canal 1", "Canal 2"]).map((nom, i) =>
          h("div", { class: "ligne" }, h("span", { class: "nom" }, `${p.paire} · ${nom}`),
            curseur(`${p.paire} ${nom}, ${s.libelle}`, p.canaux[i] ?? 0, (v) => regler(`/amixser/paires/${nomUrl(p.nom)}/${i}/${v}`))))),
      ] : h("p", { class: "note" }, "Réglable après la première lecture de cette source."))));
  }

  function vbanSortie(a, zone) {
    const recharger = () => vbanSortie(a, zone);
    remplir(zone, () => Promise.allSettled(["/vban/status", "/vban/canaux", "/output/list", "/output/cartes"].map((p) => agent(a, "GET", p))),
      (reponses) => {
        const echec = reponses.find((r) => r.status === "rejected");
        if (reponses.every((r) => r.status === "rejected")) throw echec.reason;
        const [v, c, s, k] = reponses.map((r) => (r.status === "fulfilled" ? r.value : null));
        const cartes = [];
        if (v) {
          cartes.push(carte("Récepteur VBAN", etat(enVban(v), v.alive),
            bouton(v.alive ? "Arrêter" : "Démarrer", () => agir(zone, agent(a, "GET", v.alive ? "/vban/stop" : "/vban/start"), recharger))));
        }
        if (c) {
          const enregistree = c.carte in c.cartes;
          const canaux = h("section", { class: "carte" });
          const montrer = (map) => canaux.replaceChildren(
            h("div", { class: "carte-tete" }, h("h2", {}, "Canaux VBAN joués")),
            h("p", { class: "note" }, `Carte ${c.carte}. Pris au prochain démarrage du récepteur ; un flux lancé par HomeCine garde son propre routage.`),
            // shortcut: 8 canaux supposés, comme FrontHome : l'agent ne dit pas combien il en reçoit.
            h("div", {}, routage(map, 8, 8, montrer)),
            h("div", { class: "barre", style: "margin: 10px 0 0" },
              h("button", { class: "bouton vif", disabled: !map.length || map.join() === c.canaux.join(),
                onclick: () => agir(zone, agent(a, "PUT", `/vban/canaux/${nomUrl(c.carte)}`, { canaux: map }), recharger, "Canaux enregistrés") }, "Enregistrer"),
              enregistree ? bouton("Par défaut", () => agir(zone, agent(a, "DELETE", `/vban/canaux/${nomUrl(c.carte)}`, {}), recharger, "Canaux par défaut")) : ""));
          montrer([...c.canaux]);
          cartes.push(canaux);
        }
        if (s || k) {
          cartes.push(carte("Sortie", null,
            s && ligne("Sortie", liste("Sortie", s.outputs.map((o) => [o.id, o.label]), s.current,
              (pcm) => agir(zone, agent(a, "POST", "/output/select", { pcm }), recharger, "Sortie changée"))),
            k && ligne("Carte son", liste("Carte son", k.cartes.map((x) => [x.id, x.nom]), k.actuelle, (choix) => {
              if (!confirm(`Passer tout l'appareil sur la carte ${choix} ? Le son se coupe quelques secondes et l'appareil redémarre.`)) {
                recharger();
                return;
              }
              agir(zone, agent(a, "POST", "/output/carte", { carte: choix }),
                () => setTimeout(() => zone.isConnected && recharger(), 10000), "L'appareil redémarre, relecture dans 10 s");
            }))));
        }
        if (echec) cartes.push(h("p", { class: "note" }, `Partie illisible : ${echec.reason.message}`));
        return cartes;
      });
  }

  function bluetooth(a, zone, trouves = []) {
    const nom = (x) => x.name || x.mac;
    const montrer = (b) => {
      const action = (chemin, corps, message) => agir(zone, agent(a, "POST", `/bt/${chemin}`, corps),
        (etatBt) => zone.replaceChildren(h("div", { class: "cartes" }, montrer(etatBt))), message);
      const rang = (x, ...boutons) => h("div", { class: "hp ligne" },
        h("div", { class: "text" }, h("div", { class: "line title" }, nom(x)), h("div", { class: "line sub" }, x.mac)), boutons);
      const paires = b.paired || [];
      const nouveaux = trouves.filter((x) => !paires.some((p) => p.mac === x.mac));
      return [
        carte(b.adapter?.alias || b.adapter?.name || "Bluetooth", etat(b.adapter?.powered ? "Allumé" : "Éteint", b.adapter?.powered),
          h("div", { class: "barre", style: "margin: 0" },
            bascule("Visible", b.adapter?.discoverable, () => action("discoverable", { on: !b.adapter?.discoverable })),
            bouton("Rechercher (10 s)", () => {
              toast("Recherche en cours…");
              agir(zone, agent(a, "POST", "/bt/scan", { seconds: 10 }), (r) => {
                if (!r.available?.length) toast("Aucun nouvel appareil trouvé");
                trouves = r.available || [];
                zone.replaceChildren(h("div", { class: "cartes" }, montrer({ ...b, paired: r.paired || paires })));
              });
            }))),
        carte("Appairés", null, paires.length ? paires.map((x) => rang(x,
          x.connected
            ? bouton("Déconnecter", () => action("disconnect", { mac: x.mac }, `${nom(x)} déconnecté`))
            : bouton("Connecter", () => action("connect", { mac: x.mac }, `${nom(x)} connecté`)),
          iconButton("mdi:delete-outline", `Oublier ${nom(x)}`, () => {
            if (confirm(`Oublier « ${nom(x)} » sur cet appareil ?`)) action("remove", { mac: x.mac }, `${nom(x)} oublié`);
          }))) : h("p", { class: "note" }, "Aucun appareil appairé.")),
        nouveaux.length > 0 && carte("Trouvés", null, nouveaux.map((x) => rang(x,
          bouton("Appairer", () => action("pair", { mac: x.mac }, `${nom(x)} appairé`))))),
      ];
    };
    remplir(zone, () => agent(a, "GET", "/bt/status"), montrer);
  }

  function ecran(a, zone) {
    const recharger = () => ecran(a, zone);
    remplir(zone, () => Promise.allSettled([agent(a, "GET", "/display/status"), agent(a, "GET", "/ups/status")]), ([e, u]) => {
      const ups = lue(u.value);
      const volts = (mv) => (mv / 1000).toFixed(2).replace(".", ",");
      return [
        carte("Écran", e.value && etat(e.value.active ? "Allumé" : "Éteint", e.value.active), e.value
          ? h("div", { class: "barre", style: "margin: 0" },
            bouton(e.value.active ? "Éteindre" : "Allumer", () => agir(zone, agent(a, "POST", e.value.active ? "/display/off" : "/display/on", {}), recharger)),
            bascule("Au démarrage", e.value.enabled, () => agir(zone, agent(a, "POST", "/display/boot", { enabled: !e.value.enabled }), recharger)))
          : h("p", { class: "note" }, e.reason.message)),
        carte("Batterie", ups && etat(BATTERIE[ups.state] || ups.state, ups.state !== "discharge"), ups ? [
          ligne("Niveau", `${ups.battery.percent} % · ${volts(ups.battery.voltage_mv)} V`),
          ups.battery.runtime_to_empty_min != null && ligne("Reste", `environ ${ups.battery.runtime_to_empty_min} min`),
          ups.battery.avg_time_to_full_min != null && ligne("Pleine dans", `environ ${ups.battery.avg_time_to_full_min} min`),
          ligne("Cellules", `${ups.cells.mv.map(volts).join(" · ")} V${ups.cells.any_low ? " · trop basse" : ""}`),
        ] : h("p", { class: "note" }, `Pas de batterie lisible${u.reason ? ` : ${u.reason.message}` : ""}`)),
      ];
    });
  }

  function clientsSnap(a, zone) {
    const recharger = () => clientsSnap(a, zone);
    remplir(zone, () => agent(a, "GET", "/snap/instances"), ({ instances = [] }) => {
      // Sans l'enregistrement, l'appareil oublie ces choix en redémarrant.
      const auto = (c, quoi) => agir(zone, agent(a, "POST", `/snap/${c.cfg.instance}/${quoi}/toggle`, {})
        .then(() => agent(a, "POST", "/snap/save", {})), recharger, "Enregistré sur l'appareil");
      return instances.length ? instances.map((c) => carte(c.cfg.clientName || `Instance ${c.cfg.instance}`,
        etat(c.running ? "Démarré" : "Arrêté", c.running),
        ligne("Serveur", `${c.cfg.host}:${c.cfg.port}`), ligne("Carte son", c.cfg.soundcard || "—"),
        h("div", { class: "barre", style: "margin: 10px 0 0" },
          bouton(c.running ? "Arrêter" : "Démarrer", () => agir(zone, agent(a, "GET", `/snap/instances/${c.running ? "stop" : "start"}/${c.cfg.instance}`), recharger)),
          bascule("Démarrage auto", c.cfg.autoStart, () => auto(c, "autostart")),
          bascule("Relance auto", c.cfg.autoRestart, () => auto(c, "autorestart")))))
        : [vide("Aucun client Snapcast sur cet appareil")];
    });
  }

  const FICHES = { infos, volumes, vban: vbanSortie, bt: bluetooth, ecran, snap: clientsSnap };

  // ── Temps réel ───────────────────────────────────────────────────────────

  function prevenir(texte) {
    vus = "";
    appareils = null;
    alerte = texte;
    dessiner(true);
  }

  function recevoir(msg) {
    if (msg.refusal) {
      toast(msg.refusal, true);
      return;
    }
    if (msg.error) {
      prevenir(`${msg.error}. Nouvel essai…`);
      return;
    }
    clearTimeout(veille);
    // Le serveur ne garde qu'une page « Appareils » par machine : FrontHome a pu prendre la place.
    veille = setTimeout(() => prevenir("Plus de nouvelles des appareils : FrontHome est peut-être ouvert sur la machine de Home Assistant."), SILENCE);
    if (msg.audio) {
      if (JSON.stringify(sons[msg.ip]) === JSON.stringify(msg.audio)) return;
      sons[msg.ip] = msg.audio;
    } else {
      const brut = JSON.stringify(msg.devices);
      if (brut === vus) return;
      vus = brut;
      appareils = msg.devices;
    }
    dessiner();
  }

  async function suivre() {
    stop?.();
    stop = null;
    try {
      const fin = await hass().connection.subscribeMessage(recevoir, { type: "homecine/devices" });
      if (arrete) fin();
      else stop = fin;
    } catch (err) {
      prevenir(err.message || "Appareils indisponibles");
    }
  }
  suivre();
  // Un volume changé sur l'appareil lui-même n'est pas toujours annoncé.
  const relecture = setInterval(() => {
    if (stop && !ouvert && appareils) ws("device_command", { method: "Get.audio" }).catch(() => {});
  }, 10000);

  return {
    arreter() {
      arrete = true;
      clearTimeout(attente);
      clearTimeout(veille);
      clearInterval(relecture);
      stop?.();
    },
  };
}
