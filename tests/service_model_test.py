# -*- coding: utf-8 -*-
"""Tests for model construction from stored session configuration."""
from __future__ import annotations
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from pydantic import BaseModel

from agentscope.app._service._model import get_model
from agentscope.app.storage import ChatModelConfig


class _FakeParameters(BaseModel):
    """Minimal parameters model used by the fake chat model."""


class _FakeChatModel:
    """Capture constructor options without creating a provider client."""

    Parameters = _FakeParameters

    def __init__(
        self,
        *,
        credential: object,
        model: str,
        parameters: _FakeParameters | None,
        stream: bool = True,
    ) -> None:
        self.credential = credential
        self.model = model
        self.parameters = parameters
        self.stream = stream


class _FakeCredential:
    """OpenAI-shaped credential with a configurable base URL."""

    type = "openai_credential"

    def __init__(self, base_url: str | None) -> None:
        self.base_url = base_url

    @staticmethod
    def get_chat_model_class() -> type[_FakeChatModel]:
        return _FakeChatModel


class _FakeAccess:
    """Return the stored credential shape expected by ``get_model``."""

    async def resolve_credential(
        self,
        user_id: str,
        credential_id: str,
    ) -> SimpleNamespace:
        del user_id, credential_id
        return SimpleNamespace(data={"type": "openai_credential"})


class GetModelTest(unittest.IsolatedAsyncioTestCase):
    """Compatibility defaults for OpenAI-compatible endpoints."""

    async def test_custom_openai_endpoint_disables_streaming_by_default(
        self,
    ) -> None:
        config = ChatModelConfig(
            type="openai_credential",
            credential_id="credential-id",
            model="proxy-model",
            parameters={},
        )

        with patch(
            "agentscope.app._service._model.CredentialFactory.from_dict",
            return_value=_FakeCredential("http://localhost:3000/v1"),
        ):
            model = await get_model("lo", config, _FakeAccess())

        self.assertFalse(model.stream)

    async def test_custom_openai_endpoint_can_enable_streaming(self) -> None:
        config = ChatModelConfig(
            type="openai_credential",
            credential_id="credential-id",
            model="proxy-model",
            parameters={},
            stream=True,
        )

        with patch(
            "agentscope.app._service._model.CredentialFactory.from_dict",
            return_value=_FakeCredential("http://localhost:3000/v1"),
        ):
            model = await get_model("lo", config, _FakeAccess())

        self.assertTrue(model.stream)

    async def test_official_openai_endpoint_keeps_streaming_default(
        self,
    ) -> None:
        config = ChatModelConfig(
            type="openai_credential",
            credential_id="credential-id",
            model="gpt-model",
            parameters={},
        )

        with patch(
            "agentscope.app._service._model.CredentialFactory.from_dict",
            return_value=_FakeCredential(None),
        ):
            model = await get_model("lo", config, _FakeAccess())

        self.assertTrue(model.stream)


if __name__ == "__main__":
    unittest.main()
