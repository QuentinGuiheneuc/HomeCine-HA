"""Configuration : adresse du serveur, puis compte ou jeton déjà créé."""

from __future__ import annotations

from collections.abc import Mapping
import logging
from typing import Any

from aiohttp import DummyCookieJar
import voluptuous as vol

from homeassistant.config_entries import SOURCE_REAUTH, ConfigFlow, ConfigFlowResult
from homeassistant.const import (
    CONF_EMAIL,
    CONF_HOST,
    CONF_PASSWORD,
    CONF_PORT,
    CONF_TOKEN,
)
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.aiohttp_client import async_create_clientsession
from homeassistant.helpers.selector import (
    TextSelector,
    TextSelectorConfig,
    TextSelectorType,
)

from .client import (
    HomeCineApi,
    HomeCineAuthError,
    HomeCineClient,
    HomeCineError,
    HomeCineRateLimitError,
    HomeCineUnsupportedError,
)
from .const import (
    CONF_TOKEN_CREATED,
    CONF_WS_PORT,
    DEFAULT_PORT,
    DEFAULT_WS_PORT,
    DOMAIN,
)

_LOGGER = logging.getLogger(__name__)

SECRET = TextSelector(TextSelectorConfig(type=TextSelectorType.PASSWORD))
SERVER_FIELDS = {
    vol.Required(CONF_HOST): str,
    vol.Required(CONF_PORT, default=DEFAULT_PORT): cv.port,
    vol.Required(CONF_WS_PORT, default=DEFAULT_WS_PORT): cv.port,
}
ACCOUNT_FIELDS = {vol.Required(CONF_EMAIL): str, vol.Required(CONF_PASSWORD): SECRET}
TOKEN_FIELDS = {vol.Required(CONF_TOKEN): SECRET}


class HomeCineConfigFlow(ConfigFlow, domain=DOMAIN):
    """Ajout du serveur, et remplacement d'un jeton refusé."""

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        return self.async_show_menu(step_id="user", menu_options=["account", "token"])

    async def async_step_reauth(
        self, entry_data: Mapping[str, Any]
    ) -> ConfigFlowResult:
        return self.async_show_menu(step_id="reauth", menu_options=["account", "token"])

    async def async_step_account(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        return await self._step("account", ACCOUNT_FIELDS, user_input)

    async def async_step_token(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        return await self._step("token", TOKEN_FIELDS, user_input)

    async def _step(
        self, step_id: str, fields: dict[Any, Any], user_input: dict[str, Any] | None
    ) -> ConfigFlowResult:
        reauth = self.source == SOURCE_REAUTH
        errors: dict[str, str] = {}
        if user_input is not None:
            # Le mot de passe reste tel quel : ses espaces comptent.
            user_input = {
                key: value.strip() if key in (CONF_HOST, CONF_EMAIL, CONF_TOKEN) else value
                for key, value in user_input.items()
            }
            known = self._get_reauth_entry().data if reauth else user_input
            server = {key: known[key] for key in (CONF_HOST, CONF_PORT, CONF_WS_PORT)}
            if not reauth:
                self._async_abort_entries_match(
                    {CONF_HOST: server[CONF_HOST], CONF_PORT: server[CONF_PORT]}
                )
            try:
                token = await self._token(server, user_input)
            except HomeCineAuthError:
                errors["base"] = "invalid_auth"
            except HomeCineRateLimitError:
                errors["base"] = "too_many_attempts"
            except HomeCineUnsupportedError:
                errors["base"] = "unsupported"
            except HomeCineError:
                errors["base"] = "cannot_connect"
            except ValueError:  # ni une IP ni un nom (ex. « http://… »)
                errors[CONF_HOST] = "invalid_host"
            else:
                access = {CONF_TOKEN: token, CONF_TOKEN_CREATED: CONF_EMAIL in user_input}
                if reauth:
                    return self.async_update_reload_and_abort(
                        self._get_reauth_entry(), data_updates=access
                    )
                return self.async_create_entry(title="HomeCine", data={**server, **access})
        schema = vol.Schema(fields if reauth else {**SERVER_FIELDS, **fields})
        return self.async_show_form(
            step_id=step_id,
            data_schema=self.add_suggested_values_to_schema(schema, user_input),
            errors=errors,
        )

    async def _token(self, server: dict[str, Any], user_input: dict[str, Any]) -> str:
        """Le jeton saisi, vérifié ; ou un nouveau, créé pour le compte."""
        session = async_create_clientsession(self.hass, cookie_jar=DummyCookieJar())

        async def check(token: str) -> None:
            client = HomeCineClient(
                session,
                server[CONF_HOST],
                server[CONF_PORT],
                server[CONF_WS_PORT],
                token,
            )
            await client.connect()
            await client.close()

        if CONF_TOKEN in user_input:
            await check(user_input[CONF_TOKEN])
            return user_input[CONF_TOKEN]

        api = HomeCineApi(session, server[CONF_HOST], server[CONF_PORT])
        password = user_input[CONF_PASSWORD]
        access_token = await api.login(user_input[CONF_EMAIL], password)
        try:
            # Avant de créer le jeton : un port faux en laisserait un, inutilisé, sur le serveur.
            await check(access_token)
            return await api.create_token(access_token, "Home Assistant", password)
        finally:
            try:
                await api.logout(access_token)
            except HomeCineError as err:
                _LOGGER.debug("Session provisoire non fermée : %s", err)
