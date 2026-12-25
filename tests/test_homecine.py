"""L'intégration dans un vrai Home Assistant, face à un faux HomeCine-Serv."""

import asyncio

from aiohttp import web
from aiohttp.test_utils import TestServer
import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.homecine import client as client_module
from homeassistant.components.media_player import MediaPlayerEntityFeature as Feature
from homeassistant.exceptions import HomeAssistantError

SPOTIFY = {
    "id": 1, "name": "Salon", "type": "spotify", "alive": True, "playing": True,
    "paused": False, "volume": 40, "device_type": "Speaker", "supports_volume": True,
    "track": {"title": "Titre", "artists": ["A", "B"], "album": "Album",
              "cover_url": "https://img/x.jpg", "duration_ms": 200000},
    "temp": {"position_ms": 10000, "duration_ms": 200000, "updated_at": 0}, "queue": None,
}
FICHIERS = {
    **SPOTIFY, "id": 2, "name": "Fichiers", "type": "fileplayer", "paused": True,
    "repeat": "context", "shuffle": False, "supports_volume": None,
    "track": {**SPOTIFY["track"], "cover_url": "/library/cover/default/track"},
}
LIGNE = {
    "id": 3, "name": "Ligne", "type": "localInput", "alive": True, "playing": False,
    "paused": False, "volume": None, "device_type": None, "supports_volume": None,
    "track": None, "temp": None, "queue": None,
}


class FauxServeur:
    def __init__(self):
        self.jeton, self.raison = "bon", "revoked"
        self.appels, self.refus = [], {}
        self.lecteurs, self.recus, self.sockets = [SPOTIFY, FICHIERS, LIGNE], [], []

    async def handler(self, request):
        assert "token" not in request.query
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        if request.cookies.get("TOKEN") not in (self.jeton, "session"):
            await ws.send_json({"method": "Lecteur.AuthError", "reason": self.raison})
            await ws.close(code=1008)
            return ws
        self.sockets.append(ws)
        init = {"method": "Lecteur.Init"}
        await ws.send_json({**init, "lecteurs": self.lecteurs})
        async for msg in ws:
            data = msg.json()
            self.recus.append(data)
            if data["method"] == "Lecteur.GetQueue":
                await ws.send_json({"method": "Lecteur.Queue", "id": data["id"], "queue": [], "previous": []})
            if data["method"] == "Lecteur.GetState":
                await ws.send_json({**init, "lecteurs": self.lecteurs})
        return ws

    async def api(self, request):
        assert not request.cookies   # le vrai serveur préfère le cookie à l'en-tête
        jeton = request.headers.get("Authorization", "").removeprefix("Bearer ")
        self.appels.append((request.path, jeton))
        if request.path in self.refus:
            return web.json_response({"error": "non"}, status=self.refus[request.path])
        corps = await request.json()
        if request.path == "/login":
            if corps != {"email": "a@b.c", "password": " mdp "}:
                return web.json_response({"err": "non"}, status=401)
            rep = web.json_response({"access_token": "session", "ikey": "x"})
            rep.set_cookie("TOKEN", "session")
            return rep
        if request.path == "/user/tokens":
            assert corps == {"name": "Home Assistant", "password": " mdp "}
            return web.json_response({"id": 1, "token": self.jeton, "expires_at": 1}, status=201)
        return web.json_response({"ok": True})

    async def biblio(self, request):
        assert request.headers["Authorization"] == "Bearer bon"
        corps = await request.json() if request.can_read_body else None
        self.appels.append((request.method, request.raw_path, corps))
        if request.path.endswith("/start"):
            await self.sockets[-1].send_json(
                {"method": "Lecteur.Update", "id": 3, "data": {**LIGNE, "alive": True}})
        if (corps or {}).get("id") == "panne":
            return web.json_response({"error": "Spotify dit non"}, status=500)
        return web.json_response({"items": [], "hasMore": False})

    async def pochette(self, request):
        assert request.headers["Authorization"] == "Bearer bon"
        return web.Response(body=b"image", content_type="image/jpeg")

    async def battement(self, lecteurs):
        await self.sockets[-1].send_json({"method": "Lecteur.Heartbeat", "lecteurs": lecteurs})


