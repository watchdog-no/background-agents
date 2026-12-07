from __future__ import annotations

import asyncio
import json
import os
import re
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from sandbox_runtime import bedrock_provider
from sandbox_runtime.bedrock_provider import (
    API_KEY_ENV_VAR,
    BEDROCK_MODEL_IDS,
    REGION_ENV_VAR,
    SMALL_MODEL,
    bedrock_settings,
    consume_environment,
    opencode_model_id,
    regional_model_id,
)
from sandbox_runtime.entrypoint import build_supervisor
from sandbox_runtime.harness.opencode_stream import OpenCodePromptStream
from sandbox_runtime.opencode_server import OpenCodeServer
from sandbox_runtime.runtime_config import OpenCodeConfig
from tests.runtime_helpers import make_runtime_config
from tests.test_opencode_server import launch, make_server  # noqa: F401

GENERIC_AWS = {
    "AWS_REGION": "eu-north-1",
    "AWS_ACCESS_KEY_ID": "AKIAEXAMPLE",
    "AWS_SECRET_ACCESS_KEY": "secret",
    "AWS_SESSION_TOKEN": "token",
    "AWS_PROFILE": "prof",
    "AWS_ROLE_ARN": "arn:aws:iam::1:role/r",
    "AWS_WEB_IDENTITY_TOKEN_FILE": "/var/run/token",
}


def bedrock_server(tmp_path: Path, model: str = "global.amazon.ergo-1.0") -> OpenCodeServer:
    config = OpenCodeConfig(
        provider="amazon-bedrock",
        model=model,
        mcp_servers=(),
        has_repository=True,
        workspace_path=tmp_path,
        session_id="sess-1",
    )
    return OpenCodeServer(config, asyncio.Event(), MagicMock(), MagicMock(), environ={})


def test_consume_pops_the_key_only_and_keeps_both_in_memory():
    environ = {API_KEY_ENV_VAR: "ABSKkey", REGION_ENV_VAR: "eu-west-1", "PATH": "/bin"}
    consume_environment(environ)
    # The region is not a secret; the bridge process reads it from its environment.
    assert environ == {REGION_ENV_VAR: "eu-west-1", "PATH": "/bin"}
    settings = bedrock_settings()
    assert settings is not None
    assert (settings.api_key, settings.region) == ("ABSKkey", "eu-west-1")


def test_consume_is_idempotent_across_a_restart():
    consume_environment({API_KEY_ENV_VAR: "ABSKkey", REGION_ENV_VAR: "us-west-2"})
    consume_environment({})
    settings = bedrock_settings()
    assert settings is not None
    assert (settings.api_key, settings.region) == ("ABSKkey", "us-west-2")


def test_no_bedrock_env_means_no_settings():
    consume_environment({"PATH": "/bin"})
    assert bedrock_settings() is None


@pytest.mark.parametrize("mode", ["api_key", "keyless"])
def test_generic_aws_variables_are_untouched(mode):
    environ = {**GENERIC_AWS, REGION_ENV_VAR: "us-east-1"}
    if mode == "api_key":
        environ[API_KEY_ENV_VAR] = "ABSKkey"
    consume_environment(environ)
    assert environ == {**GENERIC_AWS, REGION_ENV_VAR: "us-east-1"}


def test_api_key_config_carries_key_and_region(tmp_path):
    consume_environment({API_KEY_ENV_VAR: "ABSKkey", REGION_ENV_VAR: "eu-west-1"})
    config = bedrock_server(tmp_path).build_config({})
    assert config["providers"] == {
        "amazon-bedrock": {"settings": {"region": "eu-west-1", "apiKey": "ABSKkey"}}
    }
    assert config["model"] == "amazon-bedrock/global.amazon.ergo-1.0"
    assert config["small_model"] == SMALL_MODEL == "amazon-bedrock/global.amazon.nova-2-lite-v1:0"
    # The legacy entry stays beside the v2 block.
    assert "claude-haiku-4-5" in config["provider"]["anthropic"]["models"]


def test_keyless_config_has_region_only(tmp_path):
    consume_environment({REGION_ENV_VAR: "us-west-2"})
    config = bedrock_server(tmp_path).build_config({})
    assert config["providers"] == {"amazon-bedrock": {"settings": {"region": "us-west-2"}}}
    assert "apiKey" not in json.dumps(config)


