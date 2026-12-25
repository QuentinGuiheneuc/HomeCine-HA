"""Page « HomeCine » de la barre latérale, et les commandes qu'elle utilise.

La page ne parle qu'à Home Assistant : le jeton HomeCine ne va jamais au navigateur.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any
from urllib.parse import quote

from aiohttp import web
import voluptuous as vol

from homeassistant.components import frontend, panel_custom, websocket_api
from homeassistant.components.http import HomeAssistantView, StaticPathConfig
from homeassistant.components.media_player import DOMAIN as MEDIA_PLAYER
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import entity_registry as er
from homeassistant.loader import async_get_integration

from .client import HomeCineClient, HomeCineError
from .const import DOMAIN

PANEL_URL = "homecine"
STATIC_URL = "/homecine_static"
COVER_PREFIX = "/library/cover/"

KINDS = {
    "providers": "/library/providers",
    "search": "/library/search",
    "tracks": "/library/trackliste",
    "playlists": "/library/playlists",
    "albums": "/library/albums",
    "artists": "/library/artists",
    "categories": "/library/categories",
    "liked": "/library/like/all",
}
SNAP_COMMANDS = (
    "Client.SetVolume", "Client.SetGroup", "Client.SetChannelMap",
    "Group.SetStream", "Group.SetName", "Group.SetMute", "Group.SetClients", "Group.Delete",
    "Server.DeleteClient", "Server.DeleteDisconnected",
)
EQ_EFFECTS = ("channel_fx", "reverb_room", "fx_bypass")
COMMANDS = ("GetQueue", "GetLike", "ToggleLike", "ClearQueue", "RemoveFromQueue", "MoveInQueue")


async def async_setup_api(hass: HomeAssistant) -> None:
    """Une fois par démarrage de Home Assistant."""
    await hass.http.async_register_static_paths(
        [StaticPathConfig(STATIC_URL, str(Path(__file__).parent / "frontend"), True)]
    )
    hass.http.register_view(CoverView)
    hass.http.register_view(AudioView)
    for command in (
        ws_snap, ws_snap_command, ws_snap_restore, ws_eq, ws_eq_bands, ws_eq_effects
    ):
        websocket_api.async_register_command(hass, command)
    for command in (ws_players, ws_streams, ws_library, ws_play, ws_command, ws_subscribe):
        websocket_api.async_register_command(hass, command)


async def async_show_panel(hass: HomeAssistant) -> None:
    if PANEL_URL in hass.data.get(frontend.DATA_PANELS, {}):
        return
    integration = await async_get_integration(hass, DOMAIN)
    await panel_custom.async_register_panel(
        hass,
        frontend_url_path=PANEL_URL,
        webcomponent_name="homecine-panel",
        sidebar_title="HomeCine",
        sidebar_icon="mdi:speaker-multiple",
        module_url=f"{STATIC_URL}/homecine-panel.js?v={integration.version}",
    )


@callback
def async_hide_panel(hass: HomeAssistant) -> None:
    frontend.async_remove_panel(hass, PANEL_URL, warn_if_unknown=False)


def _entry(hass: HomeAssistant) -> Any:
    # shortcut: la page ne montre que le premier serveur, à revoir si plusieurs sont ajoutés.
    entries = hass.config_entries.async_loaded_entries(DOMAIN)
    if not entries:
        raise HomeCineError("HomeCine n'est pas connecté")
    return entries[0]


def _client(hass: HomeAssistant) -> HomeCineClient:
    return _entry(hass).runtime_data


def _reply(handler):
    """Renvoie le résultat, ou l'erreur de HomeCine, à la page."""

    @websocket_api.async_response
    async def wrapper(
        hass: HomeAssistant,
        connection: websocket_api.ActiveConnection,
        msg: dict[str, Any],
    ) -> None:
        try:
            connection.send_result(msg["id"], await handler(hass, msg))
        except HomeCineError as err:
            connection.send_error(msg["id"], "homecine_error", str(err))

    return wrapper


@websocket_api.websocket_command({vol.Required("type"): "homecine/players"})
@_reply
async def ws_players(hass: HomeAssistant, msg: dict[str, Any]) -> list[dict[str, Any]]:
    entry = _entry(hass)
    registry = er.async_get(hass)
    return [
        {
            "id": player_id,
            "name": player["name"],
            "type": player["type"],
            "entity_id": registry.async_get_entity_id(
                MEDIA_PLAYER, DOMAIN, f"{entry.entry_id}_{player_id}"
            ),
        }
        for player_id, player in entry.runtime_data.players.items()
    ]


