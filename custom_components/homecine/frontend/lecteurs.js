/** Rubrique Lecteurs, reprise de FrontHome : état, démarrage et configuration, en lecture seule. */

const SORTIES = { StreamOutFifo: "FIFO Snapcast", localStream: "Carte son du serveur", vban: "VBAN", sendVban: "VBAN" };
const ouiNon = (v) => (v == null ? null : v === true || v === "true" || v === 1 ? "Oui" : "Non");
const avec = (v, unite) => (v == null || v === "" ? null : `${v} ${unite}`);

/** Une date dépassée n'est pas une alerte : HomeCine renouvelle le jeton au démarrage du lecteur. */
const compte = (c) => c && (!c.connected ? "Déconnecté" : c.verified ? "Connecté" : "Non vérifié");

export function monter({ box, h, icon, sourceOf, etatDe, arretVoulu, toast, ws }) {
  let lecteurs = [];
  let filtre = null;
  let dessines = ""; // qui était actif au dernier dessin
  const ouverts = new Set();
  const enCours = new Set();

  const resume = h("p", { class: "note" });
  const types = h("div", { class: "chips" });
  const cartes = h("div", { class: "cartes" });
  const recherche = h("input", { type: "search", class: "search", placeholder: "Rechercher un lecteur",
    "aria-label": "Rechercher un lecteur", oninput: () => dessiner() });

  /** Home Assistant suit l'état en direct ; à défaut, celui lu avec la liste. */
  const actif = (l) => {
    const etat = etatDe(l.id);
    return !etat || etat === "unavailable" ? l.alive : etat !== "off";
  };
  const actifs = () => lecteurs.filter(actif).map((l) => l.id).join();

  async function charger() {
    try {
      lecteurs = await ws("player_configs");
      if (!recherche.isConnected) box.replaceChildren(resume, recherche, types, cartes);
      dessiner();
    } catch (err) {
      if (recherche.isConnected) toast(err.message, true);
      else box.replaceChildren(h("div", { class: "empty" }, err.message));
    }
  }

  async function alimenter(l, on) {
    enCours.add(l.id);
    dessiner();
    if (!on) arretVoulu();
    try {
      await ws("player_power", { player_id: l.id, on });
      toast(`${l.name} : ${on ? "démarrage demandé" : "arrêté"}`);
    } catch (err) {
      toast(err.message, true);
    }
    enCours.delete(l.id);
    await charger();
  }

  const note = (texte) => h("p", { class: "note", style: "margin: 10px 0 0" }, texte);
  const lignes = (champs) => champs.filter(([, v]) => v != null && v !== "").map(([nom, v]) =>
    h("div", { class: "ligne" }, h("span", { class: "nom" }, nom), h("span", { style: "min-width: 0; overflow-wrap: anywhere" }, String(v))));

  function carte(l) {
    const c = l.config;
    const { StreamOutFifo: fifo, localStream: local, vban, input: entree, output: sortie } = c;
    const [source, nomIcone] = sourceOf(l.type);
    const on = actif(l);
    const surFifo = c.typeStream === "StreamOutFifo";
    const details = h("details", { open: ouverts.has(l.id), ontoggle: () => {
      if (details.open) ouverts.add(l.id);
      else ouverts.delete(l.id);
    } }, h("summary", {}, "Configuration"), lignes([
      ["Numéro", l.id],
      ["Démarrage auto", ouiNon(l.autostart)],
      ["Jeton jusqu'au", l.account?.expiresAt && new Date(l.account.expiresAt).toLocaleString("fr-FR")],
      ...(surFifo ? [["Chemin", fifo["path-audio"]], ["Fréquence", avec(fifo.rate, "Hz")], ["Profondeur", avec(fifo.bits, "bits")]] : []),
      ...(c.typeStream === "localStream" ? [["Carte (numéro)", local.output_device_index], ["Chemin", local["path-audio"]]] : []),
      ...(c.typeStream === "vban" ? [["Destination", vban.dest_ip && `${vban.dest_ip}:${vban.dest_port}`], ["Nom du flux", vban.stream_name]] : []),
      ["Entrée", entree.pcm_device],
      ["Son capté", entree.rate && `${entree.rate} Hz, ${entree.channels} canaux, période ${entree.periodsize}`],
      ["Disposition", sortie.layout],
      ["Gain", avec(sortie.master_gain_db, "dB")],
      ["Débit", avec(c.bitrate, "kbit/s")],
      ["Qualité", c.quality],
      ["Type d'appareil", c["device-type"]],
      ["Backend", c.backend],
      ["Dossier audio", c["path-audio"]],
      ["Tampon", avec(c.frames_per_buffer, "trames")],
      ["Normalisation", ouiNon(c["enable-volume-normalisation"])],
      ["Répétition", ouiNon(c.repeat)],
      ["Aléatoire", ouiNon(c.shuffle)],
    ]));
    return h("section", { class: "carte" },
      h("div", { class: "carte-tete" }, icon(nomIcone),
        h("div", { class: "text", style: "margin-left: 8px" }, h("h2", { class: "line" }, l.name || "Sans nom"), h("div", { class: "sub" }, source)),
        h("span", { class: `etat${on ? " vif" : ""}` }, on ? "Actif" : "Arrêté")),
      lignes([
        ["Sortie", surFifo && l.fifo?.label ? `${l.fifo.label} (FIFO)` : SORTIES[c.typeStream] || c.typeStream],
        ["Audio", surFifo && [fifo.config, avec(fifo.channels, "canaux")].filter(Boolean).join(" · ") || null],
        ["Volume initial", avec(c["initial-volume"] ?? c.volume, "%")],
        ["Égaliseur", l.eq || "Aucun"],
        ["Compte", compte(l.account)],
        // Absent vaut « à distance », comme sur le serveur.
        ["Visible", l.type === "spotify" ? (ouiNon(c.login) === "Non" ? "À la maison seulement" : "À la maison et à distance") : null],
      ]),
      l.account && !l.account.connected && note("Compte à reconnecter dans FrontHome."),
      surFifo && l.fifo && !l.fifo.exists && note("Le FIFO n'existe pas sur le disque : à recréer dans FrontHome."),
      surFifo && l.fifo?.exists && !l.fifo.enabled && note("Le FIFO est désactivé : Snapcast ne le lit pas."),
      details,
      h("button", { class: `bouton${on ? "" : " vif"}`, style: "margin-top: 8px", disabled: enCours.has(l.id), onclick: () => alimenter(l, !on),
        "aria-label": `${on ? "Arrêter" : "Démarrer"} ${l.name}` }, icon(on ? "mdi:stop" : "mdi:play"), on ? "Arrêter" : "Démarrer"));
  }

  function dessiner() {
    dessines = actifs();
    const presents = [...new Set(lecteurs.map((l) => l.type))];
    if (!presents.includes(filtre)) filtre = null;
    const n = lecteurs.filter(actif).length;
    resume.textContent = `${lecteurs.length} lecteur${lecteurs.length > 1 ? "s" : ""}, ${n} actif${n > 1 ? "s" : ""}. Pour créer ou modifier un lecteur : FrontHome.`;
    const puce = (type, texte) => h("button", { class: "chip", "aria-pressed": String(filtre === type),
      onclick: () => { filtre = type; dessiner(); } }, texte);
    types.replaceChildren(...(presents.length > 1 ? [puce(null, "Tous"), ...presents.map((t) => puce(t, sourceOf(t)[0]))] : []));
    const q = recherche.value.trim().toLowerCase();
    const vus = lecteurs.filter((l) => (!filtre || l.type === filtre)
      && [l.id, l.name, l.type, sourceOf(l.type)[0]].some((x) => String(x ?? "").toLowerCase().includes(q)));
    cartes.replaceChildren(...(vus.length ? vus.map(carte) : [h("div", { class: "empty" }, "Aucun lecteur")]));
  }

  charger();
  return {
    arreter() {},
    etats() { if (actifs() !== dessines) dessiner(); },
  };
}