@pytest.mark.parametrize("region", ["US-EAST-1", "us-east", "x" * 5, "../1"])
@pytest.mark.parametrize("key", ["ABSKkey", None])
def test_an_invalid_region_drops_the_whole_bedrock_config_with_a_warning(tmp_path, region, key):
    log = MagicMock()
    environ = {REGION_ENV_VAR: region, **({API_KEY_ENV_VAR: key} if key else {})}
    consume_environment(environ, log)
    log.warn.assert_called_once()
    assert region not in json.dumps(log.warn.call_args_list[0].kwargs)
    assert environ == {}
    # No region means a repo's AWS_REGION would pick where the key goes: no block at all.
    assert bedrock_settings() is None
    config = bedrock_server(tmp_path).build_config({})
    assert "providers" not in config
    assert "ABSKkey" not in json.dumps(config)


def test_small_model_is_not_set_for_non_bedrock_sessions(tmp_path):
    consume_environment({REGION_ENV_VAR: "us-east-1"})
    # A non-Bedrock session never sets it, even when Bedrock env exists.
    config = make_server(tmp_path).build_config({})
    assert "small_model" not in config
    assert config["providers"]["amazon-bedrock"]["settings"] == {"region": "us-east-1"}


def test_non_bedrock_sessions_without_bedrock_env_are_unchanged(tmp_path):
    config = make_server(tmp_path).build_config({})
    assert "providers" not in config
    assert "small_model" not in config


@pytest.mark.parametrize(
    ("model", "region", "expected"),
    [
        ("amazon.nova-pro-v1:0", "us-east-1", "amazon.nova-pro-v1:0"),
        ("amazon.nova-pro-v1:0", "us-west-2", "us.amazon.nova-pro-v1:0"),
        ("amazon.nova-pro-v1:0", "eu-central-1", "eu.amazon.nova-pro-v1:0"),
        ("amazon.nova-pro-v1:0", "eu-west-2", "amazon.nova-pro-v1:0"),
        ("amazon.nova-pro-v1:0", "ap-northeast-1", "apac.amazon.nova-pro-v1:0"),
        ("amazon.nova-pro-v1:0", "ap-southeast-2", "amazon.nova-pro-v1:0"),
        ("amazon.nova-pro-v1:0", "us-gov-west-1", "amazon.nova-pro-v1:0"),
        ("amazon.nova-pro-v1:0", "sa-east-1", "amazon.nova-pro-v1:0"),
        ("amazon.nova-pro-v1:0", "me-central-1", "amazon.nova-pro-v1:0"),
        ("amazon.nova-pro-v1:0", None, "amazon.nova-pro-v1:0"),
        ("amazon.nova-micro-v1:0", "us-east-1", "amazon.nova-micro-v1:0"),
        ("amazon.nova-micro-v1:0", "us-east-2", "us.amazon.nova-micro-v1:0"),
        ("amazon.nova-micro-v1:0", "eu-west-1", "eu.amazon.nova-micro-v1:0"),
        ("amazon.nova-micro-v1:0", "eu-west-2", "amazon.nova-micro-v1:0"),
        ("amazon.nova-micro-v1:0", "ap-northeast-1", "amazon.nova-micro-v1:0"),
        ("amazon.nova-micro-v1:0", "ap-southeast-2", "amazon.nova-micro-v1:0"),
        ("amazon.nova-micro-v1:0", "af-south-1", "amazon.nova-micro-v1:0"),
        ("global.amazon.ergo-1.0", "us-east-1", "global.amazon.ergo-1.0"),
        ("global.amazon.nova-2-lite-v1:0", "eu-west-1", "global.amazon.nova-2-lite-v1:0"),
    ],
)
def test_nova_geo_mapping(model, region, expected):
    assert regional_model_id(model, region) == expected


FIXTURE = (
    Path(__file__).parents[2] / "shared" / "test-fixtures" / "bedrock-inference-model-ids.json"
)


