# -*- coding: utf-8 -*-
"""Tests for user-facing session execution status derivation."""
from unittest import TestCase

from agentscope.app._service import SessionService, SessionStatus
from agentscope.message import Msg, TextBlock, ToolCallBlock, ToolCallState
from agentscope.types import ReplyFinishedReason


def _assistant_message(
    *,
    finished_reason: ReplyFinishedReason | None = None,
) -> Msg:
    """Build a minimal assistant reply for status tests."""
    return Msg(
        name="assistant",
        role="assistant",
        content=[TextBlock(text="result")],
        finished_reason=finished_reason,
    )


class SessionStatusDerivationTest(TestCase):
    """Session status exposes terminal outcomes as well as live states."""

    def test_running_takes_precedence_over_persisted_terminal_state(
        self,
    ) -> None:
        status = SessionService.derive_status(
            [
                _assistant_message(
                    finished_reason=ReplyFinishedReason.ERROR,
                ),
            ],
            is_running=True,
        )

        self.assertEqual(status, SessionStatus.RUNNING)

    def test_completed_reply_is_completed(self) -> None:
        status = SessionService.derive_status(
            [
                _assistant_message(
                    finished_reason=ReplyFinishedReason.COMPLETED,
                ),
            ],
        )

        self.assertEqual(status, SessionStatus.COMPLETED)

    def test_legacy_terminal_assistant_reply_is_completed(self) -> None:
        """Old persisted replies may not carry ``finished_reason``."""
        status = SessionService.derive_status([_assistant_message()])

        self.assertEqual(status, SessionStatus.COMPLETED)

    def test_error_and_iteration_limit_are_failed(self) -> None:
        for reason in (
            ReplyFinishedReason.ERROR,
            ReplyFinishedReason.EXCEED_MAX_ITERS,
        ):
            with self.subTest(reason=reason):
                status = SessionService.derive_status(
                    [_assistant_message(finished_reason=reason)],
                )

                self.assertEqual(status, SessionStatus.FAILED)

    def test_interrupted_reply_is_interrupted(self) -> None:
        status = SessionService.derive_status(
            [
                _assistant_message(
                    finished_reason=ReplyFinishedReason.INTERRUPTED,
                ),
            ],
        )

        self.assertEqual(status, SessionStatus.INTERRUPTED)

    def test_pending_tool_calls_keep_their_waiting_status(self) -> None:
        for state, expected in (
            (ToolCallState.ASKING, SessionStatus.AWAITING_PERMISSION),
            (
                ToolCallState.SUBMITTED,
                SessionStatus.AWAITING_EXTERNAL_RESULT,
            ),
        ):
            with self.subTest(state=state):
                message = Msg(
                    name="assistant",
                    role="assistant",
                    content=[
                        ToolCallBlock(
                            id="call-1",
                            name="tool",
                            input="{}",
                            state=state,
                        ),
                    ],
                )

                self.assertEqual(
                    SessionService.derive_status([message]),
                    expected,
                )

    def test_empty_context_is_idle(self) -> None:
        self.assertEqual(
            SessionService.derive_status([]),
            SessionStatus.IDLE,
        )