@websocket_api.websocket_command({vol.Required("type"): "homecine/streams"})
@_reply
async def ws_streams(hass: HomeAssistant, msg: dict[str, Any]) -> list[dict[str, Any]]:
    return await _client(hass).streams()


@websocket_api.websocket_command(
    {
        vol.Required("type"): "homecine/library",
        vol.Required("kind"): vol.In(KINDS),
        vol.Inclusive("source", "item"): str,
        vol.Inclusive("item_id", "item"): str,
        vol.Inclusive("sub", "item"): vol.In(("tracks", "albums")),
        vol.Optional("q"): str,
        vol.Optional("sources"): [str],
        vol.Optional("page", default=1): vol.All(int, vol.Range(min=1)),
    }
)
@_reply
async def ws_library(hass: HomeAssistant, msg: dict[str, Any]) -> Any:
    path = KINDS[msg["kind"]]
    if "sub" in msg:
        source, item_id = (quote(msg[key], safe="") for key in ("source", "item_id"))
        path = f"{path}/{source}/{item_id}/{msg['sub']}"
    params: dict[str, Any] = {"page": msg["page"], "pageSize": 50}
    if msg.get("q"):
        params["q"] = msg["q"]
    if msg.get("sources"):
        params["sources"] = ",".join(msg["sources"])
    return await _client(hass).request("GET", path, params=params)


@websocket_api.websocket_command(
    {
        vol.Required("type"): "homecine/play",
        vol.Optional("player_id"): int,
        vol.Required("media_type"): vol.In(("track", "album", "artist", "playlist")),
        vol.Required("item"): dict,
        vol.Optional("add", default=False): bool,
    }
)
@_reply
async def ws_play(hass: HomeAssistant, msg: dict[str, Any]) -> Any:
    client = _client(hass)
    item, media_type = msg["item"], msg["media_type"]
    mode = "add" if msg["add"] else "replace"

    if item.get("source") == "playlist":  # playlist maison : le serveur choisit les lecteurs
        item_id = quote(str(item.get("id")), safe="")
        return await client.request(
            "POST", f"/library/db-playlists/{item_id}/play", {"mode": mode}
        )

    if (player_id := msg.get("player_id")) is None:
        raise HomeCineError("aucun lecteur choisi")
    await client.ensure_started(player_id)
    if media_type == "track" and msg["add"]:
        return await client.request(
            "POST", "/library/enqueue", {"track": {**item, "lecteurId": player_id}}
        )
    body = {
        "source": item.get("source"),
        "type": media_type,
        "id": item.get("sourceId") if media_type == "track" else item.get("id"),
        "lecteurId": player_id,
        "mode": mode,
    }
    if item.get("uri"):
        body["uri"] = item["uri"]
    return await client.request("POST", "/library/play", body)


@websocket_api.websocket_command(
    {
        vol.Required("type"): "homecine/command",
        vol.Required("player_id"): int,
        vol.Required("command"): vol.In(COMMANDS),
        vol.Optional("params", default={}): {vol.In(("index", "from", "to")): int},
    }
)
@_reply
async def ws_command(hass: HomeAssistant, msg: dict[str, Any]) -> None:
    await _client(hass).send(
        f"Lecteur.{msg['command']}", id=msg["player_id"], **msg["params"]
    )


