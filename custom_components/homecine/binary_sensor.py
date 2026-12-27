"""Un capteur marche/arrêt par service de HomeCine-Serv (Snapcast, VBAN…)."""

from __future__ import annotations

from homeassistant.components.binary_sensor import (
    BinarySensorDeviceClass,
    BinarySensorEntity,
)
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from . import HomeCineConfigEntry, device_info
from .client import HomeCineClient


async def async_setup_entry(
    hass: HomeAssistant,
    entry: HomeCineConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    client = entry.runtime_data
    known: set[str] = set()

    @callback
    def add_new() -> None:
        new = client.services.keys() - known
        known.update(new)
        if new:
            async_add_entities([HomeCineService(client, entry.entry_id, name) for name in new])

    entry.async_on_unload(client.add_listener(add_new))
    add_new()


class HomeCineService(BinarySensorEntity):
    """Un service du serveur : en marche ou arrêté."""

    _attr_has_entity_name = True
    _attr_should_poll = False
    _attr_device_class = BinarySensorDeviceClass.RUNNING
    _attr_entity_category = EntityCategory.DIAGNOSTIC

    def __init__(self, client: HomeCineClient, entry_id: str, service: str) -> None:
        self._client = client
        self._service = service
        self._attr_name = client.services[service]["label"]
        self._attr_unique_id = f"{entry_id}_service_{service}"
        self._attr_device_info = device_info(entry_id)

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(self._client.add_listener(self.async_write_ha_state))

    @property
    def available(self) -> bool:
        return self._service in self._client.services

    @property
    def is_on(self) -> bool | None:
        return self._client.services.get(self._service, {}).get("running")
