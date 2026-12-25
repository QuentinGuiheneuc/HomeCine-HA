/**
 * Rubrique Snapcast, reprise de FrontHome (page Snap) : groupes, flux, volumes, routage.
 * L'état complet revient de HomeCine après chaque changement ; la page se redessine avec.
 */

/** Le client des visuels (client.py) : ce n'est pas une enceinte. */
const VISUELS = "homecine-ha";

export function monter({ box, h, icon, iconButton, slider, toast, ws, hass }) {
  let etat = null;
  let vu = "";
  let arrete = false;
  let stop = null;
  let attente = null;
  const ouverts = new Set(); // routages dépliés

  const envoyer = (method, params = {}) =>
    ws("snap_command", { method, params }).catch((err) => toast(err.message, true));

  const nomHp = (c) => c.config?.name || c.name || c.host?.name || c.id;
  const enceintes = (g) => g.clients.filter((c) => c.id !== VISUELS);
  const nomGroupe = (g) => g.name || enceintes(g).map(nomHp).join(", ");
  const enLigne = (g) => enceintes(g).filter((c) => c.connected);
  const volume = (c) => Number(c.config?.volume?.percent ?? 0);
  const muet = (c) => Boolean(c.config?.volume?.muted);
  const moyenne = (g) => enLigne(g).reduce((s, c) => s + volume(c), 0) / (enLigne(g).length || 1);

  function regler(c, percent, muted = muet(c)) {
    c.config = { ...c.config, volume: { percent, muted } };
    envoyer("Client.SetVolume", { id: c.id, volume: { percent, muted } });
  }

  /** Snapcast n'a pas de volume de groupe : chacun suit en proportion, les écarts restent. */
  function reglerGroupe(g, cible) {
    const moy = moyenne(g);
    if (cible === Math.round(moy)) return;
    for (const c of enLigne(g)) {
      const v = volume(c);
      regler(c, Math.round(cible < moy ? (v * cible) / moy : v + ((100 - v) * (cible - moy)) / (100 - moy)));
    }
  }

  function deplacer(c, g, vers) {
    if (vers === "seul") {
      envoyer("Group.SetClients", { id: g.id, clients: g.clients.filter((x) => x !== c).map((x) => x.id) });
    } else if (vers !== g.id) {
      envoyer("Client.SetGroup", { id: c.id, group: vers });
    }
  }

  function liste(label, options, valeur, onchange, cle) {
    const s = h("select", { class: "champ", "aria-label": label, "data-cle": cle,
      onchange: () => { onchange(s.value); s.blur(); } },
    options.map(([value, texte]) => h("option", { value }, texte)));
    s.value = valeur;
    return s;
  }

  function curseur(label, valeur, envoi) {
    const input = slider(label, envoi);
    const texte = h("span", { class: "valeur" }, `${valeur} %`);
    input.addEventListener("input", () => { texte.textContent = `${input.value} %`; });
    input._set(valeur);
    return [input, texte];
  }

  const son = (coupe, qui, onclick, cle) => iconButton(
    coupe ? "mdi:volume-off" : "mdi:volume-high",
    coupe ? `Rétablir le son de ${qui}` : `Couper le son de ${qui}`, onclick, { "data-cle": cle });

  /** Quel canal du flux joue chaque sortie de l'enceinte. */
  function routage(c, g) {
    const flux = etat.streams.find((s) => s.id === g.stream_id);
    const canaux = Number(flux?.uri?.query?.sampleformat?.split(":")[2]) || 0;
    const sorties = c.device?.channels ?? canaux;
    if (!canaux || !sorties) return null;
    const actuel = c.config?.channel_map;
    const carte = actuel?.length
      ? actuel.slice(0, sorties).map((v) => Math.min(Number(v) || 0, canaux - 1))
      : Array.from({ length: sorties }, (_, i) => Math.min(i, canaux - 1));
    const details = h("details", { open: ouverts.has(c.id), ontoggle: () => {
      if (details.open) ouverts.add(c.id);
      else ouverts.delete(c.id);
    } }, h("summary", {}, "Routage des canaux"),
    carte.map((source, sortie) => h("div", { class: "ligne" },
      h("span", { class: "nom" }, `Sortie ${sortie + 1}`),
      liste(`Canal joué par la sortie ${sortie + 1} de ${nomHp(c)}`,
        Array.from({ length: canaux }, (_, i) => [String(i), `Canal ${i + 1}`]), String(source), (v) => {
          carte[sortie] = Number(v);
          envoyer("Client.SetChannelMap", { id: c.id, channel_map: [...carte] });
        }, `route-${c.id}-${sortie}`))));
    return details;
  }

  function oublier(c) {
    if (confirm(`Oublier « ${nomHp(c)} » ? S'il se reconnecte, il reviendra seul dans un nouveau groupe.`)) {
      envoyer("Server.DeleteClient", { id: c.id });
    }
  }

  function ligneHp(c, g, groupes) {
    const nom = nomHp(c);
    if (!c.connected) {
      return h("div", { class: "hp ligne" },
        h("div", { class: "text" }, h("div", { class: "line title" }, nom), h("div", { class: "sub" }, "Hors ligne")),
        iconButton("mdi:delete-outline", `Oublier ${nom}`, () => oublier(c)));
    }
    return h("div", { class: "hp" },
      h("div", { class: "ligne" },
        h("div", { class: "text" }, h("div", { class: "line title" }, nom), h("div", { class: "line sub" }, c.host?.ip || "")),
        son(muet(c), nom, () => { regler(c, volume(c), !muet(c)); dessiner(true); }, `muet-${c.id}`)),
      h("div", { class: "ligne" }, curseur(`Volume de ${nom}`, volume(c), (v) => regler(c, v))),
      h("div", { class: "ligne" }, h("span", { class: "nom" }, "Groupe"),
        liste(`Groupe de ${nom}`, [
          ...groupes.map((x) => [x.id, x === g ? "Ce groupe" : nomGroupe(x)]),
          ...(g.clients.length > 1 ? [["seul", "Seul, à part"]] : []),
        ], g.id, (vers) => deplacer(c, g, vers), `groupe-${c.id}`)),
      routage(c, g));
  }

  function carteGroupe(g, groupes) {
    const nom = nomGroupe(g);
    return h("section", { class: "carte" },
      h("div", { class: "carte-tete" }, h("h2", { class: "line" }, nom),
        iconButton("mdi:pencil", `Renommer ${nom}`, () => {
          const neuf = prompt("Nom du groupe", g.name || "");
          if (neuf !== null) envoyer("Group.SetName", { id: g.id, name: neuf.trim() });
        }),
        enceintes(g).length > 1 && iconButton("mdi:call-split", `Séparer les enceintes de ${nom}`, () => {
          if (confirm(`Séparer les enceintes de « ${nom} » ? Chacune garde le flux actuel.`)) envoyer("Group.Delete", { id: g.id });
        }),
        son(g.muted, `tout le groupe ${nom}`, () => {
          g.muted = !g.muted;
          envoyer("Group.SetMute", { id: g.id, mute: g.muted });
          dessiner(true);
        }, `muet-${g.id}`)),
      h("div", { class: "ligne" }, h("span", { class: "nom" }, "Son joué"),
        liste(`Son joué par ${nom}`, etat.streams.map((s) => [s.id, `${s.id}${s.status === "playing" ? " · en lecture" : ""}`]),
          g.stream_id, (v) => envoyer("Group.SetStream", { id: g.id, stream_id: v }), `flux-${g.id}`)),
      enLigne(g).length > 1 && h("div", { class: "ligne" }, h("span", { class: "nom" }, "Volume"),
        curseur(`Volume du groupe ${nom}`, Math.round(moyenne(g)), (v) => { reglerGroupe(g, v); dessiner(true); })),
      enceintes(g).map((c) => ligneHp(c, g, groupes)));
  }

  /** Redessiner pendant un geste le casserait : on attend qu'il finisse. */
  const occupe = () => box.getRootNode().activeElement?.tagName === "SELECT"
    || [...box.querySelectorAll("input[type=range]")].some((i) => i._held);

  function dessiner(force = false) {
    clearTimeout(attente);
    if (!force && occupe()) {
      attente = setTimeout(dessiner, 300);
      return;
    }
    const cle = box.getRootNode().activeElement?.dataset?.cle;
    const visibles = etat.group.filter((g) => enceintes(g).length);
    const groupes = visibles.filter((g) => enLigne(g).length);
    const absents = visibles.filter((g) => !enLigne(g).length).flatMap(enceintes);
    box.replaceChildren(
      h("div", { class: "barre" },
        h("span", { class: "sub" }, `${groupes.reduce((n, g) => n + enLigne(g).length, 0)} enceintes en ligne · ${etat.streams.length} flux`),
        h("button", { class: "bouton fin", onclick: () => {
          if (!confirm("Remettre les groupes, noms, flux et volumes enregistrés par HomeCine ?")) return;
          ws("snap_restore").then(() => toast("Configuration restaurée"), (err) => toast(err.message, true));
        } }, icon("mdi:history"), "Restaurer")),
      groupes.length
        ? h("div", { class: "cartes" }, groupes.map((g) => carteGroupe(g, groupes)))
        : h("div", { class: "empty" }, "Aucune enceinte Snapcast en ligne"),
      ...(absents.length ? [h("section", { class: "carte", style: "margin-top: 14px" },
        h("div", { class: "carte-tete" }, h("h2", {}, "Hors ligne"),
          h("button", { class: "bouton", onclick: () => {
            if (confirm("Oublier toutes les enceintes hors ligne ?")) envoyer("Server.DeleteDisconnected");
          } }, "Tout oublier")),
        absents.map((c) => ligneHp(c)))] : []));
    if (cle) box.querySelector(`[data-cle="${CSS.escape(cle)}"]`)?.focus();
  }

  function recevoir(msg) {
    if (msg.error) {
      if (msg.method) {
        toast(`Refusé : ${msg.error}`, true);
      } else {
        vu = "";
        etat = null;
        clearTimeout(attente);
        box.replaceChildren(h("div", { class: "empty" }, `${msg.error}. Nouvel essai…`));
      }
      return;
    }
    if (!Array.isArray(msg.group)) return;
    const brut = JSON.stringify(msg);
    if (brut === vu) return; // HomeCine renvoie l'état toutes les 60 s, changé ou non
    vu = brut;
    etat = msg;
    dessiner();
  }

  hass().connection.subscribeMessage(recevoir, { type: "homecine/snap" }).then((fin) => {
    stop = fin;
    if (arrete) fin();
  }, (err) => box.replaceChildren(h("div", { class: "empty" }, err.message || "Snapcast indisponible")));

  return {
    arreter() {
      arrete = true;
      clearTimeout(attente);
      stop?.();
    },
  };
}
