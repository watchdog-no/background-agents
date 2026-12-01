"""The noop provider: OpenCode config block and the stub LLM behind it."""

from __future__ import annotations

import asyncio
import json
import threading
from typing import TYPE_CHECKING
from unittest.mock import MagicMock

import httpx
import pytest

from sandbox_runtime.noop_llm_server import (
    NOOP_MODEL_IDS,
    NOOP_REASONING,
    NOOP_REPLY,
    make_server,
)
from sandbox_runtime.opencode_server import NOOP_API_KEY_ENV_VAR, OpenCodeServer
from sandbox_runtime.runtime_config import OpenCodeConfig

if TYPE_CHECKING:
    from collections.abc import Iterator
    from pathlib import Path


def make_opencode(tmp_path: Path, provider: str, model: str) -> OpenCodeServer:
    config = OpenCodeConfig(
        provider=provider,
        model=model,
        mcp_servers=(),
        has_repository=True,
        workspace_path=tmp_path,
        session_id="sess-1",
    )
    return OpenCodeServer(config, asyncio.Event(), MagicMock(), MagicMock(), environ={})


def test_noop_model_gets_an_openai_compatible_provider_block(tmp_path, monkeypatch):
    monkeypatch.delenv(NOOP_API_KEY_ENV_VAR, raising=False)
    config = make_opencode(tmp_path, "noop", "reasoning").build_config({})
    assert config["model"] == "noop/reasoning"
    block = config["provider"]["noop"]
    assert block["npm"] == "@ai-sdk/openai-compatible"
    assert block["options"]["baseURL"].startswith("http://127.0.0.1:")
    assert block["options"]["baseURL"].endswith("/v1")
    assert block["options"]["apiKey"]
    assert set(block["models"]) == {"default", "reasoning", "codex"}
    assert "anthropic" in config["provider"]


def test_noop_api_key_comes_from_the_environment(tmp_path, monkeypatch):
    monkeypatch.setenv(NOOP_API_KEY_ENV_VAR, "secret-key")
    config = make_opencode(tmp_path, "noop", "default").build_config({})
    assert config["provider"]["noop"]["options"]["apiKey"] == "secret-key"


def test_real_models_get_no_noop_block(tmp_path):
    config = make_opencode(tmp_path, "anthropic", "claude-opus-5-5").build_config({})
    assert "noop" not in config["provider"]


@pytest.fixture
def stub_url() -> Iterator[str]:
    server = make_server(port=0)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()
    server.server_close()


def test_models_endpoint_lists_the_noop_models(stub_url):
    body = httpx.get(f"{stub_url}/v1/models").json()
    assert [m["id"] for m in body["data"]] == list(NOOP_MODEL_IDS)


def test_non_streaming_completion(stub_url):
    response = httpx.post(
        f"{stub_url}/v1/chat/completions",
        json={"model": "default", "messages": [{"role": "user", "content": "hi"}]},
    )
    body = response.json()
    assert response.status_code == 200
    assert body["object"] == "chat.completion"
    assert body["choices"][0]["message"] == {"role": "assistant", "content": NOOP_REPLY}
    assert body["choices"][0]["finish_reason"] == "stop"
    assert body["usage"]["total_tokens"] == 2


def test_reasoning_model_returns_reasoning_content(stub_url):
    body = httpx.post(
        f"{stub_url}/v1/chat/completions", json={"model": "reasoning", "messages": []}
    ).json()
    assert body["choices"][0]["message"]["reasoning_content"] == NOOP_REASONING


def test_streaming_completion(stub_url):
    with httpx.stream(
        "POST",
        f"{stub_url}/v1/chat/completions",
        json={"model": "default", "stream": True, "messages": []},
    ) as response:
        assert response.headers["content-type"].startswith("text/event-stream")
        lines = [line for line in response.iter_lines() if line]
    assert lines[-1] == "data: [DONE]"
    chunks = [json.loads(line.removeprefix("data: ")) for line in lines[:-1]]
    assert all(c["object"] == "chat.completion.chunk" for c in chunks)
    text = "".join(c["choices"][0]["delta"].get("content") or "" for c in chunks if c["choices"])
    assert text == NOOP_REPLY
    finishes = [c["choices"][0]["finish_reason"] for c in chunks if c["choices"]]
    assert finishes[-1] == "stop"
    assert chunks[-1]["usage"]["total_tokens"] == 2


def test_unknown_path_is_404(stub_url):
    assert httpx.get(f"{stub_url}/nope").status_code == 404


def test_noop_reasoning_model_has_effort_variants(tmp_path):
    config = make_opencode(tmp_path, "noop", "reasoning").build_config({})
    models = config["provider"]["noop"]["models"]
    assert set(models["reasoning"]["variants"]) == {"low", "high"}
    assert "variants" not in models["default"]
