from __future__ import annotations

import base64
import json
import os
import re
import stat
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from sandbox_runtime import vertex_provider
from sandbox_runtime.vertex_provider import (
    APPLICATION_CREDENTIALS_ENV_VAR,
    CREDENTIALS_JSON_ENV_VAR,
    VERTEX_MODEL_IDS,
    parse_labels,
    prepare_credentials,
    vertex_provider_config,
    vertex_settings,
)
from tests.test_opencode_server import launch, make_server  # noqa: F401

KEY_JSON = '{"type":"service_account","private_key":"secret"}'


def test_service_account_json_moves_to_a_private_file(tmp_path):
    environ = {CREDENTIALS_JSON_ENV_VAR: KEY_JSON}
    path = prepare_credentials(environ, tmp_path / "config", [tmp_path / "run"])
    assert path == tmp_path / "run" / vertex_provider.CREDENTIALS_FILE_NAME
    assert not (tmp_path / "config").exists()
    assert path.read_text() == KEY_JSON
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert CREDENTIALS_JSON_ENV_VAR not in environ
    assert environ[APPLICATION_CREDENTIALS_ENV_VAR] == str(path)


def test_keyless_mode_writes_no_file_and_keeps_the_ambient_credentials(tmp_path):
    environ = {APPLICATION_CREDENTIALS_ENV_VAR: "/ambient/adc.json"}
    assert prepare_credentials(environ, tmp_path / "c", [tmp_path / "r"]) is None
    assert environ == {APPLICATION_CREDENTIALS_ENV_VAR: "/ambient/adc.json"}
    assert list(tmp_path.iterdir()) == []
    bare: dict[str, str] = {}
    assert prepare_credentials(bare, tmp_path / "c", [tmp_path / "r"]) is None
    assert bare == {}


def test_an_unwritable_ephemeral_dir_falls_back_to_the_next_ephemeral_dir(tmp_path):
    blocked = tmp_path / "blocked"
    blocked.write_text("a file, so mkdir fails")
    environ = {CREDENTIALS_JSON_ENV_VAR: KEY_JSON}
    path = prepare_credentials(environ, tmp_path / "config", [blocked / "oi", tmp_path / "shm"])
    assert path == tmp_path / "shm" / vertex_provider.CREDENTIALS_FILE_NAME
    assert environ[APPLICATION_CREDENTIALS_ENV_VAR] == str(path)
    assert not (tmp_path / "config").exists()


def test_a_missing_parent_skips_an_ephemeral_dir(tmp_path):
    environ = {CREDENTIALS_JSON_ENV_VAR: KEY_JSON}
    path = prepare_credentials(
        environ, tmp_path / "config", [tmp_path / "nope" / "oi", tmp_path / "shm"]
    )
    assert path == tmp_path / "shm" / vertex_provider.CREDENTIALS_FILE_NAME
    assert not (tmp_path / "nope").exists()


def test_no_usable_ephemeral_dir_writes_no_key_anywhere(tmp_path):
    blocked = tmp_path / "blocked"
    blocked.write_text("a file, so mkdir fails")
    config = tmp_path / "config"
    stale = config / vertex_provider.CREDENTIALS_FILE_NAME
    config.mkdir()
    stale.write_text("old key")
    log = MagicMock()
    environ = {CREDENTIALS_JSON_ENV_VAR: KEY_JSON}
    assert prepare_credentials(environ, config, [blocked / "oi"], log) is None
    assert environ == {}
    assert list(config.iterdir()) == []
    log.error.assert_called_once()
    assert "secret" not in str(log.error.call_args)


@pytest.mark.parametrize("with_key", [False, True])
def test_boot_deletes_key_files_left_by_an_earlier_boot(tmp_path, with_key):
    run, config = tmp_path / "run", tmp_path / "config"
    stale = [d / vertex_provider.CREDENTIALS_FILE_NAME for d in (run, config)]
    for path in stale:
        path.parent.mkdir()
        path.write_text("old key")
    (run / f".{vertex_provider.CREDENTIALS_FILE_NAME}-abc.tmp").write_text("partial")
    environ = {CREDENTIALS_JSON_ENV_VAR: KEY_JSON} if with_key else {}
    prepare_credentials(environ, config, [run])
    assert not stale[1].exists()
    assert list(run.glob("*.tmp")) == []
    if with_key:
        assert stale[0].read_text() == KEY_JSON
    else:
        assert not stale[0].exists()
        assert APPLICATION_CREDENTIALS_ENV_VAR not in environ