def test_mapping_matches_the_shared_fixture():
    fixture = json.loads(FIXTURE.read_text())
    assert fixture["cases"]
    for case in fixture["cases"]:
        for name, model in fixture["inputs"].items():
            assert regional_model_id(model, case["region"]) == case[name], (name, case["region"])


def test_config_model_is_mapped_for_the_region_but_the_catalog_id_is_not(tmp_path):
    consume_environment({REGION_ENV_VAR: "eu-central-1"})
    server = bedrock_server(tmp_path, "amazon.nova-pro-v1:0")
    assert server.build_config({})["model"] == "amazon-bedrock/eu.amazon.nova-pro-v1:0"
    assert server.model == "amazon.nova-pro-v1:0"
    assert opencode_model_id("amazon-bedrock", "amazon.nova-pro-v1:0") == (
        "eu.amazon.nova-pro-v1:0"
    )
    # Other providers keep their ids, even when the id looks the same.
    assert opencode_model_id("openai", "amazon.nova-pro-v1:0") == "amazon.nova-pro-v1:0"


def test_build_supervisor_consumes_the_variables_before_any_child_exists(monkeypatch, tmp_path):
    monkeypatch.setenv(API_KEY_ENV_VAR, "ABSKkey")
    monkeypatch.setenv(REGION_ENV_VAR, "eu-west-1")
    for name, value in GENERIC_AWS.items():
        monkeypatch.setenv(name, value)
    seen: dict[str, bool] = {}

    def spy(*_args, **_kwargs):
        seen["key_in_env"] = API_KEY_ENV_VAR in os.environ
        seen["region_in_env"] = REGION_ENV_VAR in os.environ
        return MagicMock()

    config = make_runtime_config(
        {
            "SANDBOX_ID": "sb",
            "REPO_OWNER": "acme",
            "REPO_NAME": "app",
            "CONTROL_PLANE_URL": "https://cp.example.com/",
            "SANDBOX_AUTH_TOKEN": "t",
            "SESSION_CONFIG": json.dumps({"session_id": "s"}),
        },
        workspace_path=tmp_path,
    )
    with (
        patch("sandbox_runtime.entrypoint.RuntimeConfig.from_env", return_value=config),
        patch("sandbox_runtime.entrypoint.RepositoryBoot", side_effect=spy),
    ):
        build_supervisor(asyncio.Event())
    assert seen == {"key_in_env": False, "region_in_env": True}
    settings = bedrock_settings()
    assert settings is not None
    assert settings.api_key == "ABSKkey"
    for name, value in GENERIC_AWS.items():
        assert os.environ[name] == value
    assert API_KEY_ENV_VAR not in os.environ


def test_bridge_process_maps_ids_from_its_environment_alone(monkeypatch, tmp_path):
    """The bridge never runs ``consume_environment``: only ``os.environ`` has the region."""
    monkeypatch.setenv(API_KEY_ENV_VAR, "ABSKkey")
    monkeypatch.setenv(REGION_ENV_VAR, "eu-west-1")
    consume_environment(os.environ)  # the supervisor process
    assert API_KEY_ENV_VAR not in os.environ
    assert os.environ[REGION_ENV_VAR] == "eu-west-1"
    supervisor_config = bedrock_server(tmp_path, "amazon.nova-pro-v1:0").build_config({})["model"]
    bedrock_provider.reset_for_tests()  # fresh bridge process: no module state
    assert bedrock_settings() is None
    assert opencode_model_id("amazon-bedrock", "amazon.nova-pro-v1:0") == "eu.amazon.nova-pro-v1:0"
    assert supervisor_config == "amazon-bedrock/eu.amazon.nova-pro-v1:0"
    # An invalid or absent region maps nothing.
    monkeypatch.setenv(REGION_ENV_VAR, "not a region")
    assert opencode_model_id("amazon-bedrock", "amazon.nova-pro-v1:0") == "amazon.nova-pro-v1:0"
    monkeypatch.delenv(REGION_ENV_VAR)
    assert opencode_model_id("amazon-bedrock", "amazon.nova-pro-v1:0") == "amazon.nova-pro-v1:0"


