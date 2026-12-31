"""Un `media_player` par lecteur HomeCine."""

from __future__ import annotations

from base64 import b64decode
from datetime import datetime
from typing import Any

from homeassistant.components.media_player import (
    MediaPlayerEntity,
    MediaPlayerEntityFeature as Feature,
    MediaPlayerState,
    MediaType,
    RepeatMode,
)
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.util import dt as dt_util

from . import HomeCineConfigEntry, device_info
from .client import HomeCineClient, HomeCineError, is_progressing

# Les autres types (entrée ligne, radio…) n'ont ni piste ni transport côté serveur.
TRANSPORT_TYPES = {"spotify", "fileplayer", "deezer", "youtube"}
COVER_PATH = "/library/cover/"
COVER_DATA = "data:image/jpeg;base64,"  # pochette d'un fichier local, dans le message
TRANSPORT = (
    Feature.PLAY
    | Feature.PAUSE
    | Feature.NEXT_TRACK
    | Feature.PREVIOUS_TRACK
    | Feature.SEEK
)
REPEAT_TO_HA = {
    "off": RepeatMode.OFF,
    "context": RepeatMode.ALL,
    "track": RepeatMode.ONE,
}
REPEAT_FROM_HA = {ha: serv for serv, ha in REPEAT_TO_HA.items()}


async def async_setup_entry(
    hass: HomeAssistant,
    entry: HomeCineConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    client = entry.runtime_data
    known: set[int] = set()

    @callback
    def add_new() -> None:
        new = client.players.keys() - known
        known.update(new)
        if new:
            async_add_entities(HomeCinePlayer(client, entry.entry_id, i) for i in new)

    entry.async_on_unload(client.add_listener(add_new))
    add_new()


class HomeCinePlayer(MediaPlayerEntity):
    """Un lecteur : un service (Spotify, fichiers…) et sa sortie."""

    _attr_has_entity_name = True
    _attr_should_poll = False
    _attr_media_content_type = MediaType.MUSIC

    def __init__(self, client: HomeCineClient, entry_id: str, player_id: int) -> None:
        self._client = client
        self._id = player_id
        self._player = client.players[player_id]
        self._attr_name = self._player["name"]
        self._attr_unique_id = f"{entry_id}_{player_id}"
        self._attr_device_info = device_info(entry_id)

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(self._client.add_listener(self._updated))

    @callback
    def _updated(self) -> None:
        # Lecteur supprimé : le dernier état connu reste, `available` passe à faux.
        self._player = self._client.players.get(self._id, self._player)
        self.async_write_ha_state()

    @property
    def available(self) -> bool:
        return self._client.connected and self._id in self._client.players

    @property
    def supported_features(self) -> Feature:
        features = Feature.TURN_ON | Feature.TURN_OFF
        if self._player.get("type") in TRANSPORT_TYPES:
            features |= TRANSPORT
        if self.volume_level is not None and self._player.get("supports_volume") is not False:
            features |= Feature.VOLUME_SET | Feature.VOLUME_STEP
        # Absent d'un lecteur arrêté et de l'entrée audio.
        if self._player.get("repeat") is not None:
            features |= Feature.REPEAT_SET | Feature.SHUFFLE_SET
        return features

    @property
    def state(self) -> MediaPlayerState:
        if not self._player.get("alive"):
            return MediaPlayerState.OFF
        if is_progressing(self._player):
            return MediaPlayerState.PLAYING
        if self._player.get("paused") and self._track:
            return MediaPlayerState.PAUSED
        return MediaPlayerState.IDLE

    @property
    def volume_level(self) -> float | None:
        volume = self._player.get("volume")
        return None if volume is None else volume / 100

    @property
    def shuffle(self) -> bool | None:
        return self._player.get("shuffle")

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        # L'aléatoire de Home Assistant n'a que deux états. `smart_shuffle` absent : ce lecteur n'a pas
        # le mode intelligent ; `suggested` : titre en cours glissé par ce mode.
        attributes = {
            "smart_shuffle": self._player.get("smart_shuffle"),
            "suggested": self._track.get("suggested"),
        }
        return {key: value for key, value in attributes.items() if value is not None}

    @property
    def repeat(self) -> RepeatMode | None:
        return REPEAT_TO_HA.get(self._player.get("repeat"))

    @property
    def _track(self) -> dict[str, Any]:
        return self._player.get("track") or {}

    @property
    def _temp(self) -> dict[str, Any]:
        return self._player.get("temp") or {}

    @property
    def media_title(self) -> str | None:
        return self._track.get("title")

    @property
    def media_artist(self) -> str | None:
        return ", ".join(self._track.get("artists") or []) or None

    @property
    def media_album_name(self) -> str | None:
        return self._track.get("album")

    @property
    def media_image_url(self) -> str | None:
        url = self._track.get("cover_url") or ""
        return url if url.startswith(("http://", "https://", COVER_PATH, COVER_DATA)) else None

    async def async_get_media_image(self) -> tuple[bytes | None, str | None]:
        url = self.media_image_url
        if url and url.startswith(COVER_PATH):
            return await self._client.cover(url)
        if url and url.startswith(COVER_DATA):
            try:
                return b64decode(url.removeprefix(COVER_DATA)), "image/jpeg"
            except ValueError:
                return None, None
        return await super().async_get_media_image()

    @property
    def media_duration(self) -> float | None:
        ms = self._temp.get("duration_ms") or self._track.get("duration_ms")
        return ms / 1000 if ms else None

    @property
    def media_position(self) -> float | None:
        ms = self._temp.get("position_ms")
        return None if ms is None else ms / 1000

    @property
    def media_position_updated_at(self) -> datetime | None:
        if self.media_position is None:
            return None
        return dt_util.utc_from_timestamp(self._player["position_at"])

    async def _send(self, command: str, **params: Any) -> None:
        try:
            await self._client.control(self._id, command, **params)
        except HomeCineError as err:
            raise HomeAssistantError(str(err)) from err

    async def _power(self, action: str) -> None:
        try:
            await self._client.request("PUT", f"/lecteur/{self._id}/{action}", {})
        except HomeCineError as err:
            raise HomeAssistantError(str(err)) from err

    async def async_turn_on(self) -> None:
        await self._power("start")

    async def async_turn_off(self) -> None:
        await self._power("stop")

    async def async_media_play(self) -> None:
        # Par l'API et non le WebSocket : HomeCine peut refuser (compte Spotify pris ailleurs), et le dit ici.
        try:
            await self._client.ensure_started(self._id)
            await self._client.request("POST", f"/lecteur/{self._id}/command", {"cmd": "resume"})
        except HomeCineError as err:
            raise HomeAssistantError(str(err)) from err

    async def async_media_pause(self) -> None:
        # Déjà arrêté : « tout mettre en pause » ne doit pas échouer pour lui.
        if self._player.get("alive"):
            await self._send("Pause")

    async def async_media_next_track(self) -> None:
        await self._send("Next")

    async def async_media_previous_track(self) -> None:
        await self._send("Prev")

    async def async_media_seek(self, position: float) -> None:
        await self._send("Seek", position_ms=round(position * 1000))

    async def async_set_volume_level(self, volume: float) -> None:
        await self._send("SetVolume", value=round(volume * 100))

    async def async_set_shuffle(self, shuffle: bool) -> None:
        await self._send("SetShuffle", value=shuffle)

    async def async_set_repeat(self, repeat: RepeatMode) -> None:
        await self._send("SetRepeat", value=REPEAT_FROM_HA[repeat])
