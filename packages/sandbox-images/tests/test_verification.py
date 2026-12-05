"""Image-contract checks that do not require a running provider sandbox."""

import contextlib
import itertools
import json
import runpy
import socket
import sys
import threading
import time
from pathlib import Path
from unittest.mock import MagicMock, Mock

import pytest

verification = runpy.run_path(str(Path(__file__).parents[1] / "verify/smoke_test.py"))


def test_deployed_image_verification_rejects_missing_model_prices(monkeypatch):
    inspect = verification["inspect_image"]
    probe = Mock()

    def run(command, **_kwargs):
        if "sandbox_runtime.model_catalog" in command:
            assert command[-1] == "--check"
            raise RuntimeError("Model price catalog unavailable")
        return "runtime-version"

    probe.run.side_effect = run
    monkeypatch.setitem(inspect.__globals__, "Probe", Mock(return_value=probe))
    monkeypatch.setitem(inspect.__globals__, "observed_tool_version", Mock())
    tools = json.loads((Path(__file__).parents[1] / "toolchain.json").read_text())
    with pytest.raises(RuntimeError, match="Model price catalog unavailable"):
        inspect(
            {"target": {"node": "24"}, "runtimeVersion": "runtime-version"}, tools, services=True
        )


def browser_probe(
    *, failing: dict[str, str], pages: str = "2: about:blank#openinspect-image-verify"
):
    """A probe whose commands succeed, except those named in FAILING (command word -> error)."""
    probe = Mock()

    def run(command, **_kwargs):
        for word, error in failing.items():
            if word in command:
                raise RuntimeError(error)
        if command[:2] == ["chrome-devtools", "list_pages"]:
            return pages
        return "ws://127.0.0.1:9222/devtools/browser/1"

    probe.run.side_effect = run
    return probe


def ran(probe, *words):
    return any(all(word in call.args[0] for word in words) for call in probe.run.call_args_list)


# A broken `stop` is one of the documented DevTools commands, so it fails the image.
def test_browser_check_fails_when_devtools_cannot_detach():
    probe = browser_probe(failing={"stop": "chrome-devtools stop failed"})
    with pytest.raises(RuntimeError, match="chrome-devtools stop failed"):
        verification["verify_browser"](probe)
    assert ran(probe, "agent-browser", "close")


# After an earlier failure, a failed `stop` must not replace the error worth reporting.
def test_browser_check_reports_the_first_failure():
    probe = browser_probe(failing={"stop": "chrome-devtools stop failed"}, pages="1: about:blank")
    with pytest.raises(RuntimeError, match="did not see agent-browser's page"):
        verification["verify_browser"](probe)
    assert ran(probe, "agent-browser", "close")


def test_browser_check_detaches_only_what_attached():
    probe = browser_probe(failing={"start": "attach refused"})
    with pytest.raises(RuntimeError, match="attach refused"):
        verification["verify_browser"](probe)
    assert not ran(probe, "chrome-devtools", "stop")
    assert ran(probe, "agent-browser", "close")


def test_browser_check_passes_when_devtools_sees_the_page():
    probe = browser_probe(failing={})
    verification["verify_browser"](probe)
    assert ran(probe, "chrome-devtools", "stop")
    assert ran(probe, "agent-browser", "close")


@pytest.mark.parametrize("command", ["install", "verify"])
def test_smoke_test_uses_exit_status_without_success_report(monkeypatch, capsys, command):
    main = verification["main"]
    inspect = Mock()
    monkeypatch.setitem(main.__globals__, "inspect_image", inspect)
    monkeypatch.setattr(sys, "argv", ["smoke_test.py", command])
    monkeypatch.setattr(
        Path,
        "read_text",
        Mock(
            side_effect=[
                '{"runtimeEnv": {}}',
                "{}",
                "{}",
            ]
        ),
    )

    main()

    inspect.assert_called_once_with({"runtimeEnv": {}}, {}, services=command == "verify")
    assert capsys.readouterr().out == ""


def test_smoke_test_preserves_failures(monkeypatch):
    main = verification["main"]
    monkeypatch.setitem(
        main.__globals__,
        "inspect_image",
        Mock(side_effect=RuntimeError("Image service readiness timeout: opencode")),
    )
    monkeypatch.setattr(sys, "argv", ["smoke_test.py", "verify"])
    monkeypatch.setattr(
        Path,
        "read_text",
        Mock(
            side_effect=[
                '{"runtimeEnv": {}}',
                "{}",
                "{}",
            ]
        ),
    )

    with pytest.raises(RuntimeError, match="Image service readiness timeout: opencode"):
        main()