async def test_bridge_select_model_uses_the_environment_region(monkeypatch):
    monkeypatch.setenv(REGION_ENV_VAR, "eu-west-1")
    assert bedrock_settings() is None
    stream, client = make_stream([])
    await stream._select_model("oc-1", "amazon-bedrock/amazon.nova-pro-v1:0", None)
    client.select_model.assert_awaited_once_with(
        "oc-1", {"providerID": "amazon-bedrock", "id": "eu.amazon.nova-pro-v1:0"}
    )


def test_reset_clears_module_state():
    consume_environment({REGION_ENV_VAR: "us-east-1"})
    bedrock_provider.reset_for_tests()
    assert bedrock_settings() is None


def test_bedrock_model_ids_match_the_shared_catalog():
    models_ts = Path(__file__).parents[2] / "shared" / "src" / "models.ts"
    shipped = re.findall(r'id:\s*"amazon-bedrock/([^"]+)"', models_ts.read_text())
    assert shipped, f"no amazon-bedrock models found in {models_ts}"
    assert sorted(BEDROCK_MODEL_IDS) == sorted(shipped), (
        "BEDROCK_MODEL_IDS in bedrock_provider.py is out of sync with the amazon-bedrock "
        f"models in packages/shared/src/models.ts: runtime={sorted(BEDROCK_MODEL_IDS)} "
        f"catalog={sorted(shipped)}"
    )


async def test_two_starts_keep_the_config_with_the_variables_popped(
    launch,  # noqa: F811
    tmp_path,
    monkeypatch,
):
    consume_environment({API_KEY_ENV_VAR: "ABSKkey", REGION_ENV_VAR: "eu-west-1"})
    assert API_KEY_ENV_VAR not in os.environ
    workdir, _run = launch
    spawn = asyncio.create_subprocess_exec  # the fixture's AsyncMock
    for _ in range(2):  # the second is a supervisor restart
        server = bedrock_server(tmp_path)
        monkeypatch.setattr(server, "_wait_for_health", AsyncMock())
        monkeypatch.setattr(server, "_seed_managed_credentials", AsyncMock())
        await server.start([], workdir)
        env = spawn.call_args.kwargs["env"]
        assert API_KEY_ENV_VAR not in env
        entry = json.loads(env["OPENCODE_CONFIG_CONTENT"])["providers"]["amazon-bedrock"]
        assert entry == {"settings": {"region": "eu-west-1", "apiKey": "ABSKkey"}}


def make_stream(variants):
    client = MagicMock()
    client.model_variants = AsyncMock(return_value=variants)
    client.select_model = AsyncMock()
    stream = OpenCodePromptStream(
        client=client,
        attachment_processor=MagicMock(),
        log=MagicMock(),
        sse_inactivity_timeout_seconds=1,
        prompt_max_duration_seconds=1,
        prompt_cleanup_timeout_seconds=1,
    )
    return stream, client


async def test_select_model_maps_nova_pro_and_drops_its_effort():
    consume_environment({REGION_ENV_VAR: "eu-central-1"})
    stream, client = make_stream([])
    await stream._select_model("oc-1", "amazon-bedrock/amazon.nova-pro-v1:0", "low")
    client.model_variants.assert_awaited_once_with("amazon-bedrock", "eu.amazon.nova-pro-v1:0")
    client.select_model.assert_awaited_once_with(
        "oc-1", {"providerID": "amazon-bedrock", "id": "eu.amazon.nova-pro-v1:0"}
    )


async def test_select_model_passes_nova_lite_efforts_as_variants():
    consume_environment({REGION_ENV_VAR: "eu-central-1"})
    stream, client = make_stream(["none", "low", "medium", "high"])
    await stream._select_model("oc-1", "amazon-bedrock/global.amazon.nova-2-lite-v1:0", "none")
    client.select_model.assert_awaited_once_with(
        "oc-1",
        {"providerID": "amazon-bedrock", "id": "global.amazon.nova-2-lite-v1:0", "variant": "none"},
    )


async def test_select_model_leaves_other_providers_ids_alone():
    consume_environment({REGION_ENV_VAR: "eu-central-1"})
    stream, client = make_stream(None)
    await stream._select_model("oc-1", "openai/amazon.nova-pro-v1:0", None)
    client.select_model.assert_awaited_once_with(
        "oc-1", {"providerID": "openai", "id": "amazon.nova-pro-v1:0"}
    )
