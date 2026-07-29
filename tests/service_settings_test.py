# -*- coding: utf-8 -*-
"""Tests for persistent per-user application settings."""
from contextlib import AsyncExitStack
from unittest.mock import AsyncMock
from unittest import IsolatedAsyncioTestCase

from agentscope.app._service import SettingsService
from agentscope.app.message_bus import InMemoryMessageBus, MessageBusKeys
from agentscope.app.storage import (
    SessionConfig,
    SessionRecord,
    TeamData,
    TeamMember,
    TeamRecord,
)
from agentscope.app._router._schema import (
    UpdateSessionRequest,
    UpdateSettingsRequest,
)
from agentscope.app._router._session import update_session
from agentscope.app._router._settings import get_settings, update_settings
from agentscope.message import Msg, ToolCallBlock, ToolCallState
from agentscope.permission import PermissionMode
from agentscope.state import AgentState


class SettingsServiceTest(IsolatedAsyncioTestCase):
    """Global bypass is durable in the bus and isolated per user."""

    async def asyncSetUp(self) -> None:
        self._stack = AsyncExitStack()
        self.bus = await self._stack.enter_async_context(
            InMemoryMessageBus(),
        )
        self.service = SettingsService(self.bus)

    async def asyncTearDown(self) -> None:
        await self._stack.aclose()

    async def test_global_bypass_defaults_to_disabled(self) -> None:
        settings = await self.service.get("user-a")

        self.assertFalse(settings.global_bypass)
        self.assertEqual(
            await self.service.resolve_permission_mode(
                "user-a",
                PermissionMode.DEFAULT,
            ),
            PermissionMode.DEFAULT,
        )

    async def test_enabled_global_bypass_overrides_any_session_mode(self) -> None:
        await self.service.update("user-a", global_bypass=True)

        self.assertEqual(
            await self.service.resolve_permission_mode(
                "user-a",
                PermissionMode.EXPLORE,
            ),
            PermissionMode.BYPASS,
        )

    async def test_setting_persists_across_service_instances(self) -> None:
        await self.service.update("user-a", global_bypass=True)

        reloaded = SettingsService(self.bus)

        self.assertTrue((await reloaded.get("user-a")).global_bypass)
        self.assertFalse((await reloaded.get("user-b")).global_bypass)

    async def test_disabling_restores_stored_session_mode(self) -> None:
        await self.service.update("user-a", global_bypass=True)
        await self.service.update("user-a", global_bypass=False)

        self.assertEqual(
            await self.service.resolve_permission_mode(
                "user-a",
                PermissionMode.ACCEPT_EDITS,
            ),
            PermissionMode.ACCEPT_EDITS,
        )

    async def test_settings_router_contract_round_trip(self) -> None:
        updated = await update_settings(
            UpdateSettingsRequest(global_bypass=True),
            "user-a",
            self.service,
        )
        loaded = await get_settings("user-a", self.service)

        self.assertTrue(updated.global_bypass)
        self.assertTrue(loaded.global_bypass)

    async def test_bypass_resumes_existing_asking_tool_calls(self) -> None:
        """Switching to bypass approves every already parked ASKING call."""
        state = AgentState(
            context=[
                Msg(
                    id="reply-1",
                    name="technical-analyst",
                    role="assistant",
                    content=[
                        ToolCallBlock(
                            id="call-1",
                            name="PowerShell",
                            input='{"command":"Get-ChildItem"}',
                            state=ToolCallState.ASKING,
                        ),
                        ToolCallBlock(
                            id="call-2",
                            name="PowerShell",
                            input='{"command":"Get-Location"}',
                            state=ToolCallState.ASKING,
                        ),
                        ToolCallBlock(
                            id="external-1",
                            name="external",
                            input="{}",
                            state=ToolCallState.SUBMITTED,
                        ),
                    ],
                ),
            ],
        )
        state.reply_id = "reply-1"
        session = SessionRecord(
            id="session-1",
            user_id="user-a",
            agent_id="agent-1",
            config=SessionConfig(workspace_id="workspace-1"),
            state=state,
        )

        resumed = await self.service.resume_bypassed_session(
            "user-a",
            session,
        )

        self.assertTrue(resumed)
        entries = await self.bus.queue_drain(
            MessageBusKeys.wakeup_queue(),
        )
        self.assertEqual(len(entries), 1)
        payload = entries[0][1]
        self.assertEqual(payload["kind"], MessageBusKeys.WAKEUP_KIND_RESUME)
        self.assertEqual(payload["session_id"], "session-1")
        self.assertEqual(payload["agent_id"], "agent-1")
        self.assertEqual(payload["input"]["reply_id"], "reply-1")
        self.assertEqual(
            {
                item["tool_call"]["id"]
                for item in payload["input"]["confirm_results"]
            },
            {"call-1", "call-2"},
        )
        self.assertTrue(
            all(
                item["confirmed"]
                for item in payload["input"]["confirm_results"]
            ),
        )

    async def test_enabling_global_bypass_resumes_owned_sessions(self) -> None:
        """The global switch also wakes already parked sessions."""
        state = AgentState(
            context=[
                Msg(
                    id="reply-2",
                    name="source-researcher",
                    role="assistant",
                    content=[
                        ToolCallBlock(
                            id="call-global",
                            name="PowerShell",
                            input='{"command":"Get-ChildItem"}',
                            state=ToolCallState.ASKING,
                        ),
                    ],
                ),
            ],
        )
        state.reply_id = "reply-2"
        session = SessionRecord(
            id="session-global",
            user_id="user-a",
            agent_id="agent-global",
            config=SessionConfig(workspace_id="workspace-global"),
            state=state,
        )
        storage = AsyncMock()
        storage.list_agents.return_value = [
            type("AgentRecord", (), {"id": "agent-global"})(),
        ]
        storage.list_sessions.return_value = [session]
        storage.list_teams.return_value = []
        service = SettingsService(self.bus, storage=storage)

        await service.update("user-a", global_bypass=True)

        entries = await self.bus.queue_drain(
            MessageBusKeys.wakeup_queue(),
        )
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0][1]["session_id"], "session-global")

    async def test_global_bypass_resumes_team_member_sessions(self) -> None:
        """Team-created agents omitted from list_agents are still resumed."""
        state = AgentState(
            context=[
                Msg(
                    id="reply-team",
                    name="technical-analyst",
                    role="assistant",
                    content=[
                        ToolCallBlock(
                            id="call-team",
                            name="PowerShell",
                            input='{"command":"Get-Location"}',
                            state=ToolCallState.ASKING,
                        ),
                    ],
                ),
            ],
        )
        state.reply_id = "reply-team"
        worker_session = SessionRecord(
            id="worker-session",
            user_id="user-a",
            agent_id="worker-agent",
            team_id="team-1",
            config=SessionConfig(workspace_id="workspace-team"),
            state=state,
        )
        team = TeamRecord(
            id="team-1",
            user_id="user-a",
            session_id="leader-session",
            data=TeamData(
                name="research-team",
                members=[
                    TeamMember(
                        owner_id="user-a",
                        agent_id="worker-agent",
                        session_id="worker-session",
                        role="created",
                    ),
                ],
            ),
        )
        storage = AsyncMock()
        storage.list_agents.return_value = []
        storage.list_teams.return_value = [team]
        storage.get_session.return_value = worker_session
        service = SettingsService(self.bus, storage=storage)

        await service.update("user-a", global_bypass=True)

        entries = await self.bus.queue_drain(
            MessageBusKeys.wakeup_queue(),
        )
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0][1]["session_id"], "worker-session")
        self.assertEqual(entries[0][1]["agent_id"], "worker-agent")

    async def test_session_patch_to_bypass_resumes_parked_call(self) -> None:
        """The chat toolbar PATCH has execution semantics, not just UI state."""
        state = AgentState(
            context=[
                Msg(
                    id="reply-patch",
                    name="technical-analyst",
                    role="assistant",
                    content=[
                        ToolCallBlock(
                            id="call-patch",
                            name="PowerShell",
                            input='{"command":"Get-ChildItem"}',
                            state=ToolCallState.ASKING,
                        ),
                    ],
                ),
            ],
        )
        state.reply_id = "reply-patch"
        existing = SessionRecord(
            id="session-patch",
            user_id="user-a",
            agent_id="agent-patch",
            config=SessionConfig(workspace_id="workspace-patch"),
            state=state,
        )
        storage = AsyncMock()
        storage.get_session.return_value = existing
        storage.upsert_session.side_effect = lambda **kwargs: existing.model_copy(
            update={"config": kwargs["config"], "state": kwargs["state"]},
        )

        updated = await update_session(
            session_id="session-patch",
            body=UpdateSessionRequest(permission_mode=PermissionMode.BYPASS),
            agent_id="agent-patch",
            user_id="user-a",
            storage=storage,
            access=AsyncMock(),
            settings_service=self.service,
        )

        self.assertEqual(
            updated.state.permission_context.mode,
            PermissionMode.BYPASS,
        )
        entries = await self.bus.queue_drain(
            MessageBusKeys.wakeup_queue(),
        )
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0][1]["session_id"], "session-patch")
