"""L'intégration dans un vrai Home Assistant, face à un faux HomeCine-Serv."""

import asyncio

from aiohttp import WSMsgType, web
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
        config = {"config": "stereo", "rate": 48000, "path_eq": "a.json", "gain_in_db": -3,
                  "fx_bypass": ["reverb"]}
        self.profils = [
            {"id": 5, "name": "Salon", "description": "d", "config": config, "eq": {
                "config": {"rate": 48000, "order": ["FL", "FR"]}, "configLayouts": config, "layouts": {},
                "eqListe": {"FL": [{"@freq": "80"}], "FR": [{"@freq": "90"}]}}},
            {"id": 6, "name": "Cassé", "config": config, "eq": None, "error": "layout inconnu"}]
        self.pages, self.hp = 0, []
        self.services = [
            {"name": n, "label": l, "enabled": True, "running": r, "available": a} for n, l, r, a in (
                ("snapcast", "Snapcast", True, True), ("vban", "VBAN", False, True),
                ("futur", "Futur", False, False))]
        self.audio, self.trames, self.ordres = None, [], []
        self.etat_snap = {
            "id": "Server.GetStatusLocal", "client": [],
            "group": [{"id": "g1", "stream_id": "Fichiers", "clients": [{"id": "homecine-ha"}]}],
            "streams": [{"id": "Fichiers", "status": "idle", "uri": {"path": "/tmp/f"}},
                        {"id": "Spotify", "status": "playing", "uri": {"path": "/tmp/s"}}]}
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
            ligne = next(x for x in self.lecteurs if x["id"] == int(request.match_info["id"]))
            await self.sockets[-1].send_json(
                {"method": "Lecteur.Update", "id": ligne["id"], "data": {**ligne, "alive": True}})
        if request.path in self.refus:
            return web.json_response({"error": self.refus[request.path]}, status=500)
        if (corps or {}).get("id") == "panne":
            return web.json_response({"error": "Spotify dit non"}, status=500)
        if refus := self.refus.get((corps or {}).get("id")):
            return web.json_response(refus, status=403)
        return web.json_response({"items": [], "hasMore": False})

    async def snap(self, request):
        """Contrôle : l'état à l'ouverture, puis à chaque changement."""
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        await ws.send_json(self.etat_snap)
        async for msg in ws:
            self.ordres.append(msg.json())
            if msg.json()["method"] != "Group.SetStream":
                await ws.send_json({"method": msg.json()["method"], "error": "client inconnu"})
                continue
            self.etat_snap["group"][0]["stream_id"] = msg.json()["params"]["stream_id"]
            await ws.send_json(self.etat_snap)
        return ws

    async def snaplive(self, request):
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        if request.cookies.get("TOKEN") != self.jeton:
            await ws.send_json({"method": "SnapLive.AuthError", "reason": "revoked"})
            await ws.close(code=1008)
            return ws
        self.audio = ws
        async for msg in ws:
            self.trames.append(msg.data)
            if len(self.trames) == 2:   # Hello, puis Time une fois le flux choisi
                await ws.send_bytes(b"son")
        self.audio = None
        return ws

    async def appareils(self, request):
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        self.pages += 1
        self.canal = ws
        if self.services:   # rien tant que le serveur démarre
            await ws.send_json({"method": "RES.Services", "msg": self.services})
        async for msg in ws:
            self.hp.append(msg.json())
            methode = msg.json()["method"]
            if methode == "Get.Device":
                await ws.send_json({"method": "RES.Device", "msg": [
                    {"id": 1, "name": "Box", "ip": "192.0.2.5", "port": "3008", "description": "",
                     "type": "2.0", "isalive": 1, "allconfig": {"secret": 1}}]})
            elif methode == "Toggle.output.mute":
                await ws.send_json({"method": "Error", "error": "Device 192.0.2.5 not available"})
            else:
                await ws.send_json({"from": "192.0.2.5", "msg": {
                    "method": "State.audio", "status": "ok", "State": {"audio": {"pcm": "hw"}}}})
        self.pages -= 1
        return ws

    async def agent(self, request):
        corps = await request.json() if request.can_read_body else None
        self.appels.append((request.method, request.raw_path, corps))
        if request.path in self.refus:
            return web.json_response({"error": "config invalide"}, status=400)
        if request.path.endswith("/ups/status"):
            return web.json_response({"level": "error", "message": "I2C muet"}, status=500)
        return web.json_response({"id": 9})

    async def eq(self, request):
        corps = await request.json() if request.can_read_body else None
        self.appels.append((request.method, request.path, corps))
        return web.json_response(self.profils if request.method == "GET" else {"ok": True})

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
    app.router.add_get("/Snap", faux.snap)
    app.router.add_get("/snaplive", faux.snaplive)
    app.router.add_post("/snap/restore", faux.biblio)
    app.router.add_get("/controlOfDevice", faux.appareils)
    app.router.add_route("*", "/hp/{reste:.*}", faux.agent)
    app.router.add_route("*", "/vban{reste:.*}", faux.agent)
    app.router.add_route("*", "/eq{reste:.*}", faux.eq)
    app.router.add_get("/lecteur", lambda _: web.json_response([
        {"id": 1, "name": "Salon", "type": "deezer", "isStarting": 1, "conf_eq": 5, "isStart": {"alive": True},
         "token": {"userId": 7, "connected": True, "verified": True, "expiresAt": 9},
         "config": {"arl": "secret", "login": False, "typeStream": "StreamOutFifo", "eq": {"path-eq": "x"},
                    "StreamOutFifo": {"path-audio": "/tmp/s", "channels": 8}, "vban": None}},
        {"id": 2, "name": "Neuf", "type": "radio", "isStarting": 0, "conf_eq": None, "config": "no data"}]))
    app.router.add_get("/fifo", lambda _: web.json_response([
        {"id": 4, "path": "/tmp/s", "label": "Multiroom", "enabled": True, "exists": False}]))
    app.router.add_get("/library/cover/default/track", faux.pochette)
    app.router.add_route("*", "/library/{reste:.*}", faux.biblio)
    app.router.add_put("/lecteur/{id}/{action}", faux.biblio)
    app.router.add_post("/lecteur/{id}/command", faux.biblio)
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
        ("/login", 429, "too_many_attempts"), ("/user/tokens", 404, "unsupported"),
        ("/user/tokens", 403, "invalid_auth")):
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
        ("media_pause", {}), ("media_next_track", {}),
        ("media_previous_track", {}), ("media_seek", {"seek_position": 12.5}),
        ("volume_set", {"volume_level": 0.29}), ("shuffle_set", {"shuffle": True}),
        ("repeat_set", {"repeat": "one"}),
    ):
        await hass.services.async_call(
            "media_player", service,
            {"entity_id": "media_player.homecine_fichiers", **params}, blocking=True)
    await attendre(hass, lambda: len(serveur.recus) == 7)
    assert serveur.recus == [
        {"method": f"Lecteur.{m}", "id": 2, **p} for m, p in (
            ("Pause", {}), ("Next", {}), ("Prev", {}),
            ("Seek", {"position_ms": 12500}), ("SetVolume", {"value": 29}),
            ("SetShuffle", {"value": True}), ("SetRepeat", {"value": "track"}))]


