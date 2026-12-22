"""Google Vertex AI for OpenCode: credentials file, labels and provider config.

The control plane injects ``GOOGLE_VERTEX_PROJECT``, optionally
``GOOGLE_VERTEX_LOCATION`` and ``GOOGLE_VERTEX_LABELS_JSON``, and, for a
service account, ``GOOGLE_VERTEX_CREDENTIALS_JSON``. Without the JSON the
session is keyless: Application Default Credentials come from the environment
and this module never touches ``GOOGLE_APPLICATION_CREDENTIALS``.
"""

from __future__ import annotations

import base64
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Final

from .durable_files import atomic_write_private, remove_abandoned_staging

if TYPE_CHECKING:
    from collections.abc import Mapping, MutableMapping, Sequence

VERTEX_PROVIDER_ID: Final = "google-vertex"
PROJECT_ENV_VAR: Final = "GOOGLE_VERTEX_PROJECT"
LOCATION_ENV_VAR: Final = "GOOGLE_VERTEX_LOCATION"
LABELS_ENV_VAR: Final = "GOOGLE_VERTEX_LABELS_JSON"
CREDENTIALS_JSON_ENV_VAR: Final = "GOOGLE_VERTEX_CREDENTIALS_JSON"
APPLICATION_CREDENTIALS_ENV_VAR: Final = "GOOGLE_APPLICATION_CREDENTIALS"
CREDENTIALS_FILE_NAME: Final = "google-vertex-credentials.json"
EPHEMERAL_CREDENTIALS_DIR: Final = Path("/run/oi")
SHM_CREDENTIALS_DIR: Final = Path("/dev/shm/oi")
DEFAULT_LOCATION: Final = "global"
LABELS_HEADER: Final = "X-Vertex-AI-Labels"
MAX_LABEL_ENTRIES: Final = 32
# Used with ``fullmatch``: ``$`` would also accept a trailing newline.
LABEL_KEY_RE: Final = re.compile(r"[a-z][a-z0-9_-]{0,62}")
LABEL_VALUE_RE: Final = re.compile(r"[a-z0-9_-]{0,63}")

# Vertex accepts request labels on Google models and on Anthropic and Mistral partner
# models only, and the two take them differently: Google models in the request body,
# partner models in the X-Vertex-AI-Labels header. Any other partner model rejects labelled
# requests, so none is shipped.
PARTNER_MODEL_PREFIXES: Final = ("claude-", "mistral-", "codestral-")

# Must match the ``google-vertex`` models of the shared model catalog. Every
# one is labelled, not only the selected model: OpenCode names a session with
# a different model (the Gemini Hydrogen one), and a Vertex model missing
# here would reach Google unlabelled.
VERTEX_MODEL_IDS: Final = (
    "claude-haiku-5-5@default",
    "claude-sonnet-5-5@default",
    "claude-sonnet-5-6@default",
    "claude-opus-5-5@default",
    "claude-opus-5-6@default",
    "claude-fable-5-1@default",
    "claude-fable-5-2@default",
    "gemini-4-carbon",
    "gemini-4-neon",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
)


@dataclass(frozen=True)
class VertexSettings:
    project: str
    location: str = DEFAULT_LOCATION
    labels: dict[str, str] = field(default_factory=dict)


def parse_labels(raw: str | None, log: Any) -> dict[str, str]:
    """The labels object, or none (with a warning) when it is malformed."""
    if not raw or not raw.strip():
        return {}
    try:
        value = json.loads(raw)
        if not isinstance(value, dict):
            raise ValueError("labels must be a JSON object")
        if len(value) > MAX_LABEL_ENTRIES:
            raise ValueError(f"more than {MAX_LABEL_ENTRIES} labels")
        for key, label in value.items():
            if not isinstance(label, str):
                raise ValueError("label values must be strings")
            if not LABEL_KEY_RE.fullmatch(key) or not LABEL_VALUE_RE.fullmatch(label):
                raise ValueError("label key or value has invalid characters")
    except ValueError as error:
        # The message names no label content.
        log.warn("vertex.labels_ignored", reason=str(error))
        return {}
    return dict(value)


