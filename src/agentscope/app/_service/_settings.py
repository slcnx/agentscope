# -*- coding: utf-8 -*-
"""Persistent application settings backed by the message-bus registry."""
from __future__ import annotations

from typing import TYPE_CHECKING

from pydantic import BaseModel

from .._bus_ops import enqueue_run_trigger
from ..message_bus import MessageBus, MessageBusKeys
from ..storage._utils import _ensure_team_members
from ...event import ConfirmResult, UserConfirmResultEvent
from ...message import ToolCallState
from ...permission import PermissionMode

if TYPE_CHECKING:
    from ..storage import SessionRecord, StorageBase


class AppSettings(BaseModel):
    """User-scoped settings that affect agent execution."""

    global_bypass: bool = False
    """Force every agent run to use bypass permission mode."""


class SettingsService:
    """Read and update persistent user-scoped application settings."""

    _GLOBAL_BYPASS_FIELD = "global_bypass"

    def __init__(
        self,
        message_bus: MessageBus,
        storage: "StorageBase | None" = None,
    ) -> None:
        self._message_bus = message_bus
        self._storage = storage

    async def get(self, user_id: str) -> AppSettings:
        """Return settings for ``user_id``, applying safe defaults."""
        values = await self._message_bus.registry_getall(
            MessageBusKeys.user_settings(user_id),
        )
        return AppSettings(
            global_bypass=(values.get(self._GLOBAL_BYPASS_FIELD) == "true"),
        )

    async def update(
        self,
        user_id: str,
        *,
        global_bypass: bool,
    ) -> AppSettings:
        """Persist and return the updated settings for ``user_id``."""
        await self._message_bus.registry_set(
            MessageBusKeys.user_settings(user_id),
            self._GLOBAL_BYPASS_FIELD,
            "true" if global_bypass else "false",
        )
        if global_bypass and self._storage is not None:
            await self._resume_all_bypassed_sessions(user_id)
        return AppSettings(global_bypass=global_bypass)

    async def resume_bypassed_session(
        self,
        user_id: str,
        session: "SessionRecord",
    ) -> bool:
        """Approve and resume ASKING calls already parked in ``session``."""
        if not session.state.context:
            return False
        last_msg = session.state.context[-1]
        if last_msg.role != "assistant":
            return False

        asking = [
            tool_call
            for tool_call in last_msg.get_content_blocks("tool_call")
            if tool_call.state == ToolCallState.ASKING
        ]
        if not asking:
            return False

        event = UserConfirmResultEvent(
            reply_id=last_msg.id,
            confirm_results=[
                ConfirmResult(
                    confirmed=True,
                    tool_call=tool_call.model_copy(deep=True),
                )
                for tool_call in asking
            ],
        )
        await enqueue_run_trigger(
            self._message_bus,
            user_id=user_id,
            session_id=session.id,
            agent_id=session.agent_id,
            kind=MessageBusKeys.WAKEUP_KIND_RESUME,
            inputs=event,
        )
        return True

    async def _resume_all_bypassed_sessions(self, user_id: str) -> int:
        """Resume parked sessions owned by a user, including team workers."""
        assert self._storage is not None
        sessions: dict[tuple[str, str], SessionRecord] = {}

        for agent in await self._storage.list_agents(user_id):
            for session in await self._storage.list_sessions(user_id, agent.id):
                sessions[(session.agent_id, session.id)] = session

        for team in await self._storage.list_teams(user_id):
            members = await _ensure_team_members(self._storage, user_id, team)
            for member in members:
                if member.owner_id != user_id:
                    continue
                session = await self._storage.get_session(
                    user_id,
                    member.agent_id,
                    member.session_id,
                )
                if session is not None:
                    sessions[(session.agent_id, session.id)] = session

        resumed = 0
        for session in sessions.values():
            resumed += int(
                await self.resume_bypassed_session(user_id, session),
            )
        return resumed

    async def resolve_permission_mode(
        self,
        user_id: str,
        stored_mode: PermissionMode,
    ) -> PermissionMode:
        """Return the mode effective for the next agent run."""
        settings = await self.get(user_id)
        if settings.global_bypass:
            return PermissionMode.BYPASS
        return stored_mode