@pytest.fixture
async def serveur(monkeypatch):
    monkeypatch.setattr(client_module, "RECONNECT_DELAY", 0.05)
    faux = FauxServeur()
    app = web.Application()
    app.router.add_get("/lecteur-live", faux.handler)
    app.router.add_get("/library/cover/default/track", faux.pochette)
    app.router.add_route("*", "/library/{reste:.*}", faux.biblio)
    app.router.add_put("/lecteur/{id}/{action}", faux.biblio)
    for chemin in ("/login", "/logout", "/user/tokens"):
        app.router.add_post(chemin, faux.api)
    async with TestServer(app) as srv:
        faux.port = srv.port
        yield faux


async def attendre(hass, condition):
    async with asyncio.timeout(5):
        while not condition():
            await asyncio.sleep(0.02)
    await hass.async_block_till_done()


def donnees(serveur, **autres):
    return {"host": "127.0.0.1", "port": serveur.port, "ws_port": serveur.port, "token": "bon", **autres}


@pytest.fixture
async def entree(hass, serveur):
    entry = MockConfigEntry(domain="homecine", data=donnees(serveur))
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    yield entry
    if entry.state.recoverable and entry.state.value == "loaded":
        await hass.config_entries.async_unload(entry.entry_id)


def etat(hass, nom):
    return hass.states.get(f"media_player.homecine_{nom}")


async def saisir(hass, mode, donnees):
    flow = await hass.config_entries.flow.async_init("homecine", context={"source": "user"})
    assert flow["type"] == "menu"
    await hass.config_entries.flow.async_configure(flow["flow_id"], {"next_step_id": mode})
    return await hass.config_entries.flow.async_configure(flow["flow_id"], donnees)


async def test_ajout_par_jeton(hass, serveur):
    async def essai(**autres):
        return await saisir(hass, "token", donnees(serveur, **autres))

    assert (await essai(token="faux"))["errors"] == {"base": "invalid_auth"}
    assert (await essai(ws_port=1))["errors"] == {"base": "cannot_connect"}
    assert (await essai(host="http://127.0.0.1"))["errors"] == {"host": "invalid_host"}
    fini = await essai()
    assert fini["type"] == "create_entry"
    await hass.async_block_till_done()
    assert (await essai())["reason"] == "already_configured"
    await hass.config_entries.async_remove(fini["result"].entry_id)
    assert serveur.appels == []   # jeton de l'utilisateur : pas révoqué


async def test_ajout_par_compte(hass, serveur):
    async def essai(**autres):
        base = {k: v for k, v in donnees(serveur).items() if k != "token"}
        serveur.appels.clear()
        return await saisir(
            hass, "account", {**base, "email": "a@b.c", "password": " mdp ", **autres})

    assert (await essai(password="mdp"))["errors"] == {"base": "invalid_auth"}
    assert (await essai(port=1))["errors"] == {"base": "cannot_connect"}
    assert (await essai(host="http://127.0.0.1"))["errors"] == {"host": "invalid_host"}
    # Port temps réel faux : aucun jeton créé, session fermée
    assert (await essai(ws_port=1))["errors"] == {"base": "cannot_connect"}
    assert serveur.appels == [("/login", ""), ("/logout", "session")]
    for chemin, code, erreur in (
        ("/login", 429, "too_many_attempts"), ("/user/tokens", 404, "unsupported")):
        serveur.refus = {chemin: code}
        assert (await essai())["errors"] == {"base": erreur}
    serveur.refus = {}

    fini = await essai()
    assert fini["type"] == "create_entry"
    assert serveur.appels == [("/login", ""), ("/user/tokens", "session"), ("/logout", "session")]
    assert fini["data"] == {**donnees(serveur), "token_created": True}   # ni e-mail ni mot de passe
    await hass.async_block_till_done()
    assert etat(hass, "salon").state == "playing"

    serveur.appels.clear()
    await hass.config_entries.async_remove(fini["result"].entry_id)
    assert serveur.appels == [("/logout", "bon")]   # jeton révoqué


