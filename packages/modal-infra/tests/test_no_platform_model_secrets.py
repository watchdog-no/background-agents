"""Sandboxes receive no platform-injected model credentials.

Model provider keys come from the control plane's provider store, never from a
Modal secret attached at launch.
"""

import pytest

from src.sandbox.manager import SandboxConfig, SandboxManager


@pytest.fixture
def captured_launch(monkeypatch):
    """Capture the kwargs of the next sandbox launch instead of creating one."""
    captured: dict = {}

    async def fake_create_aio(*args, **kwargs):
        captured.update(kwargs)

        class FakeSandbox:
            object_id = "obj-no-secrets"
            stdout = None

        return FakeSandbox()

    fake_create_aio.aio = fake_create_aio
    monkeypatch.setattr("src.sandbox.launch.modal.Sandbox.create", fake_create_aio)
    return captured


async def test_create_attaches_no_platform_secrets(captured_launch):
    await SandboxManager().create_sandbox(
        SandboxConfig(
            clone_host="github.com",
            clone_username="x-access-token",
            repo_owner="acme",
            repo_name="repo",
        )
    )

    assert "secrets" not in captured_launch


async def test_restore_attaches_no_platform_secrets(captured_launch, monkeypatch):
    class FakeImage:
        object_id = "img-no-secrets"

    monkeypatch.setattr("src.sandbox.launch.modal.Image.from_id", lambda *a, **k: FakeImage())

    await SandboxManager().restore_from_snapshot(
        clone_host="github.com",
        clone_username="x-access-token",
        snapshot_image_id="img-abc",
        session_config={"repo_owner": "acme", "repo_name": "repo", "session_id": "sess-1"},
    )

    assert "secrets" not in captured_launch