def test_location_defaults_to_global():
    log = MagicMock()
    settings = vertex_settings({"GOOGLE_VERTEX_PROJECT": "proj"}, log)
    assert settings is not None
    assert (settings.project, settings.location, settings.labels) == ("proj", "global", {})
    explicit = vertex_settings(
        {"GOOGLE_VERTEX_PROJECT": "proj", "GOOGLE_VERTEX_LOCATION": "us-east5"}, log
    )
    assert explicit is not None
    assert explicit.location == "us-east5"
    assert vertex_settings({}, log) is None


@pytest.mark.parametrize(
    "raw",
    [
        "not json",
        "[]",
        '{"Team":"x"}',
        '{"team":"X"}',
        '{"team":1}',
        '{"1team":"x"}',
        json.dumps({f"k{i}": "v" for i in range(33)}),
    ],
)
def test_invalid_labels_are_ignored_with_a_warning(raw):
    log = MagicMock()
    assert parse_labels(raw, log) == {}
    log.warn.assert_called_once()
    assert "team" not in str(log.warn.call_args)


@pytest.mark.parametrize("raw", ['{"team\\n":"x"}', '{"team":"x\\n"}'])
def test_a_trailing_newline_makes_a_label_invalid(raw):
    log = MagicMock()
    assert parse_labels(raw, log) == {}
    log.warn.assert_called_once()


def test_valid_labels_are_kept_without_a_warning():
    log = MagicMock()
    raw = json.dumps({"team": "a-b_c", "empty": "", **{f"k{i}": "v" for i in range(30)}})
    assert len(parse_labels(raw, log)) == 32
    assert parse_labels(None, log) == {}
    log.warn.assert_not_called()


def test_labels_are_attached_per_model_family_never_to_the_provider():
    settings = vertex_settings(
        {"GOOGLE_VERTEX_PROJECT": "p", "GOOGLE_VERTEX_LABELS_JSON": '{"team":"x"}'}, MagicMock()
    )
    assert settings is not None
    entry = vertex_provider_config(settings)
    assert entry["settings"] == {"project": "p", "location": "global"}
    assert set(entry) == {"settings", "models"}
    assert set(entry["models"]) == set(VERTEX_MODEL_IDS)
    header = base64.b64encode(b'{"team":"x"}').decode()
    for model, extra in entry["models"].items():
        if model.startswith(vertex_provider.PARTNER_MODEL_PREFIXES):
            assert extra == {"headers": {"X-Vertex-AI-Labels": header}}
        else:
            assert extra == {"body": {"labels": {"team": "x"}}}
    # The title model OpenCode uses is covered.
    assert "gemini-4-hydrogen" in entry["models"]


def test_no_labels_means_no_model_entries():
    settings = vertex_settings({"GOOGLE_VERTEX_PROJECT": "p"}, MagicMock())
    assert settings is not None
    assert vertex_provider_config(settings) == {"settings": {"project": "p", "location": "global"}}


@pytest.fixture
def vertex_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    config_dir = tmp_path / "opencode-config"
    monkeypatch.setenv("OPENCODE_CONFIG_DIR", str(config_dir))
    monkeypatch.setattr(vertex_provider, "EPHEMERAL_CREDENTIALS_DIR", tmp_path / "run")
    for name in (
        "GOOGLE_VERTEX_PROJECT",
        "GOOGLE_VERTEX_LOCATION",
        "GOOGLE_VERTEX_LABELS_JSON",
        CREDENTIALS_JSON_ENV_VAR,
        APPLICATION_CREDENTIALS_ENV_VAR,
    ):
        # Registers the undo, so values the code sets are removed afterwards.
        monkeypatch.setenv(name, "x")
        monkeypatch.delenv(name)
    return config_dir


async def test_start_scrubs_the_key_and_labels_the_generated_config(
    launch,  # noqa: F811
    vertex_env,
    monkeypatch,
    tmp_path,
):
    monkeypatch.setenv("GOOGLE_VERTEX_PROJECT", "proj")
    monkeypatch.setenv("GOOGLE_VERTEX_LABELS_JSON", '{"team":"x"}')
    monkeypatch.setenv(CREDENTIALS_JSON_ENV_VAR, KEY_JSON)
    # The entrypoint does this once at process start; start() only reads it.
    prepare_credentials(os.environ, vertex_env, [tmp_path / "run"])
    _workdir, run = launch
    _server, env = await run()

    assert CREDENTIALS_JSON_ENV_VAR not in env
    assert CREDENTIALS_JSON_ENV_VAR not in os.environ
    key_file = vertex_env.parent / "run" / vertex_provider.CREDENTIALS_FILE_NAME
    assert env[APPLICATION_CREDENTIALS_ENV_VAR] == str(key_file)
    assert key_file.read_text() == KEY_JSON
    assert stat.S_IMODE(key_file.stat().st_mode) == 0o600

    config = json.loads(env["OPENCODE_CONFIG_CONTENT"])
    vertex = config["providers"]["google-vertex"]
    assert vertex["settings"] == {"project": "proj", "location": "global"}
    assert "body" not in vertex
    assert "headers" not in vertex
    assert vertex["models"]["gemini-4-hydrogen"]["body"] == {"labels": {"team": "x"}}
    assert vertex["models"]["claude-sonnet-5-5@default"]["headers"] == {
        "X-Vertex-AI-Labels": base64.b64encode(b'{"team":"x"}').decode()
    }
    # The legacy entries still sit beside the v2 block.
    assert "claude-haiku-4-5" in config["provider"]["anthropic"]["models"]
    assert "small_model" not in config

    # A crash restart calls start() again: the key file stays valid.
    _workdir, run_again = launch
    _server, env_again = await run_again()
    assert env_again[APPLICATION_CREDENTIALS_ENV_VAR] == str(key_file)
    assert key_file.read_text() == KEY_JSON