async def test_aleatoire_intelligent(hass, serveur, entree, hass_ws_client):
    ws = await hass_ws_client(hass)

    async def annoncer(**champs):
        await serveur.sockets[-1].send_json(
            {"method": "Lecteur.Update", "id": 2, "data": {**FICHIERS, **champs}})

    async def commander(valeur):
        await ws.send_json_auto_id({
            "type": "homecine/command", "player_id": 2, "command": "SetShuffle",
            "params": {"value": valeur}})
        return (await ws.receive_json())["success"]

    def attributs():
        return etat(hass, "fichiers").attributes

    assert "smart_shuffle" not in attributs()   # ce lecteur n'a pas le mode
    await annoncer(shuffle=True, smart_shuffle=False)
    await attendre(hass, lambda: attributs().get("smart_shuffle") is False)
    assert await commander("smart")
    assert not await commander("autre")
    await attendre(hass, lambda: serveur.recus)
    assert serveur.recus == [{"method": "Lecteur.SetShuffle", "id": 2, "value": "smart"}]
    assert attributs()["smart_shuffle"] is False   # suit l'état reçu, pas la commande
    assert "suggested" not in attributs()
    await annoncer(shuffle=True, smart_shuffle=True, track={**FICHIERS["track"], "suggested": True})
    await attendre(hass, lambda: attributs().get("smart_shuffle") is True)
    assert attributs()["shuffle"] is True
    assert attributs()["suggested"] is True

    # La file garde la marque jusqu'à la page.
    await ws.send_json_auto_id({"type": "homecine/subscribe"})
    assert (await ws.receive_json())["success"]
    file = {"method": "Lecteur.Queue", "id": 2, "queue": [{"title": "T", "suggested": True}], "previous": []}
    await serveur.sockets[-1].send_json(file)
    assert (await ws.receive_json())["event"] == file

    await annoncer(shuffle=True, smart_shuffle=True)   # titre suivant, à l'utilisateur
    await attendre(hass, lambda: "suggested" not in attributs())

    await annoncer(alive=False)
    await attendre(hass, lambda: "smart_shuffle" not in attributs())
    assert not await commander("smart")


