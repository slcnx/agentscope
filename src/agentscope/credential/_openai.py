# -*- coding: utf-8 -*-
"""The OpenAI credential."""

import copy
from typing import TYPE_CHECKING, Literal, Type

import httpx
from pydantic import ConfigDict, Field, SecretStr

from ._base import CredentialBase, ModelDiscoveryError

if TYPE_CHECKING:
    from ..embedding import EmbeddingModelBase
    from ..model import ChatModelBase, ModelCard
    from ..tts import TTSModelBase


class OpenAICredential(CredentialBase):
    """The OpenAI credential model."""

    model_config = ConfigDict(
        title="OpenAI API",
    )

    type: Literal["openai_credential"] = "openai_credential"
    """The credential type."""

    api_key: SecretStr = Field(
        description="The OpenAI API key.",
    )
    """The API key."""

    organization: str | None = Field(
        default=None,
        description="The OpenAI organization ID.",
    )
    """The OpenAI organization ID."""

    base_url: str | None = Field(
        default=None,
        description=(
            "The base URL for the OpenAI API. "
            "Can be used for OpenAI-compatible endpoints."
        ),
    )
    """Custom base URL for OpenAI-compatible endpoints."""

    async def list_available_models(self) -> list["ModelCard"]:
        """Discover models from a custom OpenAI-compatible endpoint.

        The official OpenAI credential keeps using AgentScope's curated
        catalog. A custom ``base_url`` is credential-specific, so its model
        list is fetched online from the standard ``/models`` endpoint.
        """
        if not self.base_url:
            return self.list_models()

        async with httpx.AsyncClient(
            timeout=httpx.Timeout(10.0),
            follow_redirects=False,
        ) as client:
            return await self._list_online_models(client)

    async def _list_online_models(
        self,
        client: httpx.AsyncClient,
    ) -> list["ModelCard"]:
        """Fetch and validate an OpenAI-compatible model listing."""
        from ..model import ModelCard, OpenAIChatModel

        if not self.base_url:
            raise ModelDiscoveryError(
                "A base URL is required for online discovery.",
            )

        headers = {
            "Authorization": f"Bearer {self.api_key.get_secret_value()}",
        }
        if self.organization:
            headers["OpenAI-Organization"] = self.organization

        response = await client.get(
            f"{self.base_url.rstrip('/')}/models",
            headers=headers,
        )
        response.raise_for_status()
        try:
            payload = response.json()
        except ValueError as exc:
            raise ModelDiscoveryError(
                "The provider returned invalid JSON.",
            ) from exc

        if not isinstance(payload, dict) or not isinstance(
            payload.get("data"),
            list,
        ):
            raise ModelDiscoveryError(
                "The provider returned an invalid model list.",
            )

        names: set[str] = set()
        for item in payload["data"]:
            if not isinstance(item, dict):
                raise ModelDiscoveryError(
                    "The provider returned an invalid model entry.",
                )
            model_id = item.get("id")
            if not isinstance(model_id, str) or not model_id.strip():
                raise ModelDiscoveryError(
                    "The provider returned an invalid model entry.",
                )
            names.add(model_id.strip())

        base_schema = OpenAIChatModel.Parameters.model_json_schema()
        properties = copy.deepcopy(base_schema.get("properties", {}))
        properties.pop("voice", None)
        if "max_tokens" in properties:
            properties["max_tokens"]["maximum"] = 32768
        parameter_schema = {
            "type": "object",
            "properties": properties,
            "required": base_schema.get("required", []),
        }

        return [
            ModelCard(
                name=name,
                label=name,
                status="active",
                context_size=128000,
                output_size=32768,
                parameter_schema=parameter_schema,
                parameters_overrides={},
            )
            for name in sorted(names)[:1000]
        ]

    @classmethod
    def get_chat_model_class(cls) -> Type["ChatModelBase"]:
        """Return the OpenAIChatModel class."""
        from ..model import OpenAIChatModel

        return OpenAIChatModel

    @classmethod
    def get_embedding_model_class(cls) -> Type["EmbeddingModelBase"]:
        """Return the OpenAIEmbeddingModel class."""
        from ..embedding import OpenAIEmbeddingModel

        return OpenAIEmbeddingModel

    @classmethod
    def get_tts_model_classes(cls) -> list[Type["TTSModelBase"]]:
        """Return the OpenAI TTS model classes."""
        from ..tts import OpenAITTSModel

        return [OpenAITTSModel]
