import pytest


@pytest.fixture(autouse=True)
def _custom(enable_custom_integrations, socket_enabled):
    """Charge custom_components/ et autorise le faux serveur local."""
