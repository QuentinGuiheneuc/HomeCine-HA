"""Client de HomeCine-Serv : WebSocket `/lecteur-live`, et API REST (jeton, pochettes)."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager, suppress
import json
import logging
import struct
import time
from typing import Any
from urllib.parse import quote

import aiohttp
from yarl import URL

_LOGGER = logging.getLogger(__name__)

# Le serveur interroge chaque lecteur (jusqu'à 2 s chacun) avant d'envoyer Lecteur.Init.
INIT_TIMEOUT = 30
RECONNECT_DELAY = 5
# Une recherche interroge toutes les sources, YouTube compris.
API_TIMEOUT = 30
# Le serveur envoie un ping toutes les 30 s : au-delà, la connexion est morte.
SILENCE_TIMEOUT = 45
SEEK_TOLERANCE_MS = 2000
START_TIMEOUT = 10
# Entre deux relevés le serveur avance la position lui-même, 4 s au plus : il en faut davantage.
PLAY_PROOF_MS = 5000
PLAY_TIMEOUT = 15
SNAP_TIMEOUT = 10
# Snapcast reconnaît un client par cet identifiant : fixe, il garde son groupe.
SNAP_CLIENT = "homecine-ha"
SNAP_HELLO, SNAP_TIME = 5, 4

HEARTBEAT_KEYS = ("alive", "playing", "paused", "volume", "device_type", "supports_volume")


def _snap_message(kind: int, body: bytes) -> bytes:
    """Message du protocole binaire Snapcast : en-tête de 26 octets, puis le corps."""
    now = time.time()
    sent = int(now), int(now % 1 * 1_000_000)
    return struct.pack("<HHHiiiiI", kind, 0, 0, *sent, 0, 0, len(body)) + body


class HomeCineError(Exception):
    """Serveur injoignable ou réponse inattendue."""


class HomeCineAuthError(HomeCineError):
    """Jeton refusé."""


def is_progressing(player: dict[str, Any]) -> bool:
    """FilePlayer garde `playing` à vrai en pause : `paused` tranche."""
    return bool(player.get("playing")) and not player.get("paused")


class HomeCineRateLimitError(HomeCineError):
    """Trop d'échecs de connexion."""


class HomeCineUnsupportedError(HomeCineError):
    """Serveur sans jeton longue durée."""


class HomeCineApi:
    """API REST : compte, jeton longue durée, bibliothèque.

    `session` ne doit pas garder les cookies : le serveur préfère le cookie TOKEN
    de `/login` à l'en-tête Authorization.
    """

    def __init__(self, session: aiohttp.ClientSession, host: str, port: int) -> None:
        self._session = session
        self._url = URL.build(scheme="http", host=host, port=port)

    async def request(
        self,
        method: str,
        path: str,
        token: str | None = None,
        body: dict[str, Any] | None = None,
        params: dict[str, Any] | None = None,
    ) -> Any:
        """Appelle l'API ; `path` est déjà encodé."""
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        try:
            async with self._session.request(
                method,
                self._url.join(URL(path, encoded=True)),
                headers=headers,
                json=body,
                params=params,
                timeout=aiohttp.ClientTimeout(total=API_TIMEOUT),
            ) as resp:
                if resp.status in (401, 403):
                    raise await self._refusal(resp)
                if resp.status == 429:
                    raise HomeCineRateLimitError("trop de demandes, réessayez plus tard")
                if resp.status == 404:
                    raise HomeCineUnsupportedError("introuvable sur le serveur")
                reply = await resp.json()
                if resp.status >= 400:
                    error = str(reply.get("error") or reply.get("message") or f"réponse {resp.status} du serveur")
                    raise HomeCineError(error.removeprefix("Error: "))
                return reply
        except (aiohttp.ClientError, TimeoutError, ValueError) as err:
            raise HomeCineError(f"API injoignable ({type(err).__name__})") from err

    @staticmethod
    async def _refusal(resp: aiohttp.ClientResponse) -> HomeCineError:
        """Un 403 peut viser une source fermée ou un droit manquant : le jeton, lui, est bon."""
        try:
            reply = await resp.json()
        except (aiohttp.ContentTypeError, ValueError):
            reply = None
        if resp.status == 403 and isinstance(reply, dict):
            if reply.get("librairie"):
                return HomeCineError(str(reply.get("error") or f"source {reply['librairie']} fermée"))
            if reply.get("droit"):
                return HomeCineError(f"le jeton de Home Assistant n'a pas le droit « {reply['droit']} »")
        return HomeCineAuthError("identifiants refusés")

    async def login(self, email: str, password: str) -> str:
        """Jeton de session, valable 15 minutes."""
        reply = await self.request(
            "POST", "/login", body={"email": email, "password": password}
        )
        return reply["access_token"]

    async def create_token(self, access_token: str, name: str, password: str) -> str:
        """Jeton longue durée ; le serveur redemande le mot de passe."""
        reply = await self.request(
            "POST", "/user/tokens", access_token, {"name": name, "password": password}
        )
        return reply["token"]

    async def logout(self, token: str) -> None:
        """Ferme la session, ou révoque le jeton longue durée."""
        await self.request("POST", "/logout", token, {})