def vertex_settings(environ: Mapping[str, str], log: Any) -> VertexSettings | None:
    """The session's Vertex settings; ``None`` when it has no Vertex project."""
    project = (environ.get(PROJECT_ENV_VAR) or "").strip()
    if not project:
        return None
    return VertexSettings(
        project=project,
        location=(environ.get(LOCATION_ENV_VAR) or "").strip() or DEFAULT_LOCATION,
        labels=parse_labels(environ.get(LABELS_ENV_VAR), log),
    )


def remove_stale_credentials(*directories: Path) -> None:
    """Delete key files (and abandoned staging files) an earlier boot left behind."""
    for directory in directories:
        stale = directory / CREDENTIALS_FILE_NAME
        try:
            stale.unlink(missing_ok=True)
            remove_abandoned_staging(stale)
        except (NotADirectoryError, PermissionError):
            # An unusable directory cannot hold a key this process wrote.
            continue


def prepare_credentials(
    environ: MutableMapping[str, str],
    legacy_config_dir: Path,
    ephemeral_dirs: Sequence[Path] | None = None,
    log: Any = None,
) -> Path | None:
    """Move a service-account key out of the environment into a 0600 file.

    The JSON variable is always removed, so no child process echoes the secret.
    The file goes to the first writable directory of ``ephemeral_dirs`` (by
    default ``/run/oi``, then ``/dev/shm/oi``): memory-backed, so never part of
    a filesystem snapshot. A directory whose parent does not exist is skipped.
    It is never written to a persistent directory: when no ephemeral location
    is usable an error is logged, no file is written and
    ``GOOGLE_APPLICATION_CREDENTIALS`` stays unset, so Vertex calls fail with
    OpenCode's own credentials error.
    Every boot first deletes key files of earlier boots, including those an
    earlier build wrote to ``legacy_config_dir``, so a snapshot never restores
    a credential the user has since removed. Calling it again after it has run
    keeps the file ``GOOGLE_APPLICATION_CREDENTIALS`` names. Keyless sessions
    (no JSON) write nothing and leave ``GOOGLE_APPLICATION_CREDENTIALS`` as
    the environment has it.
    """
    if ephemeral_dirs is None:
        ephemeral_dirs = (EPHEMERAL_CREDENTIALS_DIR, SHM_CREDENTIALS_DIR)
    credentials = environ.pop(CREDENTIALS_JSON_ENV_VAR, None)
    pointed = environ.get(APPLICATION_CREDENTIALS_ENV_VAR)
    if not credentials and pointed:
        # Already prepared by this process (a repeat call): the file stays.
        if Path(pointed) in (d / CREDENTIALS_FILE_NAME for d in ephemeral_dirs):
            return Path(pointed)
    remove_stale_credentials(*ephemeral_dirs, legacy_config_dir)
    if not credentials or not credentials.strip():
        return None
    for directory in ephemeral_dirs:
        if not directory.parent.is_dir():
            continue
        path = directory / CREDENTIALS_FILE_NAME
        try:
            atomic_write_private(path, credentials)
        except OSError:
            continue
        environ[APPLICATION_CREDENTIALS_ENV_VAR] = str(path)
        return path
    if log is not None:
        # The message names no key content.
        log.error("vertex.credentials_not_written", reason="no ephemeral directory is writable")
    return None


def _labels_header(labels: Mapping[str, str]) -> str:
    compact = json.dumps(labels, separators=(",", ":"), ensure_ascii=True)
    return base64.b64encode(compact.encode("ascii")).decode("ascii")


def vertex_provider_config(settings: VertexSettings) -> dict[str, Any]:
    """The OpenCode 2 ``providers`` entry.

    The legacy ``provider`` form drops model-level ``body``. Labels are per
    model: provider-level ``body`` also reaches Claude requests.
    """
    entry: dict[str, Any] = {
        "settings": {"project": settings.project, "location": settings.location}
    }
    if settings.labels:
        header = _labels_header(settings.labels)
        entry["models"] = {
            model: (
                {"headers": {LABELS_HEADER: header}}
                if model.startswith(PARTNER_MODEL_PREFIXES)
                else {"body": {"labels": dict(settings.labels)}}
            )
            for model in VERTEX_MODEL_IDS
        }
    return entry
