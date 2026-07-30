# -*- coding: utf-8 -*-
"""Tests for credential-scoped chat model discovery."""

from unittest.async_case import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import HTTPException

from agentscope.app._router._credential import list_credential_models
from agentscope.app.storage import CredentialRecord
from agentscope.credential import ModelDiscoveryError, OpenAICredential


class OpenAIModelDiscoveryTest(IsolatedAsyncioTestCase):
    """Exercise OpenAI-compatible online model discovery."""

    async def test_online_models_are_validated_deduplicated_and_sorted(
        self,
    ) -> None:
        credential = OpenAICredential(
            id="cred-1",
            name="local",
            api_key="test-key",
            base_url="http://localhost:3000/v1/",
        )
        response = httpx.Response(
            200,
            json={
                "object": "list",
                "data": [
                    {"id": "z-model", "object": "model"},
                    {"id": "a-model", "object": "model"},
                    {"id": "z-model", "object": "model"},
                ],
            },
            request=httpx.Request(
                "GET",
                "http://localhost:3000/v1/models",
            ),
        )
        client = AsyncMock()
        client.get.return_value = response

        models = await credential._list_online_models(client)

        self.assertEqual([model.name for model in models], ["a-model", "z-model"])
        self.assertEqual(models[0].context_size, 128000)
        self.assertEqual(models[0].output_size, 32768)
        client.get.assert_awaited_once_with(
            "http://localhost:3000/v1/models",
            headers={"Authorization": "Bearer test-key"},
        )

    async def test_invalid_upstream_payload_is_rejected(self) -> None:
        credential = OpenAICredential(
            api_key="test-key",
            base_url="http://localhost:3000/v1",
        )
        response = httpx.Response(
            200,
            json={"data": [{"id": ""}]},
            request=httpx.Request(
                "GET",
                "http://localhost:3000/v1/models",
            ),
        )
        client = AsyncMock()
        client.get.return_value = response

        with self.assertRaisesRegex(ModelDiscoveryError, "invalid model entry"):
            await credential._list_online_models(client)

    async def test_router_converts_upstream_failure_to_bad_gateway(self) -> None:
        access = AsyncMock()
        access.resolve_credential.return_value = CredentialRecord(
            id="cred-1",
            user_id="lo",
            data={
                "id": "cred-1",
                "name": "manager",
                "type": "openai_credential",
                "api_key": "test-key",
                "base_url": "http://localhost:3000/v1",
            },
        )

        with patch.object(
            OpenAICredential,
            "list_available_models",
            new=AsyncMock(side_effect=httpx.ConnectError("secret endpoint")),
        ):
            with self.assertRaises(HTTPException) as raised:
                await list_credential_models("cred-1", "lo", access)

        self.assertEqual(raised.exception.status_code, 502)
        self.assertEqual(
            raised.exception.detail,
            "Unable to retrieve models from the credential's provider.",
        )

    async def test_openai_without_custom_base_url_uses_static_catalog(
        self,
    ) -> None:
        credential = OpenAICredential(api_key="test-key")

        models = await credential.list_available_models()

        self.assertGreater(len(models), 0)
        self.assertIn("gpt-4.1", {model.name for model in models})
