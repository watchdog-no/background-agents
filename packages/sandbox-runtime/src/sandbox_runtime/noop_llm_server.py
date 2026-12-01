"""Stub OpenAI-compatible LLM server behind the ``noop`` model provider.

Serves ``/v1/models`` and ``/v1/chat/completions`` (streaming and not) with a
canned assistant reply, so sessions can run end to end without a real model.
Standard library only. Run with ``python -m sandbox_runtime.noop_llm_server``.
"""

from __future__ import annotations

import json
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Final

from .constants import NOOP_LLM_PORT

NOOP_LLM_HOST: Final = "127.0.0.1"
NOOP_MODEL_IDS: Final = ("default", "reasoning", "codex")
NOOP_REPLY: Final = "This is a canned reply from the noop model provider."
NOOP_REASONING: Final = "Noop reasoning: nothing to think about."
NOOP_REASONING_MODEL_ID: Final = "reasoning"
_MAX_REQUEST_BYTES: Final = 16 * 1024 * 1024


def _usage() -> dict[str, int]:
    return {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}


def models_payload() -> dict[str, Any]:
    return {
        "object": "list",
        "data": [
            {"id": model, "object": "model", "created": 0, "owned_by": "noop"}
            for model in NOOP_MODEL_IDS
        ],
    }


def completion_payload(model: str) -> dict[str, Any]:
    message: dict[str, Any] = {"role": "assistant", "content": NOOP_REPLY}
    if model == NOOP_REASONING_MODEL_ID:
        message["reasoning_content"] = NOOP_REASONING
    return {
        "id": "chatcmpl-noop",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": model,
        "choices": [{"index": 0, "message": message, "finish_reason": "stop"}],
        "usage": _usage(),
    }


def completion_chunks(model: str) -> list[dict[str, Any]]:
    """The ``chat.completion.chunk`` objects of a streamed reply, in order."""

    def chunk(delta: dict[str, Any], finish_reason: str | None = None) -> dict[str, Any]:
        return {
            "id": "chatcmpl-noop",
            "object": "chat.completion.chunk",
            "created": int(time.time()),
            "model": model,
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}],
        }

    chunks = [chunk({"role": "assistant", "content": ""})]
    if model == NOOP_REASONING_MODEL_ID:
        chunks.append(chunk({"reasoning_content": NOOP_REASONING}))
    chunks.append(chunk({"content": NOOP_REPLY}))
    chunks.append(chunk({}, "stop"))
    # OpenAI sends usage in a final chunk with no choices.
    chunks.append(
        {
            "id": "chatcmpl-noop",
            "object": "chat.completion.chunk",
            "created": int(time.time()),
            "model": model,
            "choices": [],
            "usage": _usage(),
        }
    )
    return chunks


class NoopLlmHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        """Stay quiet: request logs would flood the supervisor output."""

    def _send_json(self, payload: dict[str, Any], status: int = 200) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path.split("?")[0] in ("/v1/models", "/models"):
            self._send_json(models_payload())
        else:
            self._send_json({"error": {"message": "not found"}}, 404)

    def do_POST(self) -> None:
        length = min(int(self.headers.get("Content-Length") or 0), _MAX_REQUEST_BYTES)
        raw = self.rfile.read(length) if length else b""
        if self.path.split("?")[0] not in ("/v1/chat/completions", "/chat/completions"):
            self._send_json({"error": {"message": "not found"}}, 404)
            return
        try:
            request = json.loads(raw or b"{}")
        except ValueError:
            self._send_json({"error": {"message": "invalid JSON"}}, 400)
            return
        if not isinstance(request, dict):
            self._send_json({"error": {"message": "invalid request"}}, 400)
            return
        model = str(request.get("model") or NOOP_MODEL_IDS[0])
        if not request.get("stream"):
            self._send_json(completion_payload(model))
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        for chunk in completion_chunks(model):
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()
        self.close_connection = True


def make_server(port: int = NOOP_LLM_PORT, host: str = NOOP_LLM_HOST) -> ThreadingHTTPServer:
    server = ThreadingHTTPServer((host, port), NoopLlmHandler)
    server.daemon_threads = True
    return server


def main() -> None:
    make_server().serve_forever()


if __name__ == "__main__":
    main()