@websocket_api.websocket_command({vol.Required("type"): "homecine/subscribe"})
@callback
def ws_subscribe(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Files d'attente et « j'aime », au fil de l'eau."""
    try:
        client = _client(hass)
    except HomeCineError as err:
        connection.send_error(msg["id"], "homecine_error", str(err))
        return

    @callback
    def forward(message: dict[str, Any]) -> None:
        connection.send_message(websocket_api.event_message(msg["id"], message))

    connection.subscriptions[msg["id"]] = client.add_message_listener(forward)
    connection.send_result(msg["id"])


@websocket_api.websocket_command({vol.Required("type"): "homecine/snap"})
@callback
def ws_snap(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """État de Snapcast (groupes, enceintes, flux), à chaque changement."""
    try:
        entry = _entry(hass)
    except HomeCineError as err:
        connection.send_error(msg["id"], "homecine_error", str(err))
        return

    @callback
    def forward(message: dict[str, Any]) -> None:
        connection.send_message(websocket_api.event_message(msg["id"], message))

    connection.send_result(msg["id"])
    task = entry.async_create_background_task(
        hass, entry.runtime_data.watch_snap(forward), "homecine_snap"
    )
    connection.subscriptions[msg["id"]] = task.cancel


@websocket_api.websocket_command(
    {
        vol.Required("type"): "homecine/snap_command",
        vol.Required("method"): vol.In(SNAP_COMMANDS),
        vol.Optional("params", default={}): dict,
    }
)
@_reply
async def ws_snap_command(hass: HomeAssistant, msg: dict[str, Any]) -> None:
    await _client(hass).command_snap(msg["method"], msg["params"])


@websocket_api.websocket_command({vol.Required("type"): "homecine/snap_restore"})
@_reply
async def ws_snap_restore(hass: HomeAssistant, msg: dict[str, Any]) -> Any:
    return await _client(hass).request("POST", "/snap/restore", {})


@websocket_api.websocket_command({vol.Required("type"): "homecine/eq"})
@_reply
async def ws_eq(hass: HomeAssistant, msg: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        {
            "id": profile["id"],
            "name": profile["name"],
            "error": profile.get("error"),
            **(
                {
                    "rate": profile["eq"]["config"]["rate"],
                    "order": profile["eq"]["config"]["order"],
                    "bands": profile["eq"]["eqListe"],
                    **{key: profile["config"].get(key) for key in EQ_EFFECTS},
                }
                if profile.get("eq")
                else {}
            ),
        }
        for profile in await _client(hass).request("GET", "/eq")
    ]


@websocket_api.websocket_command(
    {
        vol.Required("type"): "homecine/eq_bands",
        vol.Required("profile_id"): int,
        vol.Required("bands"): {str: [dict]},
    }
)
@_reply
async def ws_eq_bands(hass: HomeAssistant, msg: dict[str, Any]) -> None:
    client = _client(hass)
    profile = await client.eq_profile(msg["profile_id"])
    await client.request("POST", "/eq/q", {
        "configLayouts": {**profile["config"], **profile["eq"]["configLayouts"]},
        "eqListe": {**profile["eq"]["eqListe"], **msg["bands"]},
    })


@websocket_api.websocket_command(
    {
        vol.Required("type"): "homecine/eq_effects",
        vol.Required("profile_id"): int,
        vol.Required("channel_fx"): dict,
        vol.Required("reverb_room"): dict,
        vol.Required("fx_bypass"): [str],
    }
)
@_reply
async def ws_eq_effects(hass: HomeAssistant, msg: dict[str, Any]) -> None:
    client = _client(hass)
    profile = await client.eq_profile(msg["profile_id"])
    config = {key: value for key, value in profile["config"].items() if key not in EQ_EFFECTS}
    # Absent = défaut, comme FrontHome.
    config.update({key: msg[key] for key in EQ_EFFECTS if msg[key]})
    await client.request("PUT", f"/eq/{msg['profile_id']}", {
        "name": profile["name"], "description": profile.get("description") or "", "config": config,
    })


class CoverView(HomeAssistantView):
    """Pochettes servies par HomeCine, pour un utilisateur connecté à Home Assistant."""

    url = "/api/homecine/cover"
    name = "api:homecine:cover"

    async def get(self, request: web.Request) -> web.Response:
        path = request.query.get("path", "")
        if not path.startswith(COVER_PREFIX) or ".." in path:
            return web.Response(status=400)
        try:
            body, content_type = await _client(request.app["hass"]).cover(path)
        except HomeCineError:
            return web.Response(status=503)
        if body is None:
            return web.Response(status=404)
        return web.Response(
            body=body,
            content_type=content_type,
            headers={"Cache-Control": "private, max-age=86400"},
        )


class AudioView(HomeAssistantView):
    """Son d'un flux Snapcast, pour les visuels : WebSocket ouvert par une adresse signée."""

    url = "/api/homecine/audio"
    name = "api:homecine:audio"

    async def get(self, request: web.Request) -> web.StreamResponse:
        hass = request.app["hass"]
        try:
            entry = _entry(hass)
        except HomeCineError:
            return web.Response(status=503)
        # Sans battement : snapserver répond chaque seconde, une page disparue se voit à l'envoi.
        page = web.WebSocketResponse()
        await page.prepare(request)
        # Lié à l'entrée : retirer l'intégration coupe aussi le son.
        relay = entry.async_create_background_task(
            hass,
            entry.runtime_data.relay_audio(request.query.get("stream", ""), page.send_bytes),
            "homecine_audio",
        )
        # La page n'envoie rien : cette lecture ne finit qu'à son départ.
        gone = asyncio.create_task(page.receive())
        try:
            await asyncio.wait({relay, gone}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            relay.cancel()
            gone.cancel()
        await asyncio.wait({relay, gone})
        code, reason = 1001, ""
        if not relay.cancelled():
            try:
                code, reason = relay.result()
            except HomeCineError as err:
                code, reason = 1011, str(err)
        # 123 octets : la limite du protocole.
        await page.close(code=code, message=reason.encode()[:123].decode(errors="ignore").encode())
        return page
