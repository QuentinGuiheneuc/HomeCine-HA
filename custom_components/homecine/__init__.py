"""Intégration HomeCine."""

from __future__ import annotations

import logging

from aiohttp import DummyCookieJar

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_HOST, CONF_PORT, CONF_TOKEN, Platform
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed, ConfigEntryNotReady
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.aiohttp_client import (
    async_create_clientsession,
    async_get_clientsession,
)
from homeassistant.helpers.device_registry import DeviceEntryType, DeviceInfo
from homeassistant.helpers.typing import ConfigType

from .client import HomeCineApi, HomeCineAuthError, HomeCineClient, HomeCineError
from .const import CONF_TOKEN_CREATED, CONF_WS_PORT, DOMAIN
from .panel import async_hide_panel, async_setup_api, async_show_panel

_LOGGER = logging.getLogger(__name__)

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)
PLATFORMS = [Platform.BINARY_SENSOR, Platform.MEDIA_PLAYER]

type HomeCineConfigEntry = ConfigEntry[HomeCineClient]


def device_info(entry_id: str) -> DeviceInfo:
    """Le serveur, auquel sont rattachées toutes les entités."""
    return DeviceInfo(
        identifiers={(DOMAIN, entry_id)},
        name="HomeCine",
        manufacturer="HomeCine",
        entry_type=DeviceEntryType.SERVICE,
    )


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    await async_setup_api(hass)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: HomeCineConfigEntry) -> bool:
    client = HomeCineClient(
        async_get_clientsession(hass),
        entry.data[CONF_HOST],
        entry.data[CONF_PORT],
        entry.data[CONF_WS_PORT],
        entry.data[CONF_TOKEN],
    )
    try:
        await client.connect()
    except HomeCineAuthError as err:
        raise ConfigEntryAuthFailed(str(err)) from err
    except HomeCineError as err:
        raise ConfigEntryNotReady(str(err)) from err

    async def listen() -> None:
        try:
            await client.run()
        except HomeCineAuthError:
            entry.async_start_reauth(hass)

    entry.runtime_data = client
    entry.async_on_unload(client.close)
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    entry.async_create_background_task(hass, listen(), "homecine")
    await async_show_panel(hass)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: HomeCineConfigEntry) -> bool:
    if not await hass.config_entries.async_unload_platforms(entry, PLATFORMS):
        return False
    if hass.config_entries.async_loaded_entries(DOMAIN) in ([], [entry]):
        async_hide_panel(hass)
    return True


async def async_remove_entry(hass: HomeAssistant, entry: HomeCineConfigEntry) -> None:
    """Révoque le jeton que l'intégration a créé ; un jeton collé reste à l'utilisateur."""
    if not entry.data.get(CONF_TOKEN_CREATED):
        return
    session = async_create_clientsession(hass, cookie_jar=DummyCookieJar())
    api = HomeCineApi(session, entry.data[CONF_HOST], entry.data[CONF_PORT])
    try:
        await api.logout(entry.data[CONF_TOKEN])
    except HomeCineAuthError:
        pass  # déjà révoqué
    except HomeCineError as err:
        _LOGGER.warning("Jeton non révoqué, à faire dans HomeCine : %s", err)
