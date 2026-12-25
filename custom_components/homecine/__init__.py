"""Intégration HomeCine."""

from __future__ import annotations

import logging

from aiohttp import DummyCookieJar

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_HOST, CONF_PORT, CONF_TOKEN, Platform
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed, ConfigEntryNotReady
from homeassistant.helpers.aiohttp_client import (
    async_create_clientsession,
    async_get_clientsession,
)

from .client import HomeCineApi, HomeCineAuthError, HomeCineClient, HomeCineError
from .const import CONF_TOKEN_CREATED, CONF_WS_PORT

_LOGGER = logging.getLogger(__name__)

PLATFORMS = [Platform.MEDIA_PLAYER]

type HomeCineConfigEntry = ConfigEntry[HomeCineClient]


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
    return True


async def async_unload_entry(hass: HomeAssistant, entry: HomeCineConfigEntry) -> bool:
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)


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
