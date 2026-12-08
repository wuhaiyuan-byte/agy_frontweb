#!/bin/sh
# install-remote.sh — run this ON the agent host (the Linux box with `agy`).
#
# It creates an unprivileged user for the gateway, installs the forced-command
# runner, and prints the authorized_keys line to add.
#
# Usage:
#   ./install-remote.sh <gateway-public-key-file> [user] [workdir-root]
#
# Example:
#   ./install-remote.sh gateway.pub agyweb /srv

set -eu

PUBKEY_FILE="${1:-}"
RUN_USER="${2:-agyweb}"
WORKDIR_ROOT="${3:-/srv}"
INSTALL_DIR="/opt/agy-web"
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

[ -n "$PUBKEY_FILE" ] || { echo "usage: $0 <gateway-public-key-file> [user] [workdir-root]" >&2; exit 64; }
[ -f "$PUBKEY_FILE" ] || { echo "no such file: $PUBKEY_FILE" >&2; exit 64; }
[ "$(id -u)" -eq 0 ] || { echo "run as root (or with sudo)" >&2; exit 1; }

# ------------------------------------------------------------------- user
if ! id -u "$RUN_USER" >/dev/null 2>&1; then
  echo "==> creating user $RUN_USER"
  useradd --create-home --shell /bin/bash "$RUN_USER"
else
  echo "==> user $RUN_USER already exists"
fi

# ------------------------------------------------- agy for that user
# `agy` keeps its login in the user's own home (~/.gemini/...), so the gateway
# user must be the same account that already signed in. If you already have a
# logged-in account, use that account as RUN_USER instead of creating a new one.
if [ ! -x "$INSTALL_DIR/agy" ] && [ ! -x "/home/$RUN_USER/.local/bin/agy" ]; then
  echo "==> agy not found for $RUN_USER"
  echo "    Install it and sign in once as $RUN_USER:"
  echo "      sudo -u $RUN_USER -i sh -c 'curl -fsSL https://antigravity.google/cli/install.sh | bash'"
  echo "      sudo -u $RUN_USER -i agy    # complete the OAuth sign-in"
fi

# ---------------------------------------------------------------- runner
echo "==> installing runner to $INSTALL_DIR/agy-runner"
mkdir -p "$INSTALL_DIR"
install -m 0755 "$SCRIPT_DIR/agy-runner" "$INSTALL_DIR/agy-runner"

# ------------------------------------------------------- workdir + env file
mkdir -p "$WORKDIR_ROOT"
chown "$RUN_USER":"$RUN_USER" "$WORKDIR_ROOT"
if [ ! -f "$INSTALL_DIR/agent.env" ]; then
  cat > "$INSTALL_DIR/agent.env" <<'EOF'
# Optional: exported into every agy process started by the runner.
# Only needed for auth=gemini-api-key or auth=agent-platform.
#GEMINI_API_KEY=
#GOOGLE_CLOUD_PROJECT=
#GOOGLE_CLOUD_LOCATION=us-central1
EOF
  chown "$RUN_USER":"$RUN_USER" "$INSTALL_DIR/agent.env"
  chmod 0600 "$INSTALL_DIR/agent.env"
fi

# ---------------------------------------------------------- authorized_keys
HOME_DIR=$(getent passwd "$RUN_USER" | cut -d: -f6)
mkdir -p "$HOME_DIR/.ssh"
chmod 0700 "$HOME_DIR/.ssh"
touch "$HOME_DIR/.ssh/authorized_keys"
chmod 0600 "$HOME_DIR/.ssh/authorized_keys"
chown -R "$RUN_USER":"$RUN_USER" "$HOME_DIR/.ssh"

PUBKEY=$(cat "$PUBKEY_FILE")
LINE="restrict,pty,command=\"$INSTALL_DIR/agy-runner\" $PUBKEY"
if grep -qF "$PUBKEY" "$HOME_DIR/.ssh/authorized_keys"; then
  echo "==> key already present in $HOME_DIR/.ssh/authorized_keys"
else
  echo "==> adding key"
  printf '%s\n' "$LINE" >> "$HOME_DIR/.ssh/authorized_keys"
fi
chown "$RUN_USER":"$RUN_USER" "$HOME_DIR/.ssh/authorized_keys"

cat <<EOF

Done.

  user        : $RUN_USER
  workdir root: $WORKDIR_ROOT
  runner      : $INSTALL_DIR/agy-runner

The key can only start an \`agy acp --stdio\` server inside $WORKDIR_ROOT.
It cannot open a shell, forward ports or forward an agent.

On the gateway side, set:

  "ssh": {
    "mode": "ssh",
    "host": "<this host>",
    "username": "$RUN_USER",
    "privateKeyPath": "<matching private key>",
    "runner": "$INSTALL_DIR/agy-runner",
    "useRunner": true,
    "workdirRoot": "$WORKDIR_ROOT"
  }
EOF
