/**
 * Rubrique VBAN, reprise de FrontHome : diffusion vers les haut-parleurs, et configurations enregistrées.
 * Une configuration : un « Master » (le son reçu) et une sortie par haut-parleur.
 */

const DEBITS = [44100, 48000, 96000, 192000];
const FORMATS = ["paInt16", "paInt24", "paFloat32"];

const suite = (n) => Array.from({ length: Math.max(0, Math.floor(n) || 0) }, (_, i) => i);
const compte = (n) => `${n} haut-parleur${n > 1 ? "s" : ""}`;
const copie = (x) => JSON.parse(JSON.stringify(x));
const nouveauMaster = () => ({
  type: "receiver", ip: "", nameVban: "Master", channels: 8,
  stream: { format: 2, channels: 2, rate: 48000, output: true, output_device_index: 0, song_local: false, func: "" },
  network: { ip: "", port: 6980 },
});
const nouvelleSortie = (nom) => ({
  type: "send", ip: "", port: 6980, nameVban: nom, retard: 1,
  stream: { channels: 8, format: "paInt16", rate: 48000, func: "None" },
});

export function monter({ box, h, icon, iconButton, liste, routage, toast, ws }) {
  let streams = [];
  let etat = null;
  let choisi = null; // configuration à diffuser
  let cibles = new Set();
  let delai = "";
  let edition = null; // { id, nom, type, description, auto, master, sorties: [{ cle, cfg }] }

  const vif = (texte, onclick, props = {}) => h("button", { class: "bouton vif", onclick, ...props }, texte);
  const bouton = (nomIcone, texte, onclick) => h("button", { class: "bouton", onclick }, nomIcone && icon(nomIcone), texte);
  const actives = () => [etat?.targetIp || []].flat();
  const hautParleurs = (s) => Object.entries(s?.config || {})
    .filter(([, b]) => b?.ip && b.type !== "receiver").map(([cle, b]) => ({ nom: b.nameVban || cle, ip: b.ip }));

  async function agir(action, message) {
    box.inert = true;
    try {
      const reponse = await action();
      if (message) toast(message);
      return reponse ?? true;
    } catch (err) {
      toast(err.message, true);
      return null;
    } finally {
      box.inert = false;
    }
  }

  async function charger() {
    try {
      const recu = await ws("vban");
      if (!box.isConnected) return;
      streams = recu.streams;
      etat = recu.state;
      // La configuration en cours de diffusion, sinon la première.
      const enCours = etat?.server && streams.find((s) => JSON.stringify(s.config) === JSON.stringify(etat.server));
      choisir(streams.find((s) => s.id === choisi?.id) || enCours || streams[0]);
      dessiner();
    } catch (err) {
      box.replaceChildren(h("div", { class: "empty" }, err.message));
    }
  }

  function choisir(s) {
    choisi = s || null;
    const possibles = hautParleurs(choisi).map((x) => x.ip);
    const deja = possibles.filter((ip) => actives().includes(ip));
    cibles = new Set(deja.length ? deja : possibles);
  }

  // ── Diffusion ────────────────────────────────────────────────────────────

  async function diffuser() {
    const recu = await agir(() => ws("vban_select", {
      targets: [...cibles], config: choisi.config, ...(Number(delai) > 0 && { delay: Math.round(Number(delai)) }) }));
    if (!recu) return;
    // HomeCine diffuse même vers un haut-parleur qui n'a pas répondu : il resterait muet sans le dire.
    const muets = (recu.hp || []).filter((x) => !x.pret);
    if (muets.length) toast(`Sans confirmation : ${muets.map((x) => `${x.nom} (${x.ip})`).join(", ")}`, true);
    else toast("Diffusion lancée");
    charger();
  }

  function carteDiffusion() {
    const possibles = hautParleurs(choisi);
    return h("section", { class: "carte" },
      h("div", { class: "carte-tete" },
        h("div", { class: "text" }, h("h2", {}, etat ? "En diffusion" : "Arrêté"),
          h("div", { class: "sub" }, etat ? `Vers ${actives().join(", ")}` : "Aucun haut-parleur actif")),
        etat && bouton("mdi:stop", "Arrêter", async () => {
          if (confirm("Arrêter la diffusion VBAN ?") && await agir(() => ws("vban_stop"), "Diffusion arrêtée")) charger();
        })),
      streams.length ? [
        h("div", { class: "ligne" }, h("span", { class: "nom" }, "Configuration"),
          liste("Configuration", streams.map((s) => [String(s.id), s.name]), String(choisi.id), (id) => {
            choisir(streams.find((s) => String(s.id) === id));
            dessiner();
          })),
        h("div", { class: "barre", role: "group", "aria-label": "Haut-parleurs", style: "margin: 10px 0" }, possibles.length
          ? possibles.map((x) => h("button", { class: "bouton", "aria-pressed": String(cibles.has(x.ip)), title: x.ip, onclick: () => {
            if (!cibles.delete(x.ip)) cibles.add(x.ip);
            dessiner();
          } }, `${x.nom}${actives().includes(x.ip) ? " · actif" : ""}`))
          : h("span", { class: "note" }, "Aucun haut-parleur dans cette configuration.")),
        h("div", { class: "formulaire" },
          champ("Attente des haut-parleurs (ms)", delai, (v) => { delai = v; }, { type: "number", min: 0, max: 20000, placeholder: "3000" })),
        vif("Diffuser", diffuser, { disabled: !cibles.size }),
      ] : h("p", { class: "note" }, "Créez d'abord une configuration."));
  }

  // ── Configurations ───────────────────────────────────────────────────────

  function ouvrir(s) {
    // Rien n'est complété dans une configuration existante : l'enregistrer ne change que ce qu'on a touché.
    const { Master = nouveauMaster(), ...reste } = copie(s?.config || {});
    edition = {
      id: s?.id, nom: s?.name || "", type: s?.type || "send", description: s?.description || "", auto: Boolean(s?.isStarting),
      master: { ...Master, channels: Master.channels ?? Master.channel_use_master?.length, stream: Master.stream || {}, network: Master.network || {} },
      sorties: s ? Object.entries(reste).map(([cle, cfg]) => ({ cle, cfg: { ...cfg, stream: cfg.stream || {} } }))
        : [{ cle: "CH1", cfg: nouvelleSortie("CH1") }],
    };
    dessiner();
  }

  function carteConfigurations() {
    return h("section", { class: "carte" },
      h("div", { class: "carte-tete" }, h("h2", {}, "Configurations"), bouton("mdi:plus", "Nouvelle", () => ouvrir())),
      streams.length ? streams.map((s) => h("div", { class: "hp ligne" },
        h("div", { class: "text" }, h("div", { class: "line title" }, s.name),
          h("div", { class: "line sub" }, [compte(hautParleurs(s).length), s.isStarting && "démarrage auto", s.description].filter(Boolean).join(" · "))),
        iconButton("mdi:pencil", `Modifier ${s.name}`, () => ouvrir(s)),
        iconButton("mdi:delete-outline", `Supprimer ${s.name}`, async () => {
          if (confirm(`Supprimer la configuration « ${s.name} » ?`)
            && await agir(() => ws("vban_delete", { stream_id: s.id }), "Configuration supprimée")) charger();
        }))) : h("p", { class: "note" }, "Aucune configuration enregistrée."));
  }

  function champ(nom, valeur, change, props = {}) {
    const input = h("input", { class: "champ", value: String(valeur ?? ""), oninput: () => change(input.value), ...props });
    return h("label", {}, nom, input);
  }
  /** Champ relié à `objet[cle]`. */
  const texte = (nom, objet, cle, props) => champ(nom, objet[cle], (v) => { objet[cle] = v; }, props);
  const nombre = (nom, objet, cle, props) => champ(nom, objet[cle], (v) => { objet[cle] = v === "" ? undefined : Number(v); }, { type: "number", ...props });
  /** Une valeur enregistrée hors de la liste reste proposée : l'ouvrir ne doit pas la changer. */
  const choix = (nom, objet, cle, valeurs) => h("label", {}, nom, liste(nom,
    [...new Set([...valeurs, objet[cle]])].map((v) => [String(v), v == null ? "—" : String(v)]), String(objet[cle]),
    (v) => { objet[cle] = valeurs.find((x) => String(x) === v) ?? objet[cle]; }));
  const interrupteur = (nom, objet, cle) => h("button", { class: "bouton", "aria-pressed": String(Boolean(objet[cle])), onclick: (e) => {
    objet[cle] = !objet[cle];
    e.currentTarget.setAttribute("aria-pressed", String(objet[cle]));
  } }, nom);
  const canauxDe = (cfg) => cfg.channel_use_master || suite(cfg.stream.channels ?? cfg.channels);

  /** Configuration à envoyer, ou une erreur lisible. */
  function assembler() {
    const cles = edition.sorties.map((s) => s.cle.trim());
    if (!edition.nom.trim()) throw new Error("Donnez un nom à la configuration");
    if (cles.some((c) => !c || c === "Master")) throw new Error("Chaque haut-parleur doit avoir un nom, autre que « Master »");
    if (new Set(cles).size < cles.length) throw new Error("Deux haut-parleurs ont le même nom");
    if (!(edition.master.channels >= 1)) throw new Error("Indiquez le nombre de canaux du son reçu");
    const master = copie(edition.master);
    if (master.channel_use_master?.length !== master.channels) master.channel_use_master = suite(master.channels);
    const config = { Master: master };
    edition.sorties.forEach(({ cfg }, i) => {
      const c = copie(cfg);
      c.nameVban = c.nameVban || cles[i];
      c.channel_use_master = canauxDe(c);
      if (!c.channel_use_master.length) throw new Error(`« ${cles[i]} » ne joue aucun canal`);
      // HomeCine et l'enceinte lisent le nombre de canaux aux deux endroits.
      c.channels = c.stream.channels = c.channel_use_master.length;
      config[cles[i]] = c;
    });
    return config;
  }

  async function enregistrer() {
    const { id, nom, type, description, auto } = edition;
    const cree = await agir(async () => ws("vban_save", {
      ...(id != null && { replaces: id }),
      stream: { name: nom.trim(), type, description: description.trim(), isStarting: auto, config: assembler() },
    }), "Configuration enregistrée");
    if (cree == null) return;
    if (choisi?.id === id) choisi = { id: cree };
    edition = null;
    charger();
  }

  function carteSortie(s, i) {
    const { cfg } = s;
    const canaux = h("div", {});
    const montrer = (map) => {
      cfg.channel_use_master = map;
      canaux.replaceChildren(h("div", {}, routage(map, edition.master.channels || 1, 32, montrer)));
    };
    const avance = h("details", { ontoggle: () => {
      if (avance.open && !canaux.firstChild) montrer(canauxDe(cfg));
    } }, h("summary", {}, "Options avancées et canaux"),
    h("div", { class: "formulaire" },
      texte("Nom du flux", cfg, "nameVban"), choix("Format", cfg.stream, "format", FORMATS), choix("Fréquence (Hz)", cfg.stream, "rate", DEBITS),
      nombre("Retard (ms)", cfg, "retard", { min: 0 }), texte("Func", cfg.stream, "func")),
    canaux);
    return h("section", { class: "carte" },
      h("div", { class: "carte-tete" }, h("h3", {}, `Haut-parleur ${i + 1}`),
        iconButton("mdi:delete-outline", `Retirer le haut-parleur ${i + 1}`, () => { edition.sorties.splice(i, 1); dessiner(); })),
      h("div", { class: "formulaire" },
        texte("Nom", s, "cle"), texte("Adresse IP", cfg, "ip", { inputmode: "decimal" }), nombre("Port", cfg, "port", { min: 1, max: 65535 })),
      avance);
  }

  function dessinerEdition() {
    const { master } = edition;
    box.replaceChildren(
      h("div", { class: "barre" },
        bouton("mdi:arrow-left", "Annuler", () => { edition = null; dessiner(); }),
        h("h2", { style: "margin: 0" }, edition.id != null ? "Modifier la configuration" : "Nouvelle configuration"),
        vif("Enregistrer", enregistrer)),
      h("div", { class: "cartes" },
        h("section", { class: "carte" }, h("h2", { style: "margin: 0" }, "Général"),
          h("div", { class: "formulaire" }, texte("Nom", edition, "nom"), texte("Description", edition, "description"),
            choix("Type", edition, "type", ["send", "receiver"])),
          interrupteur("Démarrage auto", edition, "auto")),
        h("section", { class: "carte" }, h("h2", { style: "margin: 0" }, "Son reçu (Master)"),
          h("div", { class: "formulaire" },
            texte("Nom du flux", master, "nameVban"), texte("IP de l'émetteur", master, "ip", { inputmode: "decimal" }),
            nombre("Canaux", master, "channels", { min: 1 }),
            champ("IP d'écoute (vide : toutes)", [master.network.ip ?? []].flat().join(", "), (v) => {
              const ips = v.split(",").map((x) => x.trim()).filter(Boolean);
              master.network.ip = ips.length > 1 ? ips : ips[0] || "";
            }),
            nombre("Port d'écoute", master.network, "port", { min: 1, max: 65535 })),
          h("details", {}, h("summary", {}, "Options avancées"),
            h("div", { class: "formulaire" },
              choix("Fréquence (Hz)", master.stream, "rate", DEBITS),
              champ("Format (2, paInt16…)", master.stream.format, (v) => { master.stream.format = /^\d+$/.test(v) ? Number(v) : v; }),
              nombre("Canaux du flux", master.stream, "channels", { min: 1 }),
              nombre("Carte de sortie (numéro)", master.stream, "output_device_index"), texte("Func", master.stream, "func")),
            h("div", { class: "barre" }, interrupteur("Sortie", master.stream, "output"), interrupteur("Lecture locale", master.stream, "song_local")))),
        edition.sorties.map(carteSortie)),
      h("div", { class: "barre", style: "margin-top: 14px" }, bouton("mdi:plus", "Ajouter un haut-parleur", () => {
        let n = edition.sorties.length + 1;
        while (edition.sorties.some((s) => s.cle === `CH${n}`)) n += 1;
        edition.sorties.push({ cle: `CH${n}`, cfg: nouvelleSortie(`CH${n}`) });
        dessiner();
      })));
  }

  function dessiner() {
    if (edition) dessinerEdition();
    else box.replaceChildren(h("div", { class: "cartes" }, carteDiffusion(), carteConfigurations()));
  }

  charger();
  return { arreter() {} };
}