class HomeCineClient:
    """L'état de tous les lecteurs et des services du serveur."""

    def __init__(
        self, session: aiohttp.ClientSession, host: str, port: int, ws_port: int, token: str
    ) -> None:
        self._session = session
        self._api_url = URL.build(scheme="http", host=host, port=port)
        self._api = HomeCineApi(session, host, port)
        self._url = URL.build(scheme="ws", host=host, port=ws_port, path="/lecteur-live")
        self._token = token
        self._ws: aiohttp.ClientWebSocketResponse | None = None
        self._listeners: list[Callable[[], None]] = []
        self._state_requested = False
        self.players: dict[int, dict[str, Any]] = {}
        self.services: dict[str, dict[str, Any]] = {}
        self._positions: dict[int, float | None] = {}
        # Files d'attente et « j'aime » : pour la page HomeCine, pas pour les entités.
        self._message_listeners: list[Callable[[dict[str, Any]], None]] = []
        self._snaps: list[aiohttp.ClientWebSocketResponse] = []
        self._devices: aiohttp.ClientWebSocketResponse | None = None
        self._devices_task: asyncio.Task[None] | None = None
        self._device_watchers: list[Callable[[dict[str, Any]], None]] = []

    @property
    def connected(self) -> bool:
        return self._ws is not None and not self._ws.closed

    def add_listener(self, listener: Callable[[], None]) -> Callable[[], None]:
        self._listeners.append(listener)
        return lambda: self._listeners.remove(listener)

    def add_message_listener(
        self, listener: Callable[[dict[str, Any]], None]
    ) -> Callable[[], None]:
        self._message_listeners.append(listener)
        return lambda: self._message_listeners.remove(listener)

    async def request(
        self,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
        params: dict[str, Any] | None = None,
    ) -> Any:
        return await self._api.request(method, path, self._token, body, params)

    async def ensure_started(self, player_id: int) -> None:
        """Démarre un lecteur arrêté et attend qu'il réponde."""
        if self.players.get(player_id, {}).get("alive"):
            return
        await self.request("PUT", f"/lecteur/{player_id}/start", {})
        for _ in range(START_TIMEOUT * 2):
            if self.players.get(player_id, {}).get("alive"):
                return
            await asyncio.sleep(0.5)
        raise HomeCineError("le lecteur ne démarre pas")

    def _notify(self) -> None:
        for listener in list(self._listeners):
            listener()

    async def connect(self) -> None:
        """Ouvre la connexion et attend l'état initial."""
        try:
            async with asyncio.timeout(INIT_TIMEOUT):
                # Jeton en cookie et non en `?token=` : le serveur journalise les URL.
                self._ws = await self._session.ws_connect(
                    self._url,
                    headers={"Cookie": f"TOKEN={quote(self._token, safe='')}"},
                    timeout=aiohttp.ClientWSTimeout(ws_receive=SILENCE_TIMEOUT),
                )
                while not self._handle(await self._ws.receive_json()):
                    pass
        except HomeCineError:
            await self.close()
            raise
        except (aiohttp.ClientError, TimeoutError, TypeError, ValueError) as err:
            await self.close()
            raise HomeCineError(f"connexion impossible ({type(err).__name__})") from err
        except asyncio.CancelledError:
            await self.close()
            raise

    async def close(self) -> None:
        if self._ws is not None:
            await self._ws.close()
            self._ws = None

    async def run(self) -> None:
        """Écoute et se reconnecte, jusqu'à annulation ou refus du jeton."""
        # Tenu ouvert sans page affichée : l'état des services arrive par le canal des appareils.
        services = asyncio.create_task(self.watch_devices(lambda _: None))
        try:
            while True:
                if self._ws is not None:
                    try:
                        await self._listen(self._ws)
                    except TimeoutError:
                        _LOGGER.debug("Aucun signe de HomeCine depuis %s s", SILENCE_TIMEOUT)
                    _LOGGER.info("Connexion à HomeCine perdue")
                    await self.close()
                    self._notify()
                await asyncio.sleep(RECONNECT_DELAY)
                try:
                    await self.connect()
                except HomeCineAuthError:
                    raise
                except HomeCineError as err:
                    _LOGGER.debug("Reconnexion à HomeCine : %s", err)
        finally:
            services.cancel()
            await asyncio.gather(services, return_exceptions=True)
            await self.close()

    async def _listen(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        async for msg in ws:
            if msg.type is not aiohttp.WSMsgType.TEXT:
                continue
            try:
                self._handle(msg.json())
            except ValueError:
                _LOGGER.warning("Message illisible reçu de HomeCine")

    async def cover(self, path: str) -> tuple[bytes | None, str | None]:
        """Pochette servie par l'API (`/library/cover/…`), qui exige le jeton."""
        try:
            async with self._session.get(
                self._api_url.join(URL(path)),
                headers={"Authorization": f"Bearer {self._token}"},
                timeout=aiohttp.ClientTimeout(total=10),
            ) as resp:
                if resp.status == 200:
                    return await resp.read(), resp.content_type
        except (aiohttp.ClientError, TimeoutError) as err:
            _LOGGER.debug("Pochette indisponible : %s", type(err).__name__)
        return None, None

    @asynccontextmanager
    async def _open(self, path: str) -> AsyncIterator[aiohttp.ClientWebSocketResponse]:
        """Un autre canal temps réel du même serveur."""
        try:
            async with asyncio.timeout(SNAP_TIMEOUT):
                ws = await self._session.ws_connect(
                    self._url.with_path(path),
                    headers={"Cookie": f"TOKEN={quote(self._token, safe='')}"},
                    timeout=aiohttp.ClientWSTimeout(ws_receive=SILENCE_TIMEOUT),
                )
            async with ws:
                yield ws
        except (aiohttp.ClientError, TimeoutError, TypeError, ValueError) as err:
            raise HomeCineError(f"canal {path} injoignable ({type(err).__name__})") from err

    @staticmethod
    async def _snap_state(snap: aiohttp.ClientWebSocketResponse) -> dict[str, Any]:
        """Prochain état envoyé par `/Snap` : un dès l'ouverture, puis à chaque changement."""
        while True:
            state = await snap.receive_json()
            if isinstance(state, dict) and "group" in state:
                return state

    async def watch_snap(self, show: Callable[[dict[str, Any]], None]) -> None:
        """Transmet ce que dit `/Snap` (états, refus) jusqu'à annulation."""
        while True:
            try:
                async with self._open("/Snap") as snap:
                    self._snaps.append(snap)
                    try:
                        while True:
                            show(await snap.receive_json())
                    finally:
                        self._snaps.remove(snap)
            except HomeCineError as err:
                show({"error": str(err)})
            await asyncio.sleep(RECONNECT_DELAY)

    async def command_snap(self, method: str, params: dict[str, Any]) -> None:
        if not self._snaps:
            raise HomeCineError("Snapcast n'est pas connecté")
        try:
            await self._snaps[-1].send_json({"method": method, "params": params})
        except (aiohttp.ClientError, ConnectionError) as err:
            raise HomeCineError("commande non envoyée") from err

    async def watch_devices(self, show: Callable[[dict[str, Any]], None]) -> None:
        """Transmet l'état des appareils jusqu'à annulation.

        Une seule connexion pour toutes les pages et l'état des services.
        """
        self._device_watchers.append(show)
        try:
            if self._devices_task is None:
                self._devices_task = asyncio.create_task(self._run_devices())
            elif self._devices is not None:
                with suppress(HomeCineError):  # coupure à l'instant : `_run_devices` la signale
                    await self._ask_devices()
            await asyncio.Future()
        finally:
            self._device_watchers.remove(show)
            if not self._device_watchers:
                task, self._devices_task = self._devices_task, None
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def _ask_devices(self) -> None:
        await self.command_device("Get.Device")
        await self.command_device("Get.audio")

    def _set_services(self, rows: list[dict[str, Any]]) -> None:
        self.services = {row["name"]: row for row in rows if row["available"]}
        self._notify()

    async def _run_devices(self) -> None:
        def tell(event: dict[str, Any]) -> None:
            for show in list(self._device_watchers):
                show(event)

        while True:
            try:
                async with self._open("/controlOfDevice") as ws:
                    self._devices = ws
                    try:
                        await self._ask_devices()
                        while True:
                            msg = await ws.receive_json()
                            try:
                                if isinstance(msg, dict) and msg.get("method") == "RES.Services":
                                    self._set_services(msg["msg"])
                                elif event := self._device_event(msg):
                                    tell(event)
                            except (AttributeError, KeyError, TypeError):
                                _LOGGER.warning("Message inattendu sur le canal des appareils")
                    finally:
                        self._set_services([])
                        if self._devices is ws:
                            self._devices = None
            except HomeCineError as err:
                tell({"error": str(err)})
            await asyncio.sleep(RECONNECT_DELAY)

    @staticmethod
    def _device_event(msg: Any) -> dict[str, Any] | None:
        """Ce que la page utilise d'un message de `/controlOfDevice`."""
        if not isinstance(msg, dict):
            return None
        if msg.get("method") == "RES.Device":
            # Sans `allconfig` : la configuration complète des appareils n'a rien à faire dans la page.
            return {"devices": [
                {key: row.get(key) for key in ("id", "name", "ip", "port", "description", "type")}
                | {"online": row.get("isalive") in (1, "1", True)}
                for row in msg["msg"]
            ]}
        if msg.get("method") == "Error":
            return {"refusal": str(msg.get("error") or "erreur du serveur")}
        reply = msg.get("msg")
        if not msg.get("from") or not isinstance(reply, dict):
            return None
        if reply.get("status") == "error":
            return {"refusal": f"{msg['from']} : {reply.get('error')}"}
        audio = (reply.get("State") or {}).get("audio")
        return {"ip": msg["from"], "audio": audio} if audio else None

    async def command_device(self, method: str, **params: Any) -> None:
        if self._devices is None:
            raise HomeCineError("les appareils ne sont pas connectés")
        try:
            await self._devices.send_json({"method": method, **params})
        except (aiohttp.ClientError, ConnectionError) as err:
            raise HomeCineError("commande non envoyée") from err

    async def eq_profile(self, eq_id: int) -> dict[str, Any]:
        """Profil relu juste avant d'écrire : l'API remplace tout, FrontHome a pu le changer."""
        for profile in await self.request("GET", "/eq"):
            if profile["id"] == eq_id:
                if not profile.get("eq"):
                    raise HomeCineError(profile.get("error") or "profil illisible")
                return profile
        raise HomeCineError("ce profil n'existe plus")

    async def playback_problem(self, player_id: int) -> str | None:
        """Après une demande de lecture acceptée : ce qui empêche de l'entendre, s'il y a lieu."""
        name = f"« {self.players.get(player_id, {}).get('name', player_id)} »"
        start = None
        for _ in range(int(PLAY_TIMEOUT * 2)):
            position = self._positions.get(player_id)
            if position is not None:
                start = position if start is None else min(start, position)
                if position - start >= PLAY_PROOF_MS:
                    break
            await asyncio.sleep(0.5)
        else:
            player = self.players.get(player_id, {})
            if not player.get("alive"):
                cause = "s'est arrêté aussitôt : vérifiez sa configuration et son FIFO"
            elif player.get("track"):
                cause = "a chargé le titre mais n'avance pas : sa sortie est bloquée ou la source ne répond pas"
            else:
                cause = "n'a rien pu lire : fichier introuvable, source refusée ou sortie bloquée"
            return f"{name} {cause}. Détail dans le journal de HomeCine-Serv"

        state, pipes = await self._snap_and_pipes()
        if not (pipe := pipes.get(player_id)):
            return None  # sortie hors Snapcast : rien à vérifier d'ici
        streams = [s for s in state["streams"] if (s.get("uri") or {}).get("path") == pipe]
        if not streams:
            return f"{name} joue, mais aucun flux Snapcast ne lit sa sortie ({pipe})"
        label = ", ".join(f"« {s['id']} »" for s in streams)
        # `status` ne compte pas : HomeCine ne le relit que toutes les 60 s.
        ids = {s["id"] for s in streams}
        speakers = [
            (group.get("muted"), (client.get("config") or {}).get("volume") or {})
            for group in state["group"]
            if group.get("stream_id") in ids
            for client in group["clients"]
            if client.get("connected") and client["id"] != SNAP_CLIENT
        ]
        if not speakers:
            return f"{name} joue, mais aucune enceinte allumée n'écoute {label} : voir Snapcast"
        if all(muted or v.get("muted") or v.get("percent") == 0 for muted, v in speakers):
            return f"{name} joue, mais les enceintes de {label} sont coupées : voir Snapcast"
        return None

    async def _snap_and_pipes(self) -> tuple[dict[str, Any], dict[int, str | None]]:
        """État de Snapcast, et le tube où écrit chaque lecteur."""
        async with self._open("/Snap") as snap, asyncio.timeout(SNAP_TIMEOUT):
            state = await self._snap_state(snap)
        pipes = {
            row["id"]: (row["config"].get("StreamOutFifo") or {}).get("path-audio")
            for row in await self.request("GET", "/lecteur")
            if isinstance(row["config"], dict)  # « no data » : jamais configuré
        }
        return state, pipes

    async def streams(self) -> list[dict[str, Any]]:
        """Flux Snapcast, avec les lecteurs qui y jouent (même tube)."""
        state, pipes = await self._snap_and_pipes()
        return [
            {
                "id": stream["id"],
                "playing": stream.get("status") == "playing",
                "players": [
                    player_id
                    for player_id, pipe in pipes.items()
                    if pipe and pipe == (stream.get("uri") or {}).get("path")
                ],
            }
            for stream in state["streams"]
        ]

    async def relay_audio(
        self, stream_id: str, send: Callable[[bytes], Awaitable[None]]
    ) -> tuple[int, str]:
        """Relaie le son d'un flux jusqu'à la fermeture ; en rend le code et la raison."""
        async with self._open("/snaplive") as audio:
            hello = json.dumps({
                "MAC": "00:00:00:00:00:00", "HostName": "Home Assistant", "Version": "0.17.1",
                "ClientName": "HomeCine-HA", "OS": "web", "Arch": "web", "Instance": 1,
                "ID": SNAP_CLIENT, "SnapStreamProtocolVersion": 2,
            }).encode()
            await audio.send_bytes(
                _snap_message(SNAP_HELLO, struct.pack("<I", len(hello)) + hello)
            )
            drive = asyncio.create_task(self._drive_audio(audio, stream_id))
            try:
                while True:
                    msg = await audio.receive()
                    if msg.type is aiohttp.WSMsgType.BINARY:
                        await send(msg.data)
                    elif msg.type is aiohttp.WSMsgType.TEXT:  # seul texte prévu : un refus
                        raise HomeCineAuthError("HomeCine refuse l'accès au son")
                    else:
                        break
                if msg.type is not aiohttp.WSMsgType.CLOSE:
                    await drive  # fermé d'ici, ou connexion perdue : finit toujours par une erreur
                return msg.data or 1011, msg.extra or ""
            finally:
                drive.cancel()

    async def _drive_audio(
        self, audio: aiohttp.ClientWebSocketResponse, stream_id: str
    ) -> None:
        """Choisit le flux, puis entretient la connexion."""
        try:
            await self._route_audio(stream_id)
            while True:
                await audio.send_bytes(_snap_message(SNAP_TIME, bytes(8)))
                await asyncio.sleep(1)
        finally:
            await audio.close()

    async def _route_audio(self, stream_id: str) -> None:
        async with self._open("/Snap") as snap, asyncio.timeout(SNAP_TIMEOUT):
            while True:
                state = await self._snap_state(snap)
                for group in state["group"]:
                    clients = [client["id"] for client in group["clients"]]
                    if SNAP_CLIENT not in clients:
                        continue
                    if group["stream_id"] == stream_id:
                        return
                    if len(clients) > 1:
                        # Changer le flux du groupe changerait aussi celui des enceintes.
                        raise HomeCineError(
                            "« HomeCine-HA » est groupé avec des enceintes : sortez-le du groupe"
                        )
                    await snap.send_json({
                        "jsonrpc": "2.0", "id": 1, "method": "Group.SetStream",
                        "params": {"id": group["id"], "stream_id": stream_id},
                    })

    async def control(self, player_id: int, command: str, **params: Any) -> None:
        """Commande à un lecteur en marche : le refus du serveur n'irait que dans le journal."""
        if not self.players.get(player_id, {}).get("alive"):
            raise HomeCineError("ce lecteur est arrêté : le démarrer d'abord")
        await self.send(f"Lecteur.{command}", id=player_id, **params)

    async def send(self, method: str, **params: Any) -> None:
        if self._ws is None or self._ws.closed:
            raise HomeCineError("non connecté à HomeCine")
        try:
            await self._ws.send_json({"method": method, **params})
        except (aiohttp.ClientError, ConnectionError) as err:
            raise HomeCineError("commande non envoyée") from err

    def _handle(self, msg: Any) -> bool:
        """Applique un message ; vrai si c'est l'état initial."""
        if not isinstance(msg, dict):
            return False
        method = msg.get("method")

        if method == "Lecteur.AuthError":
            # Base du serveur indisponible : le jeton n'y est pour rien.
            if msg.get("reason") == "unavailable":
                raise HomeCineError("authentification indisponible côté serveur")
            raise HomeCineAuthError(msg.get("reason") or "jeton refusé")

        if method == "Lecteur.Init":
            self._state_requested = False
            self.players = {p["id"]: self._stamp(p) for p in msg.get("lecteurs", [])}
            self._notify()
            return True

        if method == "Lecteur.Update":
            self.players[msg["id"]] = self._stamp(msg["data"])
            self._notify()
        elif method == "Lecteur.Heartbeat":
            self._heartbeat(msg.get("lecteurs", []))
        elif method in ("Lecteur.Queue", "Lecteur.Like"):
            for listener in list(self._message_listeners):
                listener(msg)
        elif method == "Lecteur.Error":
            _LOGGER.warning("HomeCine, lecteur %s : %s", msg.get("id"), msg.get("error"))
        return False

    @staticmethod
    def _stamp(player: dict[str, Any]) -> dict[str, Any]:
        # Heure locale : l'horloge du serveur peut différer (`temp.updated_at`).
        return {**player, "position_at": time.time()}

    def _heartbeat(self, entries: list[dict[str, Any]]) -> None:
        """Reçu chaque seconde : ne prévient HA que si quelque chose a bougé."""
        seen = {entry["id"] for entry in entries}
        self._positions = {
            entry["id"]: (entry.get("temp") or {}).get("position_ms") for entry in entries
        }
        if seen - self.players.keys() and not self._state_requested and self._ws:
            # Lecteur créé après la connexion : le battement n'a ni son nom ni son type.
            self._state_requested = True
            asyncio.get_running_loop().create_task(self._request_state())

        changed = False
        for gone in self.players.keys() - seen:
            del self.players[gone]
            changed = True
        for entry in entries:
            player = self.players.get(entry["id"])
            if player is None or not self._differs(player, entry):
                continue
            update = {key: entry.get(key) for key in HEARTBEAT_KEYS}
            self.players[entry["id"]] = self._stamp(
                {**player, **update, "temp": entry.get("temp")}
            )
            changed = True
        if changed:
            self._notify()

    async def _request_state(self) -> None:
        try:
            await self.send("Lecteur.GetState")
        except HomeCineError:
            self._state_requested = False

    @staticmethod
    def _differs(player: dict[str, Any], entry: dict[str, Any]) -> bool:
        if any(player.get(key) != entry.get(key) for key in HEARTBEAT_KEYS):
            return True
        old, new = player.get("temp") or {}, entry.get("temp") or {}
        if old.get("duration_ms") != new.get("duration_ms"):
            return True
        before, after = old.get("position_ms"), new.get("position_ms")
        if before is None or after is None:
            return before is not after
        if is_progressing(player):
            before += (time.time() - player["position_at"]) * 1000
        return abs(after - before) > SEEK_TOLERANCE_MS