async def test_etats(hass, entree):
    salon, fichiers, ligne = (etat(hass, n) for n in ("salon", "fichiers", "ligne"))
    assert (salon.state, fichiers.state, ligne.state) == ("playing", "paused", "idle")
    assert salon.attributes["media_artist"] == "A, B"
    assert salon.attributes["volume_level"] == 0.4
    assert salon.attributes["media_position"] == 10
    assert "entity_picture" in salon.attributes
    assert "entity_picture" in fichiers.attributes
    lecteur = hass.data["media_player"].get_entity("media_player.homecine_fichiers")
    assert await lecteur.async_get_media_image() == (b"image", "image/jpeg")
    lecteur._player["track"] = {"cover_url": "data:image/jpeg;base64,aW1n"}
    assert await lecteur.async_get_media_image() == (b"img", "image/jpeg")
    assert fichiers.attributes["repeat"] == "all"
    assert ligne.attributes["supported_features"] == Feature.TURN_ON | Feature.TURN_OFF


async def test_commandes(hass, serveur, entree):
    for service, params in (
        ("media_play", {}), ("media_pause", {}), ("media_next_track", {}),
        ("media_previous_track", {}), ("media_seek", {"seek_position": 12.5}),
        ("volume_set", {"volume_level": 0.29}), ("shuffle_set", {"shuffle": True}),
        ("repeat_set", {"repeat": "one"}),
    ):
        await hass.services.async_call(
            "media_player", service,
            {"entity_id": "media_player.homecine_fichiers", **params}, blocking=True)
    await attendre(hass, lambda: len(serveur.recus) == 8)
    assert serveur.recus == [
        {"method": f"Lecteur.{m}", "id": 2, **p} for m, p in (
            ("Resume", {}), ("Pause", {}), ("Next", {}), ("Prev", {}),
            ("Seek", {"position_ms": 12500}), ("SetVolume", {"value": 29}),
            ("SetShuffle", {"value": True}), ("SetRepeat", {"value": "track"}))]


async def test_battement(hass, serveur, entree):
    avant = etat(hass, "salon")
    await serveur.battement([SPOTIFY, FICHIERS, LIGNE])   # rien n'a bougé
    await serveur.battement([SPOTIFY, {**FICHIERS, "volume": 70}, LIGNE])
    await attendre(hass, lambda: etat(hass, "fichiers").attributes["volume_level"] == 0.7)
    assert etat(hass, "salon").last_updated == avant.last_updated

    saut = {**SPOTIFY, "temp": {**SPOTIFY["temp"], "position_ms": 90000}}
    await serveur.battement([saut, FICHIERS, LIGNE])
    await attendre(hass, lambda: etat(hass, "salon").attributes["media_position"] == 90)

    # Un lecteur créé, un autre supprimé
    neuf = {**SPOTIFY, "id": 4, "name": "Cuisine"}
    serveur.lecteurs = [neuf, SPOTIFY]
    await serveur.battement(serveur.lecteurs)
    await attendre(hass, lambda: etat(hass, "cuisine") is not None)
    assert etat(hass, "ligne").state == "unavailable"


@pytest.mark.parametrize(("mode", "saisie", "cree"), [
    ("token", {"token": "neuf"}, False),
    ("account", {"email": "a@b.c", "password": " mdp "}, True),
])
async def test_coupure_puis_jeton_refuse(hass, serveur, entree, mode, saisie, cree):
    serveur.raison = "unavailable"   # base en panne : on réessaie, sans réclamer de jeton
    serveur.jeton = "autre"
    await serveur.sockets[-1].close()
    await attendre(hass, lambda: etat(hass, "salon").state == "unavailable")
    lecteur = hass.data["media_player"].get_entity("media_player.homecine_salon")
    with pytest.raises(HomeAssistantError):
        await lecteur.async_media_pause()
    await asyncio.sleep(0.2)
    assert not hass.config_entries.flow.async_progress()

    serveur.jeton = "bon"
    await attendre(hass, lambda: etat(hass, "salon").state == "playing")

    serveur.jeton, serveur.raison = "neuf", "revoked"
    await serveur.sockets[-1].close()
    await attendre(hass, lambda: hass.config_entries.flow.async_progress())
    flow = hass.config_entries.flow.async_progress()[0]
    await hass.config_entries.flow.async_configure(flow["flow_id"], {"next_step_id": mode})
    fini = await hass.config_entries.flow.async_configure(flow["flow_id"], saisie)
    assert fini["reason"] == "reauth_successful"
    assert (entree.data["token"], entree.data["token_created"]) == ("neuf", cree)
    await attendre(hass, lambda: etat(hass, "salon").state == "playing")