@pytest.mark.parametrize(
    "command,output,expected",
    [
        ("node", "v24.20.0", "24.20.0"),
        ("agent-browser", "agent-browser 0.37.0", "0.37.0"),
        ("code-server", "4.109.5 commit with Code 1.109.0", "4.109.5"),
        (
            "code-server",
            "i18next: initialized {}\ninfo Wrote default config\n4.109.5 commit with Code 1.109.5",
            "4.109.5",
        ),
        ("ttyd", "ttyd version 1.7.7", "1.7.7"),
        ("ttyd", "ttyd version 1.7.7-40e79c7", "1.7.7"),
        (
            "rg",
            "ripgrep 15.2.0 (rev 0a88cdd5a4)\n\nfeatures:+pcre2\nPCRE2 10.45 is available (JIT is available)",
            "15.2.0",
        ),
        ("google-chrome", "Google Chrome for Testing 152.0.7977.82", "152.0.7977.82"),
        ("chrome-devtools-mcp", "1.15.0", "1.15.0"),
    ],
)
def test_records_normalized_observed_tool_versions(command, output, expected):
    assert verification["observed_tool_version"](command, expected, output) == expected


@pytest.mark.parametrize(
    "output", ["v24.20.00", "v24.20.0-rc1", "unexpected v24.20.0", "v24.20.0\nv24.20.00"]
)
def test_rejects_version_substrings_and_nonrelease_versions(output):
    with pytest.raises(RuntimeError, match="version mismatch"):
        verification["observed_tool_version"]("node", "24.20.0", output)


@pytest.mark.parametrize(
    "banner,security,valid",
    [
        (b"RFB 003.008\n", b"\x01\x01", True),
        (b"<html>noVNC</html>", b"\x01\x01", False),
        (b"RFB 003.008\n", b"\x00", False),
    ],
)
def test_desktop_requires_websocket_rfb_exchange(monkeypatch, banner, security, valid):
    connection = MagicMock()
    connection.recv.side_effect = [banner, security]
    connect = MagicMock()
    connect.return_value.__enter__.return_value = connection
    monkeypatch.setitem(sys.modules, "websockets.sync.client", Mock(connect=connect))
    if valid:
        verification["verify_rfb_proxy"](12345)
        connection.send.assert_called_once_with(banner)
        connect.assert_called_once_with(
            "ws://127.0.0.1:12345/websockify",
            subprotocols=["binary"],
            open_timeout=5,
            close_timeout=1,
            proxy=None,
        )
    else:
        with pytest.raises(RuntimeError, match="RFB"):
            verification["verify_rfb_proxy"](12345)


def _vnc_server(*, accept_delay_seconds: float, banner: bytes | None):
    """Listen on a local port and serve connections one at a time, each after a delay."""
    listener = socket.create_server(("127.0.0.1", 0))
    stopped = threading.Event()

    def serve() -> None:
        while not stopped.wait(accept_delay_seconds):
            try:
                connection, _ = listener.accept()
            except OSError:
                return
            with connection:
                if banner is None:
                    stopped.wait()
                    return
                # A client that already gave up has closed its end.
                with contextlib.suppress(OSError):
                    connection.sendall(banner)

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    return listener, stopped


@pytest.mark.parametrize("accept_delay_seconds", [0, 1.5])
def test_rfb_wait_survives_a_server_slow_to_accept(accept_delay_seconds):
    listener, stopped = _vnc_server(
        accept_delay_seconds=accept_delay_seconds, banner=b"RFB 003.008\n"
    )
    with listener:
        try:
            verification["wait_for_rfb"](
                listener.getsockname()[1], [], deadline=time.monotonic() + 10
            )
        finally:
            stopped.set()


def test_rfb_wait_times_out_when_no_banner_arrives():
    listener, stopped = _vnc_server(accept_delay_seconds=0, banner=None)
    with listener:
        try:
            with pytest.raises(RuntimeError, match="VNC readiness timeout"):
                verification["wait_for_rfb"](
                    listener.getsockname()[1], [], deadline=time.monotonic() + 0.5
                )
        finally:
            stopped.set()


def test_rfb_wait_rejects_a_server_that_does_not_speak_rfb():
    listener, stopped = _vnc_server(accept_delay_seconds=0, banner=b"HTTP/1.1 200\r\n")
    with listener:
        try:
            with pytest.raises(RuntimeError, match="did not speak RFB"):
                verification["wait_for_rfb"](
                    listener.getsockname()[1], [], deadline=time.monotonic() + 5
                )
        finally:
            stopped.set()


def test_rfb_wait_stops_when_a_desktop_process_exits():
    exited = Mock()
    exited.poll.return_value = 1
    with pytest.raises(RuntimeError, match="Desktop process exited"):
        verification["wait_for_rfb"](1, [exited], deadline=time.monotonic() + 5)


@pytest.mark.parametrize(
    ("accept_delay_seconds", "banner"),
    [(0, b"RFB 003.008\n"), (1.5, b"RFB 003.008\n"), (1.5, None)],
)
def test_rfb_wait_stops_when_a_desktop_process_exits_while_waiting_for_the_banner(
    accept_delay_seconds, banner
):
    exits_after_connect = Mock()
    exits_after_connect.poll.side_effect = itertools.chain([None], itertools.repeat(1))
    listener, stopped = _vnc_server(accept_delay_seconds=accept_delay_seconds, banner=banner)
    with listener:
        try:
            with pytest.raises(RuntimeError, match="Desktop process exited"):
                verification["wait_for_rfb"](
                    listener.getsockname()[1],
                    [exits_after_connect],
                    deadline=time.monotonic() + 3,
                )
        finally:
            stopped.set()