async def test_lecture(hass, serveur, entree, hass_ws_client):
    async def lire():
        serveur.appels.clear()
        await hass.services.async_call(
            "media_player", "media_play", {"entity_id": "media_player.homecine_salon"}, blocking=True)

    reprise = ("POST", "/lecteur/1/command", {"cmd": "resume"})
    await lire()
    assert serveur.appels == [reprise]

    refus = "ce compte Spotify joue déjà sur « Salon » : choisir une musique pour la lancer ici"
    serveur.refus = {"/lecteur/1/command": f"Error: {refus}"}
    with pytest.raises(HomeAssistantError) as erreur:
        await lire()
    assert str(erreur.value) == refus
    serveur.refus = {}

    # Arrêté : un réglage est refusé ici, une pause n'a rien à faire, « Lecture » le démarre d'abord
    await serveur.battement([{**SPOTIFY, "alive": False}, FICHIERS, LIGNE])
    await attendre(hass, lambda: etat(hass, "salon").state == "off")
    salon = {"entity_id": "media_player.homecine_salon"}
    with pytest.raises(HomeAssistantError, match="arrêté"):
        await hass.services.async_call(
            "media_player", "volume_set", {**salon, "volume_level": 0.5}, blocking=True)
    await hass.services.async_call("media_player", "media_pause", salon, blocking=True)
    ws = await hass_ws_client(hass)
    for commande, accepte in (("ClearQueue", False), ("GetLike", True)):
        await ws.send_json_auto_id({"type": "homecine/command", "player_id": 1, "command": commande})
        assert (await ws.receive_json())["success"] is accepte
    await attendre(hass, lambda: serveur.recus)
    assert serveur.recus == [{"method": "Lecteur.GetLike", "id": 1}]
    await lire()
    assert serveur.appels == [("PUT", "/lecteur/1/start", {}), reprise]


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
    assert (await appel("like", track=piste, like=True))["success"]
    assert serveur.appels == [("POST", "/library/saved/tracks", {"track": piste})]
    assert (await appel("like", track={**piste, "sourceId": "a&b=c/é"}, like=False))["success"]
    assert serveur.appels == [
        ("DELETE", "/library/saved/tracks?source=spotify&sourceId=a%26b%3Dc/%C3%A9", None)]
    assert not (await appel("like", track={"source": "spotify", "title": "T"}, like=False))["success"]
    assert not serveur.appels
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
    # 403 : la source ou le droit, pas le jeton
    fermee = "librairie désactivée pour ce compte"
    serveur.refus = {
        "coupee": {"error": fermee, "librairie": "spotify", "raison": "coupee"},
        "droit": {"error": "Admin required", "droit": "cles"}, "autre": ["librairie"]}
    for item_id, message in (
        ("coupee", fermee), ("droit", "le jeton de Home Assistant n'a pas le droit « cles »"),
        ("autre", "identifiants refusés")):
        refus = await appel("play", player_id=1, media_type="album", item={"source": "spotify", "id": item_id})
        assert refus["error"]["message"] == message
    serveur.refus = {}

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


