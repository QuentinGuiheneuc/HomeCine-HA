/**
 * Page HomeCine pour Home Assistant : bibliothèque, lecteurs, file d'attente.
 *
 * Aucune dépendance ni étape de build. L'état des lecteurs vient des entités
 * `media_player` ; la bibliothèque passe par les commandes `homecine/*` (panel.py).
 */

const NAV = [
  ["home", "Accueil", "mdi:home"],
  ["search", "Recherche", "mdi:magnify"],
  ["artists", "Artistes", "mdi:account-music"],
  ["albums", "Albums", "mdi:album"],
  ["tracks", "Titres", "mdi:music-note"],
  ["playlists", "Playlists", "mdi:playlist-music"],
  ["categories", "Dossiers et genres", "mdi:folder-music"],
  ["liked", "J'aime", "mdi:heart"],
  ["lecteurs", "Lecteurs", "mdi:music-box-multiple"],
  ["snapcast", "Snapcast", "mdi:speaker-wireless"],
  ["appareils", "Appareils", "mdi:speaker-multiple"],
  ["vban", "VBAN", "mdi:lan-connect"],
  ["eq", "Égaliseur", "mdi:equalizer"],
  ["visuals", "Visuels", "mdi:waveform"],
];
/** Rubriques dans leur propre fichier (`<nom>.js`), chargé à l'ouverture. */
const MODULES = ["lecteurs", "snapcast", "appareils", "vban", "eq", "visuals"];
const TITLES = Object.fromEntries(NAV);
const SOURCES = {
  fileplayer: ["Fichiers", "mdi:folder-music"],
  spotify: ["Spotify", "mdi:spotify"],
  deezer: ["Deezer", "mdi:music-circle"],
  youtube: ["YouTube", "mdi:youtube"],
  soundcloud: ["SoundCloud", "mdi:soundcloud"],
  tidal: ["Tidal", "mdi:waves"],
  playlist: ["Maison", "mdi:playlist-music"],
  controlinput: ["Entrée ligne", "mdi:audio-input-rca"],
  radio: ["Radio", "mdi:radio"],
};
const ICONS = {
  track: "mdi:music-note",
  album: "mdi:album",
  artist: "mdi:account-music",
  playlist: "mdi:playlist-music",
  category: "mdi:folder-music",
};
const TYPE_OF = {
  artists: "artist", albums: "album", playlists: "playlist", categories: "category",
  tracks: "track", liked: "track",
};
const KIND_OF = { artist: "artists", album: "albums", playlist: "playlists", category: "categories" };
// Bits de MediaPlayerEntityFeature
const F = { SEEK: 2, VOLUME: 4, PREV: 16, NEXT: 32, SHUFFLE: 32768, REPEAT: 262144 };

const sourceOf = (id) => SOURCES[id] || [id, "mdi:music"];

/** Crée un élément. Les textes passent par textContent : jamais d'HTML venu du serveur. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "class") el.className = value;
    else el.setAttribute(key, value === true ? "" : value);
  }
  el.append(...children.flat(Infinity).filter((c) => c != null && c !== false));
  return el;
}
const icon = (name) => h("ha-icon", { icon: name, "aria-hidden": "true" });
const iconButton = (name, label, onclick, props = {}) =>
  h("button", { class: "icon", "aria-label": label, title: label, onclick, ...props }, icon(name));
const peindreCoeur = (bouton, aime) => {
  bouton.setAttribute("aria-pressed", String(Boolean(aime)));
  bouton.replaceChildren(icon(aime ? "mdi:heart" : "mdi:heart-outline"));
};
/** Ligne sous un titre, avec l'étiquette de ceux que l'aléatoire intelligent a glissés. */
const sousTitre = (suggested, text) => [
  suggested && h("span", { class: "suggestion", title: "Titre glissé par l'aléatoire intelligent" },
    icon("mdi:creation"), h("span", {}, "Suggestion")),
  text,
].filter(Boolean);

function time(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return "";
  const s = Math.max(0, Math.round(seconds));
  const min = Math.floor(s / 60) % 60;
  const hours = Math.floor(s / 3600);
  const pad = (n) => String(n).padStart(2, "0");
  return hours ? `${hours}:${pad(min)}:${pad(s % 60)}` : `${min}:${pad(s % 60)}`;
}

/** Liste déroulante. `options` : [valeur, texte][] ; `cle` la retrouve après un nouveau dessin. */
function liste(label, options, valeur, onchange, cle) {
  const s = h("select", { class: "champ", "aria-label": label, "data-cle": cle,
    onchange: () => { s.blur(); onchange(s.value); } },
  options.map(([value, texte]) => h("option", { value }, texte)));
  s.value = valeur;
  return s;
}

/** Canal source de chaque sortie, avec ajout et retrait de sorties ; `change` reçoit la nouvelle liste. */
function routage(carte, sources, max, change) {
  return [
    carte.map((source, sortie) => h("div", { class: "ligne" },
      h("span", { class: "nom" }, `Sortie ${sortie + 1}`),
      liste(`Canal joué par la sortie ${sortie + 1}`,
        Array.from({ length: Math.max(sources, source + 1) }, (_, i) => [String(i), `Canal ${i + 1}`]), String(source),
        (v) => change(carte.map((x, i) => (i === sortie ? Number(v) : x)))),
      iconButton("mdi:close", `Retirer la sortie ${sortie + 1}`, () => change(carte.filter((_, i) => i !== sortie))))),
    carte.length < max && h("button", { class: "bouton", onclick: () => change([...carte, 0]) },
      icon("mdi:plus"), "Sortie"),
  ];
}

class HomeCinePanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._players = [];
    this._providers = [];
    this._source = null; // filtre de source, null = toutes
    this._stack = [{ view: "home" }];
    this._queues = {};
    this._likes = {};
    this._covers = new Map(); // chemin → promesse d'URL locale
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) this._start();
    else this._onState();
  }

  set narrow(narrow) {
    this.toggleAttribute("narrow", narrow);
  }

  connectedCallback() {
    this._timer = setInterval(() => this._tick(), 1000);
    if (this._shell && !this._unsubscribe) this._subscribe();
    if (this._shell && MODULES.includes(this._stack[0].view)) this._render();
  }

  disconnectedCallback() {
    clearInterval(this._timer);
    this._stopModule();
    this._unsubscribe?.();
    this._unsubscribe = null;
    for (const cover of this._covers.values()) cover.then((url) => url && URL.revokeObjectURL(url));
    this._covers.clear();
  }

  // ── Échanges avec Home Assistant ─────────────────────────────────────────

  _ws(type, data = {}) {
    return this._hass.callWS({ type: `homecine/${type}`, ...data });
  }

  _library(kind, data = {}) {
    return this._ws("library", { kind, ...data });
  }

  async _start() {
    this._buildShell();
    this._onState();
    this._subscribe();
    try {
      this._players = await this._ws("players");
      this._selectInitial();
      this._providers = (await this._library("providers")).filter((p) => p.active || p.public);
    } catch (err) {
      this._toast(err.message, true);
    }
    this._render();
    this._onState();
  }

  async _subscribe() {
    // Pris tout de suite : connectedCallback et _start ne doivent pas s'abonner deux fois.
    let stop;
    let cancelled = false;
    this._unsubscribe = () => { cancelled = true; stop?.(); };
    try {
      stop = await this._hass.connection.subscribeMessage(
        (msg) => this._onMessage(msg), { type: "homecine/subscribe" });
      if (cancelled) stop();
    } catch {
      this._unsubscribe = null; // la page marche sans, seule la file ne bouge plus seule
    }
  }

  _onMessage(msg) {
    if (msg.method === "Lecteur.Queue") {
      this._queues[msg.id] = msg.queue || [];
      if (msg.id === this._selected?.id) this._renderQueue();
    } else if (msg.method === "Lecteur.Like") {
      this._likes[msg.id] = msg.like;
      if (msg.id === this._selected?.id) this._renderLike();
      const source = this._players.find((p) => p.id === msg.id)?.type;
      this._marquerCoeurs(`${source}:${msg.sourceId}`, msg.like);
    }
  }

  _command(command, params = {}) {
    if (!this._selected) return;
    this._ws("command", { player_id: this._selected.id, command, params })
      .catch((err) => this._toast(err.message, true));
  }

  _service(service, data = {}, player = this._selected) {
    if (!player?.entity_id) return;
    if (["media_pause", "turn_off"].includes(service)) this._demande = null; // arrêt voulu : pas d'alerte
    this._hass.callService("media_player", service, { entity_id: player.entity_id, ...data })
      .catch((err) => this._toast(err.message, true));
  }

  // ── Lecteurs ─────────────────────────────────────────────────────────────

  _state(player) {
    return player?.entity_id ? this._hass.states[player.entity_id] : undefined;
  }

  _selectInitial() {
    const saved = Number(localStorage.getItem("homecine-player"));
    this._select(
      this._players.find((p) => this._state(p)?.state === "playing")
      || this._players.find((p) => p.id === saved)
      || this._players[0]);
  }

  _select(player) {
    if (!player || player.id === this._selected?.id) return;
    this._selected = player;
    localStorage.setItem("homecine-player", player.id);
    this._track = null;
    this._onState();
    this._renderQueue();
    this._module?.suivre?.(player.id);
  }

  /** Une source ne joue que sur un lecteur de son type. */
  _playerFor(source) {
    if (this._selected?.type === source) return this._selected;
    const usable = this._players.filter((p) => p.type === source);
    return usable.find((p) => this._state(p)?.state === "playing")
      || usable.find((p) => this._state(p)?.state !== "off")
      || usable[0];
  }

  async _play(type, item, add = false) {
    const own = item.source === "playlist"; // playlist maison : le serveur répartit
    const player = own ? null : this._playerFor(item.source);
    if (!own && !player) {
      this._toast(`Aucun lecteur ${sourceOf(item.source)[0]} dans HomeCine`, true);
      return;
    }
    const name = item.title || item.name;
    this._toast(add ? `Ajout de « ${name} »…` : `Lecture de « ${name} »…`);
    try {
      const recu = await this._ws("play", {
        media_type: type, item, add, ...(player && { player_id: player.id }),
      });
      if (player) this._select(player);
      const ignores = own && recu?.skipped;
      this._toast(`${add ? "Ajouté à la file" : "Lecture"}${player ? ` · ${player.name}` : ""}${
        ignores ? ` · ${ignores} titre${ignores > 1 ? "s" : ""} non lancé${ignores > 1 ? "s" : ""} (lecteur arrêté ou titre indisponible)` : ""}`,
      Boolean(ignores));
      // HomeCine accepte la demande avant de savoir si le son sort.
      const demande = this._demande = {};
      if (player && !add) {
        const souci = await this._ws("playback_problem", { player_id: player.id });
        if (souci && demande === this._demande) this._toast(souci, true);
      }
    } catch (err) {
      this._toast(err.message, true);
    }
  }

  // ── Structure fixe ───────────────────────────────────────────────────────

  _buildShell() {
    const go = (view) => () => this._open({ view }, true);
    this._navButtons = NAV.map(([view, label, name]) =>
      h("button", { class: "nav", "data-view": view, onclick: go(view) }, icon(name), h("span", {}, label)));

    this._title = h("h1");
    this._back = iconButton("mdi:arrow-left", "Retour", () => this._goBack());
    this._main = h("main", { tabindex: "-1" });
    this._queue = h("aside", { class: "drawer", "aria-label": "File d'attente", hidden: true });
    this._picker = h("aside", { class: "drawer", "aria-label": "Lecteurs", hidden: true });
    this._toastEl = h("div", { class: "toast", role: "status" });

    this._shell = h("div", { class: "shell" },
      h("nav", { "aria-label": "Bibliothèque" },
        h("div", { class: "brand" }, icon("mdi:speaker-multiple"), h("span", {}, "HomeCine")),
        this._navButtons),
      h("header", {},
        iconButton("mdi:menu", "Menu de Home Assistant", () => this.dispatchEvent(
          new CustomEvent("hass-toggle-menu", { bubbles: true, composed: true })), { "data-menu": true }),
        this._back, this._title),
      this._main, this._queue, this._picker, this._buildBar(), this._toastEl);
    this.shadowRoot.append(h("style", {}, STYLE), this._shell);
  }

  _buildBar() {
    const b = this._bar = {};
    b.cover = h("div", { class: "cover" });
    b.title = h("div", { class: "line title" });
    b.artist = h("div", { class: "line sub" });
    b.like = iconButton("mdi:heart-outline", "J'aime", () => this._command("ToggleLike"));
    // Éteint → aléatoire → intelligent (si le lecteur sait le faire) → éteint, comme FrontHome.
    b.shuffle = iconButton("mdi:shuffle", "Aléatoire", () =>
      this._attr("shuffle") && this._attr("smart_shuffle") === false
        ? this._command("SetShuffle", { value: "smart" })
        : this._service("shuffle_set", { shuffle: !this._attr("shuffle") }));
    b.prev = iconButton("mdi:skip-previous", "Précédent", () => this._service("media_previous_track"));
    b.play = iconButton("mdi:play", "Lecture", () => this._togglePlay(), { class: "icon main" });
    b.next = iconButton("mdi:skip-next", "Suivant", () => this._service("media_next_track"));
    b.repeat = iconButton("mdi:repeat", "Répéter", () =>
      this._service("repeat_set", { repeat: this._attr("repeat") === "off" ? "all" : "off" }));
    b.elapsed = h("span", { class: "time" });
    b.total = h("span", { class: "time" });
    b.seek = this._slider("Position dans le titre", (value) =>
      this._service("media_seek", { seek_position: value }));
    b.volume = this._slider("Volume", (value) =>
      this._service("volume_set", { volume_level: value / 100 }));
    b.volumeBox = h("div", { class: "volume" }, icon("mdi:volume-high"), b.volume);
    b.player = h("span", { class: "line" });
    b.picker = h("button", {
      class: "pick", "aria-label": "Choisir le lecteur", onclick: () => this._toggleDrawer("picker"),
    }, icon("mdi:speaker"), b.player);

    return h("footer", {},
      h("div", { class: "now" }, b.cover, h("div", { class: "text" }, b.title, b.artist), b.like),
      h("div", { class: "center" },
        h("div", { class: "transport" }, b.shuffle, b.prev, b.play, b.next, b.repeat),
        h("div", { class: "progress" }, b.elapsed, b.seek, b.total)),
      h("div", { class: "side" }, b.volumeBox, b.picker,
        iconButton("mdi:playlist-play", "File d'attente", () => this._toggleDrawer("queue"))));
  }

  /** Curseur qui ne bouge pas tout seul tant qu'on le tient. */
  _slider(label, send, { min = 0, max = 100, step = 1 } = {}) {
    const input = h("input", { type: "range", min, max, step, value: min, "aria-label": label });
    const paint = () => input.style.setProperty(
      "--fill", `${(100 * (input.value - min)) / (input.max - min || 1)}%`);
    input.addEventListener("input", () => { input._held = true; paint(); });
    input.addEventListener("change", () => {
      input._held = false;
      input._until = Date.now() + 1500; // le temps que l'état revienne du serveur
      send(Number(input.value));
    });
    input._set = (value, max = input.max) => {
      if (input._held || Date.now() < (input._until || 0)) return;
      input.max = max;
      input.value = value;
      paint();
    };
    return input;
  }

  /** Curseur en % suivi de sa valeur. */
  _curseur(label, valeur, envoi) {
    const input = this._slider(label, envoi);
    const texte = h("span", { class: "valeur" }, `${valeur} %`);
    input.addEventListener("input", () => { texte.textContent = `${input.value} %`; });
    input._set(valeur);
    return [input, texte];
  }

  // ── Barre de lecture ─────────────────────────────────────────────────────

  _attr(name) {
    return this._state(this._selected)?.attributes[name];
  }

  _togglePlay() {
    const state = this._state(this._selected)?.state;
    if (state === "off") this._service("turn_on");
    else this._service(state === "playing" ? "media_pause" : "media_play");
  }

  _onState() {
    if (!this._shell) return;
    this.toggleAttribute("light", this._hass.themes?.darkMode === false);

    const state = this._state(this._selected);
    // `hass` change à chaque entité de la maison : ne rien refaire si ce n'est pas la nôtre.
    const all = this._players.map((p) => this._state(p));
    if (this._seen && all.length === this._seen.length && all.every((s, i) => s === this._seen[i])
        && this._seenSelected === this._selected) return;
    this._seen = all;
    this._seenSelected = this._selected;

    const b = this._bar;
    const a = state?.attributes || {};
    const has = (bit) => Boolean((a.supported_features || 0) & bit);
    const off = !state || state.state === "off" || state.state === "unavailable";
    const playing = state?.state === "playing";

    b.title.textContent = a.media_title
      || (state?.state === "unavailable" ? "HomeCine ne répond pas" : off ? "Lecteur arrêté" : "Rien en lecture");
    b.artist.replaceChildren(...sousTitre(a.suggested, a.media_artist));
    b.player.textContent = this._selected?.name || "Aucun lecteur";
    b.cover.replaceChildren(a.entity_picture
      ? h("img", { src: this._hass.hassUrl(a.entity_picture), alt: "" })
      : icon("mdi:music-note"));

    const label = state?.state === "off" ? "Démarrer le lecteur" : playing ? "Pause" : "Lecture";
    b.play.replaceChildren(icon(
      state?.state === "off" ? "mdi:power" : playing ? "mdi:pause" : "mdi:play"));
    b.play.setAttribute("aria-label", label);
    b.play.title = label;
    b.play.disabled = !state || state.state === "unavailable";
    b.prev.disabled = off || !has(F.PREV);
    b.next.disabled = off || !has(F.NEXT);
    b.seek.disabled = off || !has(F.SEEK) || !a.media_duration;
    b.shuffle.hidden = !has(F.SHUFFLE);
    b.repeat.hidden = !has(F.REPEAT);
    b.shuffle.setAttribute("aria-pressed", String(Boolean(a.shuffle)));
    b.shuffle.replaceChildren(icon(a.smart_shuffle ? "mdi:creation" : "mdi:shuffle"));
    b.shuffle.title = a.smart_shuffle ? "Aléatoire intelligent" : "Aléatoire";
    b.shuffle.setAttribute("aria-label", b.shuffle.title);
    b.repeat.setAttribute("aria-pressed", String(Boolean(a.repeat && a.repeat !== "off")));
    b.volumeBox.hidden = !has(F.VOLUME);
    b.volume._set(Math.round((a.volume_level || 0) * 100));

    const track = `${this._selected?.id}|${a.media_title}|${a.media_artist}`;
    if (track !== this._track) {
      this._track = track;
      delete this._likes[this._selected?.id];
      this._renderLike();
      if (a.media_title) {
        this._command("GetLike");
        if (!this._queue.hidden) this._command("GetQueue");
      }
    }
    if (!this._picker.hidden) this._renderPicker();
    this._module?.etats?.();
    if (this._stack.at(-1).view === "home") this._renderPlaying();
    this._tick();
  }

  _tick() {
    if (!this._shell) return;
    const state = this._state(this._selected);
    const a = state?.attributes || {};
    let position = a.media_position;
    if (position != null && state.state === "playing") {
      position += (Date.now() - new Date(a.media_position_updated_at)) / 1000;
    }
    const total = a.media_duration || 0;
    if (position != null && total) position = Math.min(position, total);
    this._bar.elapsed.textContent = time(position);
    this._bar.total.textContent = time(total || undefined);
    this._bar.seek._set(position || 0, total || 100);
  }

  _renderLike() {
    const liked = this._likes[this._selected?.id];
    const b = this._bar.like;
    b.hidden = liked === undefined;
    peindreCoeur(b, liked);
  }

  // ── Volets ───────────────────────────────────────────────────────────────

  _toggleDrawer(name) {
    const target = name === "queue" ? this._queue : this._picker;
    const other = name === "queue" ? this._picker : this._queue;
    other.hidden = true;
    target.hidden = !target.hidden;
    if (target.hidden) return;
    if (name === "queue") {
      this._renderQueue();
      this._command("GetQueue");
    } else {
      this._renderPicker();
    }
  }

  _drawerHead(title, ...actions) {
    return h("div", { class: "drawer-head" }, h("h2", {}, title), actions,
      iconButton("mdi:close", "Fermer", () => { this._queue.hidden = this._picker.hidden = true; }));
  }

  _renderQueue() {
    if (this._queue.hidden) return;
    const queue = this._queues[this._selected?.id];
    const editable = this._selected?.type !== "spotify"; // Spotify ne laisse pas modifier sa file
    this._queue.replaceChildren(
      this._drawerHead("À suivre", editable && queue?.length > 0 && iconButton(
        "mdi:playlist-remove", "Arrêter et vider la file", () => this._command("ClearQueue"))),
      queue?.length
        ? h("div", { class: "rows" }, queue.map((track, index) => this._row(
          { ...track, coverUrl: track.cover_url, durationMs: track.duration_ms },
          editable && [
            index > 0 && iconButton("mdi:arrow-up", "Monter", () =>
              this._command("MoveInQueue", { from: index, to: index - 1 })),
            iconButton("mdi:close", "Retirer", () => this._command("RemoveFromQueue", { index })),
          ])))
        : this._empty(queue ? "La file est vide" : "Chargement…"));
  }

  _renderPicker() {
    this._picker.replaceChildren(this._drawerHead("Lecteurs"),
      h("div", { class: "players" }, this._players.map((p) => this._playerCard(p))));
  }

  _playerCard(player) {
    const state = this._state(player);
    const a = state?.attributes || {};
    const [source, name] = sourceOf(player.type);
    const label = {
      playing: a.media_title, paused: `En pause · ${a.media_title || ""}`, off: "Arrêté",
      unavailable: "Injoignable",
    }[state?.state] || "Rien en lecture";
    const off = state?.state === "off";
    return h("div", { class: "player", "aria-current": String(player.id === this._selected?.id) },
      h("button", { class: "player-main", onclick: () => this._select(player) },
        h("div", { class: "cover" }, a.entity_picture
          ? h("img", { src: this._hass.hassUrl(a.entity_picture), alt: "" }) : icon(name)),
        h("div", { class: "text" },
          h("div", { class: "line title" }, player.name),
          h("div", { class: "line sub" }, `${source} · ${label}`))),
      iconButton("mdi:power", off ? `Démarrer ${player.name}` : `Arrêter ${player.name}`,
        () => this._service(off ? "turn_on" : "turn_off", {}, player),
        { "aria-pressed": String(!off) }));
  }

  // ── Pages ────────────────────────────────────────────────────────────────

  _open(page, root = false) {
    // Sur téléphone, un volet couvre toute la page.
    if (this.hasAttribute("narrow")) this._queue.hidden = this._picker.hidden = true;
    // Gardé pour « Retour » : la liste déjà chargée, à la même hauteur.
    this._stack.at(-1).saved = { nodes: [...this._main.childNodes], scroll: this._main.scrollTop };
    this._stack = root ? [page] : [...this._stack, page];
    this._render();
  }

  _goBack() {
    this._stack.pop();
    this._render();
  }

  _render() {
    const page = this._stack.at(-1);
    const root = this._stack[0].view;
    this._stopModule();
    for (const b of this._navButtons) {
      if (b.dataset.view === root) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    }
    this._back.hidden = this._stack.length < 2;
    this._title.textContent = page.item ? page.item.name : TITLES[page.view];
    if (page.saved) {
      this._main.replaceChildren(...page.saved.nodes);
      this._main.scrollTop = page.saved.scroll;
      delete page.saved;
      return;
    }
    this._main.replaceChildren();
    this._main.scrollTop = 0;
    if (page.view === "home") this._pageHome();
    else if (page.view === "search") this._pageSearch(page);
    else if (page.view === "item") this._pageItem(page);
    else if (MODULES.includes(page.view)) this._pageModule(page.view);
    else this._pageList(page.view);
  }

  _pageHome() {
    this._playing = h("section");
    this._main.append(this._playing);
    this._renderPlaying();
    for (const kind of ["playlists", "albums", "artists"]) {
      const row = h("div", { class: "shelf" }, this._loading());
      const section = h("section", {},
        h("button", { class: "more", onclick: () => this._open({ view: kind }, true) },
          h("h2", {}, TITLES[kind]), icon("mdi:chevron-right")), row);
      this._main.append(section);
      this._load(() => this._library(kind, { sources: this._sourcesFor(kind) }), row, (page) => {
        if (!page.items.length) section.remove();
        else row.replaceChildren(...page.items.map((item) => this._card(TYPE_OF[kind], item)));
      });
    }
  }

  _renderPlaying() {
    if (!this._playing) return;
    const active = this._players.filter((p) => ["playing", "paused"].includes(this._state(p)?.state));
    this._playing.replaceChildren(...(active.length
      ? [h("h2", {}, "En cours"), h("div", { class: "players wide" }, active.map((p) => this._playerCard(p)))]
      : []));
  }

  /** Les playlists maison n'ont ni albums ni artistes jouables. */
  _sourcesFor(kind) {
    if (this._source) return [this._source];
    if (!["albums", "artists"].includes(kind)) return [];
    return this._providers.map((p) => p.source).filter((s) => s !== "playlist");
  }

  _sourceFilter(kind) {
    const usable = this._providers.map((p) => p.source)
      .filter((s) => s !== "playlist" || kind === "playlists");
    if (this._source && !usable.includes(this._source)) this._source = null;
    if (usable.length < 2) return null;
    const chip = (id, label) => h("button", {
      class: "chip",
      "aria-pressed": String(this._source === id),
      onclick: () => { this._source = id; this._render(); },
    }, label);
    return h("div", { class: "chips" }, chip(null, "Tout"), usable.map((s) => chip(s, sourceOf(s)[0])));
  }

  _pageList(kind) {
    // « J'aime » n'a pas de filtre côté serveur.
    if (kind !== "liked") this._main.append(this._sourceFilter(kind) || "");
    const type = TYPE_OF[kind];
    this._endless(type, (page) =>
      this._library(kind, { page, sources: kind === "liked" ? [] : this._sourcesFor(kind) }));
  }

  _pageSearch(page) {
    const results = h("div");
    let latest = 0;
    const run = () => {
      page.q = input.value.trim();
      const mine = latest += 1; // une réponse dépassée par une autre recherche est ignorée
      if (page.q.length < 2) {
        results.replaceChildren(this._empty("Un titre, un artiste, un album ou une playlist"));
        return;
      }
      results.replaceChildren(this._loading());
      const sources = this._source ? [this._source] : [];
      this._load(() => this._library("search", { q: page.q, sources }), results, (found) => {
        if (mine !== latest) return;
        const list = (v) => (Array.isArray(v) ? v : v?.items || []);
        const shelf = (title, type, items) => items.length > 0 && h("section", {}, h("h2", {}, title),
          h("div", { class: "shelf" }, items.map((item) => this._card(type, item))));
        const tracks = list(found.tracks);
        const sections = [
          tracks.length > 0 && h("section", {}, h("h2", {}, "Titres"),
            h("div", { class: "rows" }, tracks.slice(0, 30).map((t) => this._trackRow(t)))),
          shelf("Albums", "album", list(found.albums)),
          shelf("Artistes", "artist", list(found.artists)),
          shelf("Playlists", "playlist", list(found.playlists)),
        ].filter(Boolean);
        results.replaceChildren(...(sections.length ? sections : [this._empty(`Rien pour « ${page.q} »`)]));
      });
    };
    let timer;
    const input = h("input", {
      type: "search", class: "search", placeholder: "Rechercher dans toutes les sources",
      "aria-label": "Rechercher", value: page.q || "",
      oninput: () => { clearTimeout(timer); timer = setTimeout(run, 500); },
    });
    this._main.append(input, this._sourceFilter("search") || "", results);
    if (!page.q) input.focus();
    run();
  }

  _pageItem({ type, item }) {
    const kind = KIND_OF[type];
    const id = String(item.id);
    const spotify = item.source === "spotify"; // le serveur remplace la lecture au lieu d'ajouter
    this._main.append(h("div", { class: "hero" },
      this._cover(type, item.coverUrl),
      h("div", { class: "text" },
        h("h2", {}, item.name),
        h("p", { class: "sub" }, [
          (item.artists || []).join(", "), item.date?.slice(0, 4),
          item.trackCount && `${item.trackCount} titres`, sourceOf(item.source)[0],
        ].filter(Boolean).join(" · ")),
        type !== "category" && h("div", { class: "actions" },
          h("button", { class: "primary", onclick: () => this._play(type, item) }, icon("mdi:play"), "Lire"),
          !spotify && h("button", { class: "secondary", onclick: () => this._play(type, item, true) },
            icon("mdi:playlist-plus"), "Ajouter à la file")))));

    if (type === "artist") {
      const row = h("div", { class: "shelf" }, this._loading());
      const section = h("section", {}, h("h2", {}, "Albums"), row);
      this._main.append(section);
      this._load(() => this._library(kind, { source: item.source, item_id: id, sub: "albums" }), row, (page) => {
        if (!page.items.length) section.remove();
        else row.replaceChildren(...page.items.map((album) => this._card("album", album)));
      });
      this._main.append(h("h2", {}, "Titres"));
    }
    this._endless("track", (page) =>
      this._library(kind, { source: item.source, item_id: id, sub: "tracks", page }));
  }

  _pageModule(name) {
    const box = h("div", { class: `module ${name}` }, this._loading());
    this._main.append(box);
    // Même `?v=` que la page : sinon le navigateur garderait l'ancien fichier après une mise à jour.
    this._load(() => import(`./${name}.js${new URL(import.meta.url).search}`), box, ({ monter }) => {
      if (!box.isConnected) return; // page quittée pendant le chargement
      this._module = monter({
        box, h, icon, iconButton, liste, routage, sourceOf,
        etatDe: (id) => this._state(this._players.find((p) => p.id === id))?.state,
        arretVoulu: () => { this._demande = null; },
        curseur: (...args) => this._curseur(...args),
        // Redessiner pendant un geste le casserait.
        occupe: () => ["SELECT", "INPUT"].includes(this.shadowRoot.activeElement?.tagName)
          && this.shadowRoot.activeElement.type !== "range"
          || [...box.querySelectorAll("input[type=range]")].some((input) => input._held),
        slider: (...args) => this._slider(...args),
        toast: (...args) => this._toast(...args),
        ws: (type, data) => this._ws(type, data),
        hass: () => this._hass,
        playerId: this._selected?.id,
      });
    });
  }

  _stopModule() {
    this._module?.arreter();
    this._module = null;
  }

  // ── Listes ───────────────────────────────────────────────────────────────

  async _load(fetch, target, show) {
    try {
      show(await fetch());
    } catch (err) {
      target.replaceChildren(this._empty(err.message || "Chargement impossible"));
    }
  }

  /** Liste chargée page par page, au défilement. */
  _endless(type, fetchPage) {
    const list = h("div", { class: type === "track" ? "rows" : "grid" });
    const end = h("div", { class: "end" }, this._loading());
    this._main.append(list, end);
    let page = 1;
    let busy = false;
    const next = () => {
      if (busy) return;
      busy = true;
      this._load(() => fetchPage(page), end, (result) => {
        list.append(...result.items.map((item) =>
          (type === "track" ? this._trackRow(item) : this._card(type, item))));
        if (page === 1 && !result.items.length) {
          end.replaceChildren(this._empty("Rien ici pour l'instant"));
        } else if (result.hasMore && result.items.length) {
          page += 1;
          busy = false;
          // Ré-observer relance le chargement si la fin est encore à l'écran.
          observer.unobserve(end);
          observer.observe(end);
        } else {
          end.remove();
        }
      });
    };
    const observer = new IntersectionObserver(
      (entries) => entries.some((e) => e.isIntersecting) && next(),
      { root: this._main, rootMargin: "200px" });
    observer.observe(end);
  }

  _card(type, item) {
    const sub = (item.artists || []).join(", ") || sourceOf(item.source)[0];
    return h("div", { class: `card ${type}` },
      h("button", { class: "card-main", onclick: () => this._open({ view: "item", type, item }) },
        this._cover(type, item.coverUrl),
        h("div", { class: "line title", title: item.name }, item.name),
        h("div", { class: "line sub" }, sub)),
      type !== "category" && iconButton("mdi:play", `Lire ${item.name}`,
        () => this._play(type, item), { class: "icon main float" }));
  }

  /** Le même titre peut être affiché plusieurs fois. */
  _marquerCoeurs(titre, aime) {
    for (const bouton of this._main.querySelectorAll("[data-titre]")) {
      if (bouton.dataset.titre === titre) peindreCoeur(bouton, aime);
    }
  }

  _coeur(track) {
    const titre = `${track.source}:${track.sourceId}`;
    const bouton = iconButton("mdi:heart-outline", "J'aime", async () => {
      const like = bouton.getAttribute("aria-pressed") !== "true";
      bouton.disabled = true;
      try {
        await this._ws("like", { track, like });
        this._marquerCoeurs(titre, like);
        if (this._attr("media_title")) this._command("GetLike"); // c'est peut-être le titre en cours
      } catch (err) {
        this._toast(err.message, true);
      }
      bouton.disabled = false;
    }, { "data-titre": titre });
    peindreCoeur(bouton, track.like);
    return bouton;
  }

  _trackRow(track) {
    const unplayable = track.playable === false;
    return this._row(track, [
      track.sourceId != null && this._coeur(track),
      iconButton("mdi:playlist-plus", "Ajouter à la file", () => this._play("track", track, true),
        { disabled: unplayable }),
    ], unplayable ? null : () => this._play("track", track));
  }

  _row(track, actions, onclick) {
    const body = [
      this._cover("track", track.coverUrl),
      h("div", { class: "text" },
        h("div", { class: "line title" }, track.title || "Sans titre"),
        h("div", { class: "line sub" }, sousTitre(track.suggested,
          [(track.artists || []).join(", "), track.album].filter(Boolean).join(" · ")))),
      track.source && h("span", { class: "src", title: sourceOf(track.source)[0] }, icon(sourceOf(track.source)[1])),
      h("span", { class: "time" }, track.durationMs ? time(track.durationMs / 1000) : ""),
    ];
    return h("div", { class: "row" },
      onclick
        ? h("button", { class: "row-main", onclick, "aria-label": `Lire ${track.title}` }, body)
        : h("div", { class: "row-main" }, body),
      actions);
  }

  _cover(type, url) {
    const box = h("div", { class: "cover" }, icon(ICONS[type]));
    if (!url || url.startsWith("/library/cover/default")) return box;
    const img = h("img", { alt: "", referrerpolicy: "no-referrer" });
    img.addEventListener("load", () => box.replaceChildren(img));
    if (url.startsWith("/library/cover/")) {
      this._whenVisible(box, () => this._localCover(url).then((local) => { if (local) img.src = local; }));
    } else if (/^(https?:)?\/\//.test(url) || url.startsWith("data:image/")) {
      this._whenVisible(box, () => { img.src = url.startsWith("//") ? `https:${url}` : url; });
    }
    return box;
  }

  _whenVisible(el, callback) {
    this._visible ??= new IntersectionObserver((entries) => {
      for (const { isIntersecting, target } of entries) {
        if (!isIntersecting) continue;
        this._visible.unobserve(target);
        target._onVisible();
      }
    }, { rootMargin: "300px" });
    el._onVisible = callback;
    this._visible.observe(el);
  }

  /** Une balise <img> ne peut pas s'authentifier auprès de Home Assistant. */
  _localCover(path) {
    if (!this._covers.has(path)) {
      this._covers.set(path, this._hass
        .fetchWithAuth(`/api/homecine/cover?path=${encodeURIComponent(path)}`)
        .then((r) => (r.ok ? r.blob() : null))
        .then((blob) => blob && URL.createObjectURL(blob))
        .catch(() => null));
    }
    return this._covers.get(path);
  }

  _loading() { return h("div", { class: "empty" }, "Chargement…"); }
  _empty(text) { return h("div", { class: "empty" }, text); }

  _toast(text, error = false) {
    this._toastEl.textContent = text;
    this._toastEl.className = `toast show${error ? " error" : ""}`;
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => { this._toastEl.className = "toast"; }, error ? 10000 : 2500);
  }
}