async def test_serveur_muet(hass, serveur, monkeypatch):
    """Serveur débranché sans fermer la connexion : on se reconnecte."""
    monkeypatch.setattr(client_module, "SILENCE_TIMEOUT", 0.2)
    entry = MockConfigEntry(domain="homecine", data=donnees(serveur))
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await attendre(hass, lambda: len(serveur.sockets) >= 2)
    await hass.config_entries.async_unload(entry.entry_id)


async def test_page(hass, serveur, entree, hass_ws_client, hass_client, hass_client_no_auth):
    assert hass.data["frontend_panels"]["homecine"].config["_panel_custom"]["name"] == "homecine-panel"
    http = await hass_client()
    assert (await http.get("/homecine_static/homecine-panel.js")).status == 200

    # Pochettes : connecté seulement, et rien d'autre que des pochettes
    url = "/api/homecine/cover?path="
    assert await (await http.get(url + "/library/cover/default/track")).read() == b"image"
    assert (await http.get(url + "/user/tokens")).status == 400
    assert (await http.get(url + "/library/cover/../../admin")).status == 400
    assert (await (await hass_client_no_auth()).get(url + "/library/cover/default/track")).status == 401

    ws = await hass_ws_client(hass)

    async def appel(commande, **params):
        serveur.appels.clear()
        await ws.send_json_auto_id({"type": f"homecine/{commande}", **params})
        return await ws.receive_json()

    lecteurs = (await appel("players"))["result"]
    assert lecteurs[0] == {
        "id": 1, "name": "Salon", "type": "spotify", "entity_id": "media_player.homecine_salon"}

    await appel("library", kind="albums", sources=["spotify", "deezer"], page=2)
    assert serveur.appels[0][1] == "/library/albums?page=2&pageSize=50&sources=spotify,deezer"
    await appel("library", kind="artists", source="fileplayer", item_id="AC/DC é", sub="tracks")
    assert serveur.appels[0][1].startswith("/library/artists/fileplayer/AC%2FDC%20%C3%A9/tracks?")
    assert not (await appel("library", kind="roots"))["success"]

    piste = {"source": "spotify", "sourceId": "x", "uri": "spotify:track:x", "title": "T"}
    await appel("play", player_id=1, media_type="track", item=piste)
    assert serveur.appels == [("POST", "/library/play", {
        "source": "spotify", "type": "track", "id": "x", "uri": "spotify:track:x",
        "lecteurId": 1, "mode": "replace"})]
    await appel("play", player_id=1, media_type="track", item=piste, add=True)
    assert serveur.appels == [("POST", "/library/enqueue", {"track": {**piste, "lecteurId": 1}})]
    await appel("play", media_type="playlist", item={"source": "playlist", "id": "7"})
    assert serveur.appels == [("POST", "/library/db-playlists/7/play", {"mode": "replace"})]
    refus = await appel("play", player_id=1, media_type="album", item={"source": "spotify", "id": "panne"})
    assert refus["error"]["message"] == "Spotify dit non"

    # Lecteur arrêté : démarré d'abord
    await serveur.battement([SPOTIFY, FICHIERS, {**LIGNE, "alive": False}])
    await attendre(hass, lambda: etat(hass, "ligne").state == "off")
    await appel("play", player_id=3, media_type="album", item={"source": "deezer", "id": "1"})
    assert [a[1] for a in serveur.appels] == ["/lecteur/3/start", "/library/play"]

    await appel("subscribe")
    await ws.send_json_auto_id({"type": "homecine/command", "player_id": 2, "command": "GetQueue"})
    recus = [await ws.receive_json(), await ws.receive_json()]
    assert {"method": "Lecteur.Queue", "id": 2, "queue": [], "previous": []} in [
        m.get("event") for m in recus]

    await hass.config_entries.async_unload(entree.entry_id)
    assert "homecine" not in hass.data["frontend_panels"]
    assert (await appel("players"))["error"]["code"] == "homecine_error"