async def test_lecture_sans_son(hass, serveur, entree, hass_ws_client, monkeypatch):
    monkeypatch.setattr(client_module, "PLAY_TIMEOUT", 2)
    ws = await hass_ws_client(hass)

    async def verifier(depart, pas):
        """Le lecteur 1 part de `depart` et avance de `pas` ms par battement."""
        async def battre():
            for i in range(60):
                position = depart if i == 0 else i * pas
                await serveur.battement([{**SPOTIFY, "temp": {"position_ms": position}}, FICHIERS, LIGNE])
                await asyncio.sleep(0.05)
        coeur = asyncio.create_task(battre())
        await ws.send_json_auto_id({"type": "homecine/playback_problem", "player_id": 1})
        reponse = (await ws.receive_json())["result"]
        coeur.cancel()
        return reponse

    # Resté sur place, même après avoir quitté la fin du titre précédent
    assert "n'avance pas" in await verifier(190000, 1)

    monkeypatch.setattr(client_module, "PLAY_TIMEOUT", 0.5)
    for etat_lecteur, attendu in (({"alive": False}, "arrêté"), ({"track": None}, "rien pu lire")):
        await serveur.sockets[-1].send_json(
            {"method": "Lecteur.Update", "id": 1, "data": {**SPOTIFY, **etat_lecteur}})
        await ws.send_json_auto_id({"type": "homecine/playback_problem", "player_id": 1})
        assert attendu in (await ws.receive_json())["result"]
    monkeypatch.setattr(client_module, "PLAY_TIMEOUT", 2)

    # Avance, mais les enceintes sont ailleurs (la page elle-même ne compte pas)
    groupe = serveur.etat_snap["group"][0]
    groupe["stream_id"] = "Spotify"
    groupe["clients"][0]["connected"] = True
    assert "aucune enceinte" in await verifier(190000, 1000)
    enceinte = {"id": "salon", "connected": True, "config": {"volume": {"percent": 40, "muted": True}}}
    groupe["clients"].append(enceinte)
    assert "coupées" in await verifier(0, 1000)
    enceinte["config"]["volume"]["muted"] = False
    assert await verifier(0, 1000) is None

    flux = serveur.etat_snap["streams"][1]
    flux["status"] = "idle"  # périmé jusqu'à 60 s sur le vrai serveur : pas d'alerte
    assert await verifier(0, 1000) is None
    flux["uri"]["path"] = "/tmp/autre"
    assert "aucun flux" in await verifier(0, 1000)


async def test_visuels(hass, serveur, entree, hass_ws_client, hass_client_no_auth):
    ws = await hass_ws_client(hass)

    async def appel(type_, **params):
        await ws.send_json_auto_id({"type": type_, **params})
        return (await ws.receive_json())["result"]

    assert await appel("homecine/streams") == [
        {"id": "Fichiers", "playing": False, "players": []},
        {"id": "Spotify", "playing": True, "players": [1]}]

    # Le navigateur n'a que l'adresse signée
    http = await hass_client_no_auth()
    chemin = "/api/homecine/audio?stream=Spotify"
    assert (await http.get(chemin)).status == 401
    signe = (await appel("auth/sign_path", path=chemin))["path"]

    page = await http.ws_connect(signe)
    assert (await page.receive(timeout=5)).data == b"son"
    assert [(o["method"], o["params"]) for o in serveur.ordres] == [
        ("Group.SetStream", {"id": "g1", "stream_id": "Spotify"})]
    hello, temps = serveur.trames
    assert (hello[0], temps[0], len(temps)) == (5, 4, 34)
    assert int.from_bytes(hello[22:26], "little") == len(hello) - 26

    # Repris ailleurs : le code arrive jusqu'à la page
    await serveur.audio.close(code=4000, message=b"ailleurs")
    fin = await page.receive(timeout=5)
    assert (fin.data, fin.extra) == (4000, "ailleurs")

    # Page fermée : l'écoute s'arrête aussi côté HomeCine
    page = await http.ws_connect(signe)
    await attendre(hass, lambda: serveur.audio)
    await page.close()
    await attendre(hass, lambda: not serveur.audio)

    # Groupé avec une enceinte : on ne touche pas à son flux
    serveur.ordres.clear()
    serveur.etat_snap["group"][0].update(
        stream_id="Fichiers", clients=[{"id": "homecine-ha"}, {"id": "salon"}])
    page = await http.ws_connect(signe)
    while (fin := await page.receive(timeout=5)).type is WSMsgType.BINARY:
        pass
    assert (fin.data, "groupé" in fin.extra) == (1011, True)
    assert serveur.ordres == []

    # Intégration retirée : le son s'arrête
    serveur.etat_snap["group"][0]["clients"].pop()
    page = await http.ws_connect(signe)
    await attendre(hass, lambda: serveur.audio)
    await hass.config_entries.async_unload(entree.entry_id)
    while (fin := await page.receive(timeout=5)).type is WSMsgType.BINARY:
        pass
    assert fin.data == 1001


