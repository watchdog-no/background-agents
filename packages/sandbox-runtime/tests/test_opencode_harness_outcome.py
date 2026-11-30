"""How an OpenCode turn's events decide its outcome."""

from unittest.mock import MagicMock

import pytest

from sandbox_runtime.harness.base import HarnessPrompt
from sandbox_runtime.harness.opencode import OpencodeHarness


def make_harness() -> OpencodeHarness:
    harness = OpencodeHarness(
        client=MagicMock(),
        attachment_processor=MagicMock(),
        log=MagicMock(),
        limits=MagicMock(),
    )
    harness.session_id = "oc-session-123"
    return harness


async def _run_with_events(events):
    harness = make_harness()

    async def stream(_prompt):
        for event in events:
            yield event

    harness.stream_events = stream
    emitted = []

    async def emit(event):
        emitted.append(event)

    outcome = await harness.run_prompt(HarnessPrompt(message_id="msg-1", text="hi"), emit)
    return outcome, emitted


@pytest.mark.asyncio
async def test_a_failed_subagent_does_not_fail_the_parent_turn() -> None:
    child_error = {"type": "error", "error": "child broke", "isSubtask": True}
    outcome, emitted = await _run_with_events([child_error, {"type": "token", "content": "ok"}])
    assert outcome.success
    assert child_error in emitted


@pytest.mark.asyncio
async def test_a_parent_error_fails_the_turn() -> None:
    outcome, _emitted = await _run_with_events([{"type": "error", "error": "parent broke"}])
    assert not outcome.success
    assert outcome.error == "parent broke"


def test_the_builtin_tool_server_is_never_a_personal_connector():
    harness = OpencodeHarness(
        client=MagicMock(),
        attachment_processor=MagicMock(),
        log=MagicMock(),
        limits=MagicMock(),
        managed_mcp_names=("oi", "linear"),
    )
    assert harness.managed_mcp_names == ("linear",)
