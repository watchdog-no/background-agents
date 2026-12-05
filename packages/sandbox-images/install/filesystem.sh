#!/usr/bin/env bash
set -euo pipefail
if ! id "$OI_RUNTIME_USER" >/dev/null 2>&1; then
  useradd --create-home --home-dir "$OI_RUNTIME_HOME" --shell /bin/bash "$OI_RUNTIME_USER"
fi
mkdir -p /workspace /tmp/opencode /app/plugins /app/verify \
  "$OI_RUNTIME_HOME/.local/bin" "$OI_RUNTIME_HOME/.npm-global" "$OI_RUNTIME_HOME/.npm-cache" \
  "$OI_RUNTIME_HOME/.config/opencode" "$OI_RUNTIME_HOME/.cache/openinspect/scm" \
  "$OI_RUNTIME_HOME/.agent-browser" "$OI_RUNTIME_HOME/.config/cd4a"
# Configure only newly built images; do not inject a new Chrome path into legacy snapshots.
cp "$OI_INSTALL_DIR/agent-browser.json" "$OI_RUNTIME_HOME/.agent-browser/config.json"
# Chrome DevTools' global config (it reads $XDG_CONFIG_HOME/cd4a/config.json): no usage statistics or trace URLs
# sent to Google, which it does by default. No Chrome named here: 1.15.0 refuses executablePath together with
# --wsEndpoint, the attach the agent-browser skill uses.
cp "$OI_INSTALL_DIR/chrome-devtools.json" "$OI_RUNTIME_HOME/.config/cd4a/config.json"
install -m 0755 /app/sandbox_runtime/gh-wrapper.sh /usr/local/bin/gh
printf '%s\n' '#!/bin/sh' 'exec /opt/openinspect/python/bin/python -m sandbox_runtime.credentials.git_credential_helper "$@"' > /usr/local/bin/oi-git-credentials
chmod 0755 /usr/local/bin/oi-git-credentials
git config --system credential.helper /usr/local/bin/oi-git-credentials
git config --system credential.useHttpPath true
cp "$OI_BUNDLE/packages/sandbox-images/verify/smoke_test.py" /app/verify/smoke_test.py
cp "$OI_BUNDLE/build-config.json" /app/openinspect-build-config.json
cp "$OI_BUNDLE/packages/sandbox-images/toolchain.json" /app/openinspect-toolchain.json
# Publish prices outside ~/.cache so they survive every provider's snapshot capture.
HOME="$OI_RUNTIME_HOME" /opt/openinspect/python/bin/python -m sandbox_runtime.model_catalog --refresh
chown -R "$OI_RUNTIME_USER:$(id -gn "$OI_RUNTIME_USER")" /workspace /tmp/opencode /app/plugins \
  "$OI_RUNTIME_HOME/.local" "$OI_RUNTIME_HOME/.npm-global" "$OI_RUNTIME_HOME/.npm-cache" \
  "$OI_RUNTIME_HOME/.config" "$OI_RUNTIME_HOME/.cache" "$OI_RUNTIME_HOME/.agent-browser"

/opt/openinspect/python/bin/python -c 'import json; from pathlib import Path; plan = json.loads(Path("/app/openinspect-build-config.json").read_text()); Path("/app/openinspect-runtime-environment.json").write_text(json.dumps(plan["runtimeEnv"]))'