async def test_snapcast(hass, serveur, entree, hass_ws_client):
    ws = await hass_ws_client(hass)

    async def envoyer(type_, **params):
        await ws.send_json_auto_id({"type": f"homecine/{type_}", **params})

    await envoyer("snap_command", method="Server.DeleteDisconnected")
    assert not (await ws.receive_json())["success"]   # personne n'écoute Snapcast

    await envoyer("snap")
    abonnement = (await ws.receive_json())["id"]
    assert (await ws.receive_json())["event"]["group"][0]["stream_id"] == "Fichiers"

    await envoyer("snap_command", method="Group.SetStream", params={"id": "g1", "stream_id": "Spotify"})
    recus = [await ws.receive_json(), await ws.receive_json()]
    etat_recu = next(m["event"] for m in recus if m["type"] == "event")
    assert etat_recu["group"][0]["stream_id"] == "Spotify"
    # Un refus de HomeCine arrive à la page
    await envoyer("snap_command", method="Server.DeleteClient", params={"id": "x"})
    recus = [await ws.receive_json(), await ws.receive_json()]
    assert "client inconnu" in [m["event"].get("error") for m in recus if m["type"] == "event"]
    await envoyer("snap_command", method="Server.Autre")
    assert (await ws.receive_json())["error"]["code"] == "invalid_format"

    await envoyer("snap_restore")
    assert (await ws.receive_json())["success"]
    assert serveur.appels[-1][:2] == ("POST", "/snap/restore")

    await ws.send_json_auto_id({"type": "unsubscribe_events", "subscription": abonnement})
    assert (await ws.receive_json())["success"]
    await attendre(hass, lambda: not entree.runtime_data._snaps)


async def test_egaliseur(hass, serveur, entree, hass_ws_client):
    ws = await hass_ws_client(hass)

    async def appel(type_, **params):
        serveur.appels.clear()
        await ws.send_json_auto_id({"type": f"homecine/{type_}", **params})
        return await ws.receive_json()

    salon, casse = (await appel("eq"))["result"]
    assert (salon["order"], salon["fx_bypass"], salon["channel_fx"]) == (["FL", "FR"], ["reverb"], None)
    assert casse == {"id": 6, "name": "Cassé", "error": "layout inconnu"}

    # Seul le canal retouché change ; les réglages du profil restent
    config = serveur.profils[0]["config"]
    await appel("eq_bands", profile_id=5, bands={"FR": [{"@freq": "100"}]})
    assert serveur.appels[1:] == [("POST", "/eq/q", {
        "configLayouts": config, "eqListe": {"FL": [{"@freq": "80"}], "FR": [{"@freq": "100"}]}})]

    await appel("eq_effects", profile_id=5, channel_fx={"FL": {"mute": True}}, reverb_room={}, fx_bypass=[])
    attendu = {k: v for k, v in config.items() if k != "fx_bypass"} | {"channel_fx": {"FL": {"mute": True}}}
    assert serveur.appels[1:] == [
        ("PUT", "/eq/5", {"name": "Salon", "description": "d", "config": attendu})]

    for perdu in (6, 7):   # illisible, supprimé : rien n'est écrit
        assert not (await appel("eq_bands", profile_id=perdu, bands={}))["success"]
        assert len(serveur.appels) == 1