async def test_keyless_start_leaves_the_ambient_credentials(
    launch,  # noqa: F811
    vertex_env,
    monkeypatch,
    tmp_path,
):
    monkeypatch.setenv("GOOGLE_VERTEX_PROJECT", "proj")
    monkeypatch.setenv("GOOGLE_VERTEX_LOCATION", "us-east5")
    monkeypatch.setenv(APPLICATION_CREDENTIALS_ENV_VAR, "/ambient/adc.json")
    _workdir, run = launch
    _server, env = await run()

    assert env[APPLICATION_CREDENTIALS_ENV_VAR] == "/ambient/adc.json"
    assert not vertex_env.exists()
    assert not (vertex_env.parent / "run").exists()
    vertex = json.loads(env["OPENCODE_CONFIG_CONTENT"])["providers"]["google-vertex"]
    assert vertex == {"settings": {"project": "proj", "location": "us-east5"}}


async def test_sessions_without_vertex_get_no_vertex_config(launch, vertex_env):  # noqa: F811
    _workdir, run = launch
    _server, env = await run()
    config = json.loads(env["OPENCODE_CONFIG_CONTENT"])
    assert "providers" not in config
    assert APPLICATION_CREDENTIALS_ENV_VAR not in env
    assert not vertex_env.exists()


def test_vertex_model_ids_match_the_shared_catalog():
    models_ts = Path(__file__).parents[2] / "shared" / "src" / "models.ts"
    shipped = re.findall(r'id:\s*"google-vertex/([^"]+)"', models_ts.read_text())
    assert shipped, f"no google-vertex models found in {models_ts}"
    assert sorted(VERTEX_MODEL_IDS) == sorted(shipped), (
        "VERTEX_MODEL_IDS in vertex_provider.py is out of sync with the google-vertex "
        f"models in packages/shared/src/models.ts: runtime={sorted(VERTEX_MODEL_IDS)} "
        f"catalog={sorted(shipped)}"
    )


def test_preparing_twice_keeps_the_key_file(tmp_path):
    environ = {CREDENTIALS_JSON_ENV_VAR: KEY_JSON}
    first = prepare_credentials(environ, tmp_path / "config", [tmp_path / "run"])
    again = prepare_credentials(environ, tmp_path / "config", [tmp_path / "run"])
    assert first is not None
    assert again == first
    assert first.read_text() == KEY_JSON
    assert environ[APPLICATION_CREDENTIALS_ENV_VAR] == str(first)


def test_build_supervisor_scrubs_the_key_before_any_child_can_copy_the_environment(
    tmp_path, monkeypatch
):
    import asyncio

    from sandbox_runtime.entrypoint import build_supervisor

    monkeypatch.setenv("OPENCODE_CONFIG_DIR", str(tmp_path / "opencode-config"))
    environment = {
        "HOME": str(tmp_path / "home"),
        "OPENCODE_CONFIG_DIR": str(tmp_path / "opencode-config"),
        "CONTROL_PLANE_URL": "https://control.example",
        "REPO_OWNER": "acme",
        "REPO_NAME": "repo",
        "SESSION_CONFIG": json.dumps({"session_id": "s", "harness": "claude"}),
        CREDENTIALS_JSON_ENV_VAR: KEY_JSON,
    }
    with patch.dict("os.environ", environment, clear=True):
        build_supervisor(asyncio.Event())
        # Every supervisor child is spawned after this point.
        assert CREDENTIALS_JSON_ENV_VAR not in os.environ
        path = Path(os.environ[APPLICATION_CREDENTIALS_ENV_VAR])
        assert path.read_text() == KEY_JSON
        build_supervisor(asyncio.Event())
        assert path.read_text() == KEY_JSON
