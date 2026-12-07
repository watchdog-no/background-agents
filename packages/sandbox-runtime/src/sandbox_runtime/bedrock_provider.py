"""Amazon Bedrock for OpenCode: credential intake, provider config and model ids.

The control plane injects ``AWS_BEDROCK_REGION`` and, in API-key mode,
``AWS_BEARER_TOKEN_BEDROCK``. Keyless sessions carry only the region and use
the AWS default credential chain. OpenCode stalls at boot when the bearer
variable is in its environment, and a repo's own tools must not see it, so
``consume_environment`` removes it from ``os.environ`` once and the value stays
in this module; it reaches OpenCode only through its config. The region is not
a secret and stays in ``os.environ``: the bridge is a separate process that
needs it to map model ids the same way the supervisor does.

This module never reads, sets or removes a generic ``AWS_*`` variable
(``AWS_REGION``, ``AWS_ACCESS_KEY_ID``, ``AWS_PROFILE`` and so on): repos use
them for their own AWS work and the keyless chain depends on them.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Final

if TYPE_CHECKING:
    from collections.abc import MutableMapping

BEDROCK_PROVIDER_ID: Final = "amazon-bedrock"
API_KEY_ENV_VAR: Final = "AWS_BEARER_TOKEN_BEDROCK"
REGION_ENV_VAR: Final = "AWS_BEDROCK_REGION"
# Used with ``fullmatch``: ``$`` would also accept a trailing newline.
REGION_RE: Final = re.compile(r"[a-z]{2}(-[a-z]+)+-\d")

# Must match the ``amazon-bedrock`` models of the shared model catalog.
BEDROCK_MODEL_IDS: Final = (
    "global.amazon.ergo-1.0",
    "global.amazon.nova-2-lite-v1:0",
    "amazon.nova-pro-v1:0",
    "amazon.nova-micro-v1:0",
)
# Titles go to a model that is reachable from every region and cheap. Without
# it OpenCode names the session with a model outside the catalog and retries a
# failed title on the main model, possibly at maximum effort.
SMALL_MODEL: Final = f"{BEDROCK_PROVIDER_ID}/global.amazon.nova-2-lite-v1:0"

# Per-model Bedrock availability for the in-region Amazon ids, from the AWS model cards
# (Nova Pro, Nova Micro; "Regional availability" and "Geo inference details"):
# https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-pro.html
# https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-micro.html
# Mirrors BEDROCK_NOVA_AVAILABILITY in packages/shared/src/model-providers.ts.
_EU_SOURCE_REGIONS: Final = frozenset(
    {
        "eu-central-1",
        "eu-north-1",
        "eu-south-1",
        "eu-south-2",
        "eu-west-1",
        "eu-west-3",
        "il-central-1",
    }
)
# model id -> (in-region regions, {profile prefix: source regions})
_NOVA_AVAILABILITY: Final = {
    "amazon.nova-pro-v1:0": (
        frozenset(
            {
                "us-east-1",
                "us-gov-west-1",
                "eu-west-2",
                "ap-southeast-2",
                "ap-southeast-3",
                "me-central-1",
            }
        ),
        {
            "us.": frozenset({"us-east-1", "us-east-2", "us-west-1", "us-west-2"}),
            "eu.": _EU_SOURCE_REGIONS,
            "apac.": frozenset(
                {
                    "ap-east-2",
                    "ap-northeast-1",
                    "ap-northeast-2",
                    "ap-south-1",
                    "ap-southeast-1",
                    "ap-southeast-2",
                    "ap-southeast-3",
                    "ap-southeast-4",
                    "ap-southeast-5",
                    "ap-southeast-7",
                    "me-central-1",
                }
            ),
        },
    ),
    # Nova Micro has no apac. profile.
    "amazon.nova-micro-v1:0": (
        frozenset({"us-east-1", "us-gov-west-1", "eu-west-2", "ap-southeast-2"}),
        {
            "us.": frozenset({"us-east-1", "us-east-2", "us-west-2"}),
            "eu.": _EU_SOURCE_REGIONS,
        },
    ),
}


@dataclass(frozen=True)
class BedrockSettings:
    region: str | None
    api_key: str | None


# Module state: the process environment no longer holds these after intake.
_settings: BedrockSettings | None = None


def consume_environment(environ: MutableMapping[str, str], log: Any = None) -> None:
    """Move the Bedrock variables out of ``environ`` into module state.

    Idempotent: a repeat call (a restart in the same process) finds nothing in
    ``environ`` and keeps what the first call stored.
    """
    global _settings
    api_key = (environ.pop(API_KEY_ENV_VAR, None) or "").strip() or None
    region = (environ.get(REGION_ENV_VAR) or "").strip() or None
    if api_key is None and region is None:
        return
    if region is not None and not REGION_RE.fullmatch(region):
        # An unusable value is not left for the children either.
        environ.pop(REGION_ENV_VAR, None)
        # No Bedrock config at all: without ``settings.region`` OpenCode would
        # take a repo's ``AWS_REGION`` and send the key there. Calls then fail
        # with OpenCode's own missing-provider error. Save-time validation
        # makes this a defence in depth only.
        if log is not None:
            # The message names no credential content.
            log.warn("bedrock.region_ignored", reason="region has an invalid format")
        return
    _settings = BedrockSettings(region=region, api_key=api_key)


def bedrock_settings() -> BedrockSettings | None:
    """The session's Bedrock settings; ``None`` when it has no Bedrock env."""
    return _settings


def reset_for_tests() -> None:
    global _settings
    _settings = None


def regional_model_id(model_id: str, region: str | None) -> str:
    """The model id OpenCode is given for ``model_id`` in ``region``.

    Mirrors ``bedrockInferenceModelId`` in packages/shared/src/model-providers.ts.
    For Nova Pro and Nova Micro: the base id when the model is served in the
    region itself; else the geo profile (``us.``, ``eu.``, ``apac.``) whose
    source regions include it; else the base id, and Bedrock's own error
    reports the model as unavailable. Every other id is unchanged. The catalog
    and session model id never change; only the id passed to OpenCode does.
    """
    availability = _NOVA_AVAILABILITY.get(model_id)
    if availability is None or not region:
        return model_id
    in_region, profiles = availability
    if region in in_region:
        return model_id
    for prefix, sources in profiles.items():
        if region in sources:
            return prefix + model_id
    return model_id


def opencode_model_id(provider_id: str, model_id: str) -> str:
    """``model_id`` for OpenCode, mapped to the session's region for Bedrock."""
    if provider_id != BEDROCK_PROVIDER_ID:
        return model_id
    if _settings is not None:
        return regional_model_id(model_id, _settings.region)
    # The bridge process never ran ``consume_environment``: the region is still
    # in its environment (the supervisor leaves it there on purpose).
    region = (os.environ.get(REGION_ENV_VAR) or "").strip()
    return regional_model_id(model_id, region if REGION_RE.fullmatch(region) else None)


def bedrock_provider_config(settings: BedrockSettings) -> dict[str, Any]:
    """The OpenCode 2 ``providers`` entry.

    Keyless sessions carry no ``apiKey``, so the AWS default credential chain
    applies. ``settings.region`` beats ``AWS_REGION``.
    """
    entry: dict[str, Any] = {}
    if settings.region:
        entry["region"] = settings.region
    if settings.api_key:
        entry["apiKey"] = settings.api_key
    return {"settings": entry}