async def test_services(hass, serveur, entree):
    def service(nom):
        return hass.states.get(f"binary_sensor.homecine_{nom}")

    async def annoncer(**en_marche):
        await serveur.canal.send_json({"method": "RES.Services", "msg": [
            {**s, "running": en_marche.get(s["name"], s["running"])} for s in serveur.services]})

    await attendre(hass, lambda: service("snapcast"))
    assert (service("snapcast").state, service("vban").state) == ("on", "off")
    assert service("snapcast").attributes["device_class"] == "running"
    assert service("futur") is None   # pas encore géré par le serveur

    # Un message inattendu ne fige pas les capteurs
    await serveur.canal.send_json({"method": "RES.Services", "msg": None})
    await serveur.canal.send_json({"from": "192.0.2.5", "msg": {"State": ["?"]}})
    await annoncer(snapcast=False)
    await attendre(hass, lambda: service("snapcast").state == "off")

    # Redémarrage du serveur : indisponible, jamais « arrêté », jusqu'à la prochaine annonce
    await annoncer(snapcast=True)
    await attendre(hass, lambda: service("snapcast").state == "on")
    vus = []
    hass.bus.async_listen("state_changed", lambda e: vus.append(
        (e.data["entity_id"].split("_")[-1], e.data["new_state"].state)))
    liste, serveur.services = serveur.services, []
    ancien = serveur.canal
    await ancien.close()
    await attendre(hass, lambda: serveur.canal is not ancien)
    assert service("snapcast").state == "unavailable"
    serveur.services = liste
    await annoncer()
    await attendre(hass, lambda: service("snapcast").state == "on")
    assert [etat for nom, etat in vus if nom == "snapcast"] == ["unavailable", "on"]

    await hass.config_entries.async_unload(entree.entry_id)
    await attendre(hass, lambda: serveur.pages == 0)


async def test_appareils(hass, serveur, entree, hass_ws_client):
    un, deux = await hass_ws_client(hass), await hass_ws_client(hass)
    await attendre(hass, lambda: len(serveur.hp) == 2)   # canal déjà ouvert pour les services

    async def envoyer(ws, type_, **params):
        await ws.send_json_auto_id({"type": f"homecine/{type_}", **params})

    async def evenements(ws, nombre):
        recus = []
        while len(recus) < nombre:
            msg = await asyncio.wait_for(ws.receive_json(), 5)
            if msg["type"] == "event":
                recus.append(msg["event"])
        return recus

    await envoyer(un, "devices")
    premier = (await un.receive_json())["id"]
    liste = {"devices": [{"id": 1, "name": "Box", "ip": "192.0.2.5", "port": "3008",
                          "description": "", "type": "2.0", "online": True}]}
    son = {"ip": "192.0.2.5", "audio": {"pcm": "hw"}}
    assert await evenements(un, 2) == [liste, son]   # ni services, ni attente du prochain envoi

    # Deux pages, une seule connexion ; fermer l'une ne coupe pas l'autre
    await envoyer(deux, "devices")
    second = (await deux.receive_json())["id"]
    assert await evenements(deux, 2) == [liste, son]
    assert serveur.pages == 1
    await un.send_json_auto_id({"type": "unsubscribe_events", "subscription": premier})
    await envoyer(deux, "device_command", ip="192.0.2.5", method="Set.output.volume", percent=30)
    await evenements(deux, 1)
    assert serveur.hp[-1] == {"method": "Set.output.volume", "percent": 30, "targetIp": "192.0.2.5"}
    await envoyer(deux, "device_command", ip="192.0.2.5", method="Toggle.output.mute")
    assert await evenements(deux, 1) == [{"refusal": "Device 192.0.2.5 not available"}]

    # Un volume sans adresse partirait vers tous les appareils
    avant = len(serveur.hp)
    await envoyer(deux, "device_command", method="Set.output.volume", percent=100)
    while (msg := await deux.receive_json())["type"] != "result" or msg["success"]:
        pass
    assert len(serveur.hp) == avant

    # Sans page, le canal reste ouvert pour les services
    await deux.send_json_auto_id({"type": "unsubscribe_events", "subscription": second})
    assert (await deux.receive_json())["success"]
    assert serveur.pages == 1