const STYLE = `
:host {
  --bg: #111113; --panel: #18181b; --raised: #27272a; --line: #2e2e33;
  --text: #f4f4f5; --muted: #a1a1aa; --accent: #00dc82; --on-accent: #052e16; --danger: #f87171;
  color-scheme: dark; scrollbar-color: #52525b transparent;
  /* Hauteur de l'écran, moins les marges de sécurité que HA ajoute autour : son cadre n'a pas
     de hauteur fixe, avec 100% la barre de lecture suivait la longueur de la page. */
  display: block; background: var(--bg);
  height: calc(100dvh - var(--safe-area-inset-top, 0px) - var(--safe-area-inset-bottom, 0px)); color: var(--text);
  font: 14px/1.4 var(--ha-font-family-body, "Public Sans", Roboto, system-ui, sans-serif);
}
:host([light]) {
  --bg: #fafafa; --panel: #ffffff; --raised: #ececef; --line: #e0e0e5;
  --text: #18181b; --muted: #5f5f69; --accent: #007f45; --on-accent: #ffffff; --danger: #b91c1c;
  color-scheme: light; scrollbar-color: #a1a1aa transparent;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
h1, h2, p { margin: 0; }
h1 { font-size: 22px; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
h2 { font-size: 17px; font-weight: 650; }
button { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; text-align: left; }
button:disabled { opacity: .35; cursor: default; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
ha-icon { --mdc-icon-size: 22px; display: inline-flex; flex: none; }
.line { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.title { font-weight: 600; }
.sub, .time { color: var(--muted); font-size: 13px; }
.suggestion { margin-right: 6px; padding: 1px 7px; border-radius: 999px; background: var(--raised); color: var(--accent);
  font-size: 11px; font-weight: 600; }
.suggestion ha-icon { --mdc-icon-size: 12px; margin-right: 3px; vertical-align: -2px; }
.time { font-variant-numeric: tabular-nums; min-width: 38px; text-align: right; }
.text { min-width: 0; flex: 1; }

.shell { display: grid; height: 100%; position: relative; overflow: hidden;
  grid-template: "nav head" 60px "nav main" minmax(0, 1fr) "bar bar" auto / 216px minmax(0, 1fr); }
nav { grid-area: nav; background: var(--panel); border-right: 1px solid var(--line);
  padding: 12px; display: flex; flex-direction: column; gap: 2px; overflow-y: auto; }
.brand { display: flex; align-items: center; gap: 10px; font-size: 17px; font-weight: 700; padding: 6px 10px 16px; }
.brand ha-icon { color: var(--accent); }
.nav { display: flex; align-items: center; gap: 12px; padding: 10px; border-radius: 8px; color: var(--muted); font-weight: 550; }
.nav:hover { background: var(--raised); color: var(--text); }
.nav[aria-current] { background: var(--raised); color: var(--accent); }
header { grid-area: head; display: flex; align-items: center; gap: 8px; padding: 0 24px; min-width: 0; }
.icon[data-menu] { display: none; }
main { grid-area: main; overflow-y: auto; padding: 4px 24px 32px; outline: none; }
section { margin-bottom: 28px; }
section > h2, main > h2 { margin-bottom: 12px; }

.icon { width: 40px; height: 40px; border-radius: 50%; display: inline-grid; place-items: center; flex: none; color: var(--muted); }
.icon:hover:not(:disabled) { color: var(--text); background: var(--raised); }
.icon[aria-pressed="true"] { color: var(--accent); }
.icon.main { background: var(--accent); color: var(--on-accent); }
.icon.main:hover:not(:disabled) { background: var(--accent); color: var(--on-accent); filter: brightness(1.1); }

.cover { background: var(--raised); color: var(--muted); border-radius: 6px; overflow: hidden;
  display: grid; place-items: center; aspect-ratio: 1; width: 100%; flex: none; }
.cover img { width: 100%; height: 100%; object-fit: cover; display: block; }

.more { display: flex; align-items: center; gap: 4px; margin-bottom: 12px; }
.more:hover { color: var(--accent); }
.shelf { display: grid; grid-auto-flow: column; grid-auto-columns: 158px; gap: 16px; overflow-x: auto; padding-bottom: 8px; scrollbar-width: thin; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 20px 16px; }
.card { position: relative; min-width: 0; }
.card-main { display: block; width: 100%; }
.card .cover { margin-bottom: 8px; --mdc-icon-size: 44px; }
.card .cover ha-icon { --mdc-icon-size: 44px; }
.card.artist .cover { border-radius: 50%; }
.card.artist .line { text-align: center; }
.float { position: absolute; right: 8px; top: 8px; opacity: 0; transition: opacity .12s; }
.card:hover .float, .float:focus-visible { opacity: 1; }
@media (hover: none) { .float { opacity: 1; } }

.rows { display: flex; flex-direction: column; }
.row { display: flex; align-items: center; border-radius: 8px; padding-right: 4px; }
.row:hover { background: var(--raised); }
.row-main { display: flex; align-items: center; gap: 12px; flex: 1; min-width: 0; padding: 6px 8px; }
.row .cover { width: 44px; }
.src { color: var(--muted); }
.src ha-icon { --mdc-icon-size: 18px; }

.hero { display: flex; gap: 24px; align-items: flex-end; margin-bottom: 28px; }
.hero .cover { width: 180px; }
.hero .cover ha-icon { --mdc-icon-size: 64px; }
.hero h2 { font-size: 28px; line-height: 1.15; margin-bottom: 6px; overflow-wrap: anywhere; }
.actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 16px; }
.primary, .secondary { display: inline-flex; align-items: center; gap: 8px; padding: 9px 18px 9px 14px; border-radius: 999px; font-weight: 600; }
.primary { background: var(--accent); color: var(--on-accent); }
.secondary { background: var(--raised); }

.chips { display: flex; gap: 8px; overflow-x: auto; padding: 4px 0 18px; scrollbar-width: none; }
.chip { padding: 6px 14px; border-radius: 999px; background: var(--raised); white-space: nowrap; font-weight: 550; flex: none; }
.chip[aria-pressed="true"] { background: var(--accent); color: var(--on-accent); }
.search { width: 100%; max-width: 560px; font: inherit; font-size: 16px; color: var(--text); background: var(--raised);
  border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; margin-bottom: 14px; display: block; }
.empty { color: var(--muted); padding: 24px 8px; }

.barre { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 14px; }
.barre .fin { margin-left: auto; }
.bouton { display: inline-flex; align-items: center; gap: 6px; padding: 7px 14px; border-radius: 999px; background: var(--raised); font-weight: 550; }
.bouton ha-icon { --mdc-icon-size: 18px; }
.bouton.vif { background: var(--accent); color: var(--on-accent); }
.bouton[aria-pressed="true"] { background: var(--accent); color: var(--on-accent); }
.champ { font: inherit; color: var(--text); background: var(--raised); border: 1px solid var(--line);
  border-radius: 8px; padding: 7px 10px; min-width: 0; max-width: 100%; }
input.champ { width: 100%; box-sizing: border-box; }
.formulaire { display: grid; gap: 10px 14px; grid-template-columns: repeat(auto-fill, minmax(min(180px, 100%), 1fr)); margin: 10px 0; }
.formulaire label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: var(--muted); }
summary { cursor: pointer; color: var(--muted); font-size: 13px; padding: 6px 0; }
.etat { font-size: 12px; font-weight: 600; padding: 2px 9px; border-radius: 999px; background: var(--raised); color: var(--muted); white-space: nowrap; }
.etat.vif { background: var(--accent); color: var(--on-accent); }
.cartes { display: grid; gap: 14px; grid-template-columns: repeat(auto-fill, minmax(min(320px, 100%), 1fr)); align-items: start; }
.cartes > .carte { margin: 0; }
.carte { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 14px; min-width: 0; }
.carte-tete { display: flex; align-items: center; gap: 4px; margin-bottom: 8px; }
.carte-tete h2, .carte-tete h3 { flex: 1; min-width: 0; margin: 0; }
h3 { font-size: 15px; font-weight: 600; margin: 0; }
.ligne { display: flex; align-items: center; gap: 10px; min-width: 0; }
.ligne > .nom { color: var(--muted); font-size: 13px; flex: 0 0 96px; }
.ligne > select { flex: 1; }
.empile { flex-wrap: wrap; }
.empile > .nom { flex: 1; }
.ligne.empile > input[type=range] { order: 1; flex: 1 0 100%; }
.valeur { font-variant-numeric: tabular-nums; font-size: 13px; color: var(--muted); min-width: 62px; text-align: right; }
.hp { border-top: 1px solid var(--line); padding-top: 10px; margin-top: 10px; }
.hp summary { cursor: pointer; color: var(--muted); font-size: 13px; padding: 6px 0; }
.carte .ligne + .ligne { margin-top: 8px; }
.note { color: var(--muted); font-size: 13px; margin-bottom: 12px; }
.courbe { width: 100%; height: 260px; display: block; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; margin-bottom: 14px; }
.coupe { opacity: .45; }

.visuals { display: flex; flex-direction: column; min-height: 100%; }
.visuals .chips { padding-bottom: 10px; flex: none; }
.visuel-options { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-bottom: 6px; }
.flux { font: inherit; color: var(--text); background: var(--raised); border: 1px solid var(--line);
  border-radius: 8px; padding: 7px 10px; min-width: 0; max-width: 50%; }
.scene-cadre { position: relative; flex: 1; display: flex; min-height: 280px; border-radius: 10px; overflow: hidden; }
.scene { flex: 1; min-width: 0; display: grid; gap: 8px; align-content: start;
  grid-template-columns: repeat(auto-fill, minmax(min(300px, 100%), 1fr)); }
.scene.seul { grid-template: minmax(0, 1fr) / minmax(0, 1fr); align-content: stretch; }
.ecran { position: relative; aspect-ratio: 16 / 10; background: #000; border-radius: 10px; overflow: hidden; }
.scene.seul .ecran { aspect-ratio: auto; }
.ecran canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
.ecran span { position: absolute; top: 8px; left: 10px; font: 12px ui-monospace, Menlo, monospace; color: #7fe3ff; }
.scene-etat { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 14px; padding: 16px; text-align: center; background: rgb(0 0 0 / .75); color: #d4d4d8; }

.players { display: flex; flex-direction: column; gap: 6px; }
.players.wide { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 12px; }
.players.wide .player { background: var(--panel); }
.player { display: flex; align-items: center; padding: 8px; border-radius: 10px; border: 1px solid transparent; min-width: 0; }
.player:hover { background: var(--raised); }
.player[aria-current="true"] { border-color: var(--accent); }
.player-main { display: flex; align-items: center; gap: 12px; flex: 1; min-width: 0; }
.player .cover { width: 48px; }

.drawer { grid-area: main; justify-self: end; width: min(400px, 100%); height: 100%; background: var(--panel); z-index: 2;
  border-left: 1px solid var(--line); overflow-y: auto; padding: 12px; box-shadow: -12px 0 32px rgb(0 0 0 / .25); }
.drawer-head { display: flex; align-items: center; padding: 0 0 10px 8px; }
.drawer-head h2 { flex: 1; }

footer { grid-area: bar; display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.3fr) minmax(0, 1fr);
  gap: 20px; align-items: center; background: var(--panel); border-top: 1px solid var(--line); padding: 10px 16px; z-index: 3; }
.now { display: flex; align-items: center; gap: 12px; min-width: 0; }
.now .cover { width: 56px; }
.now .text { flex: 0 1 auto; }
.transport { display: flex; justify-content: center; align-items: center; gap: 6px; }
.progress { display: flex; align-items: center; gap: 10px; }
.progress .time:first-child { text-align: right; }
.progress .time:last-child { text-align: left; }
.side { display: flex; align-items: center; justify-content: flex-end; gap: 8px; min-width: 0; }
.volume { display: flex; align-items: center; gap: 8px; color: var(--muted); flex: 0 1 140px; min-width: 70px; }
.pick { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-radius: 999px; background: var(--raised); min-width: 0; max-width: 160px; }

input[type="range"] { appearance: none; -webkit-appearance: none; flex: 1; min-width: 0; width: 100%; height: 20px; margin: 0; background: none; cursor: pointer; }
input[type="range"]:disabled { cursor: default; opacity: .5; }
input[type="range"]::-webkit-slider-runnable-track { height: 4px; border-radius: 2px;
  background: linear-gradient(to right, var(--accent) var(--fill, 0%), var(--raised) var(--fill, 0%)); }
input[type="range"]::-moz-range-track { height: 4px; border-radius: 2px; background: var(--raised); }
input[type="range"]::-moz-range-progress { height: 4px; border-radius: 2px; background: var(--accent); }
input[type="range"]::-webkit-slider-thumb { -webkit-appearance: none; width: 14px; height: 14px; margin-top: -5px; border-radius: 50%; background: var(--text); }
input[type="range"]::-moz-range-thumb { width: 14px; height: 14px; border: 0; border-radius: 50%; background: var(--text); }

.toast { position: absolute; left: 50%; bottom: 112px; transform: translate(-50%, 12px); opacity: 0; pointer-events: none; z-index: 4;
  background: var(--text); color: var(--bg); padding: 10px 18px; border-radius: 10px; max-width: min(90%, 480px); transition: .15s; }
.toast.show { opacity: 1; transform: translate(-50%, 0); }
.toast.error { background: var(--danger); color: var(--bg); }

:host([narrow]) .shell { grid-template: "head" 56px "main" minmax(0, 1fr) "bar" auto "nav" auto / minmax(0, 1fr); }
:host([narrow]) [data-menu] { display: inline-grid; }
:host([narrow]) header { padding: 0 8px; }
:host([narrow]) main { padding: 4px 16px 24px; }
:host([narrow]) nav { flex-direction: row; border-right: 0; border-top: 1px solid var(--line); padding: 4px; overflow-x: auto; scrollbar-width: none; }
:host([narrow]) .brand { display: none; }
:host([narrow]) .nav { flex-direction: column; gap: 2px; padding: 6px 8px; font-size: 11px; flex: 1 0 68px; text-align: center; white-space: nowrap; }
:host([narrow]) .nav[data-view="categories"] span { max-width: 60px; overflow: hidden; text-overflow: ellipsis; }
:host([narrow]) footer { grid-template-columns: minmax(0, 1fr) auto; gap: 4px 8px; padding: 8px 10px 4px; }
:host([narrow]) .now .cover { width: 44px; }
:host([narrow]) main .row .time { display: none; } /* place pour le titre, à côté des deux boutons */
:host([narrow]) .now .suggestion { margin-right: 3px; padding: 0; background: none; }
:host([narrow]) .now .suggestion span { display: none; } /* sinon le mot, coupé, cache l'artiste */
:host([narrow]) .center { display: contents; }
:host([narrow]) .transport { gap: 0; }
:host([narrow]) .progress { grid-column: 1 / -1; order: 1; }
:host([narrow]) .side { grid-column: 1 / -1; order: 2; justify-content: space-between; }
:host([narrow]) .volume { flex: 1; }
:host([narrow]) .hero { align-items: center; gap: 16px; }
:host([narrow]) .hero .cover { width: 112px; }
:host([narrow]) .hero h2 { font-size: 21px; }
:host([narrow]) .shelf { grid-auto-columns: 132px; }
:host([narrow]) .grid { grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)); }
:host([narrow]) .toast { bottom: 220px; }
@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
`;

customElements.define("homecine-panel", HomeCinePanel);
