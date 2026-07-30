# -*- coding: utf-8 -*-
"""Application settings endpoints."""
from fastapi import APIRouter, Depends

from ..deps import get_current_user_id, get_settings_service
from .._service import SettingsService
from ._schema import SettingsResponse, UpdateSettingsRequest


settings_router = APIRouter(prefix="/settings", tags=["settings"])


@settings_router.get("", response_model=SettingsResponse)
async def get_settings(
    user_id: str = Depends(get_current_user_id),
    service: SettingsService = Depends(get_settings_service),
) -> SettingsResponse:
    """Return the current user's application settings."""
    settings = await service.get(user_id)
    return SettingsResponse.model_validate(settings.model_dump())


@settings_router.patch("", response_model=SettingsResponse)
async def update_settings(
    body: UpdateSettingsRequest,
    user_id: str = Depends(get_current_user_id),
    service: SettingsService = Depends(get_settings_service),
) -> SettingsResponse:
    """Update the current user's application settings."""
    settings = await service.update(
        user_id,
        global_bypass=body.global_bypass,
    )
    return SettingsResponse.model_validate(settings.model_dump())
