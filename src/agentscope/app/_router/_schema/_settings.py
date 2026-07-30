# -*- coding: utf-8 -*-
"""Application settings request and response schemas."""
from pydantic import BaseModel


class SettingsResponse(BaseModel):
    """Current user-scoped application settings."""

    global_bypass: bool


class UpdateSettingsRequest(BaseModel):
    """Fields accepted by the settings update endpoint."""

    global_bypass: bool