async def test_agent(hass, serveur, entree, hass_ws_client):
    ws = await hass_ws_client(hass)

    async def appel(method, path, **autres):
        await ws.send_json_auto_id({
            "type": "homecine/agent", "ip": "192.0.2.5", "port": 3008, "method": method, "path": path, **autres})
        return await ws.receive_json()

    for method, path in (
        ("GET", "/info"), ("GET", "/amixser/sources/VBAN%20Avant/40"), ("GET", "/amixser/paires/a/1/40"),
        ("POST", "/snap/2/autostart/toggle"), ("DELETE", "/vban/canaux/ICUSB"),
    ):
        assert (await appel(method, path))["success"], path
        assert serveur.appels[-1][:2] == (method, f"/hp/192.0.2.5{path}?port=3008")
    assert (await appel("GET", "/ups/status"))["error"]["message"] == "I2C muet"

    faits = len(serveur.appels)
    for method, path in (
        ("POST", "/ota/client/update"), ("DELETE", "/snap/2"), ("GET", "/info?x=1"), ("GET", "/info/../ota/client"),
        ("PUT", "/vban/canaux/%2E%2E%2Fota"), ("PUT", "/vban/canaux/.."), ("GET", "/info\n"),
    ):
        assert not (await appel(method, path))["success"], path
    assert not (await appel("GET", "/info", ip="192.0.2.5/x"))["success"]
    assert len(serveur.appels) == faits


async def test_vban(hass, serveur, entree, hass_ws_client):
    ws = await hass_ws_client(hass)

    async def appel(type_, **params):
        serveur.appels.clear()
        await ws.send_json_auto_id({"type": f"homecine/{type_}", **params})
        return await ws.receive_json()

    assert set((await appel("vban"))["result"]) == {"streams", "state"}
    await appel("vban_select", targets=["192.0.2.5"], config={"Master": {}}, delay=500)
    assert serveur.appels == [("POST", "/vban/select", {
        "targetIp": ["192.0.2.5"], "server": {"Master": {}}, "startDelayMs": 500})]
    await appel("vban_stop")
    assert serveur.appels[0][:2] == ("DELETE", "/vban/state")

    flux = {"name": "Salon", "type": "send", "description": "", "isStarting": False, "config": {}}
    assert (await appel("vban_save", replaces=4, stream=flux))["result"] == 9
    assert serveur.appels == [("POST", "/vban", flux), ("DELETE", "/vban", {"id": 4})]
    # Refusée : l'ancienne reste
    serveur.refus = {"/vban": 400}
    assert (await appel("vban_save", replaces=4, stream=flux))["error"]["message"] == "config invalide"
    assert len(serveur.appels) == 1
    serveur.refus = {}
    await appel("vban_delete", stream_id=4)
    assert serveur.appels == [("DELETE", "/vban", {"id": 4})]


async def test_lecteurs(hass, serveur, entree, hass_ws_client):
    ws = await hass_ws_client(hass)

    async def appel(type_, **params):
        await ws.send_json_auto_id({"type": f"homecine/{type_}", **params})
        return await ws.receive_json()

    salon, neuf = (await appel("player_configs"))["result"]
    vides = {"StreamOutFifo": {}, "localStream": {}, "vban": {}, "input": {}, "output": {}}
    # Ni `arl` ni identifiant de compte : la page n'a pas à les connaître
    assert salon == {
        "id": 1, "name": "Salon", "type": "deezer", "alive": True, "autostart": True, "eq": "Salon",
        "account": {"connected": True, "verified": True, "expiresAt": 9},
        "fifo": {"label": "Multiroom", "enabled": True, "exists": False},
        "config": {**vides, "typeStream": "StreamOutFifo", "login": False,
                   "StreamOutFifo": {"path-audio": "/tmp/s", "channels": 8}}}
    assert neuf == {
        "id": 2, "name": "Neuf", "type": "radio", "alive": False, "autostart": False, "eq": None,
        "account": None, "fifo": None, "config": vides}

    serveur.appels.clear()
    assert (await appel("player_power", player_id=3, on=True))["success"]
    assert (await appel("player_power", player_id=3, on=False))["success"]
    assert [a[1] for a in serveur.appels] == ["/lecteur/3/start", "/lecteur/3/stop"]
