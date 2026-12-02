#!/usr/bin/env bash
# Create a bootstrap password for a new Docker deployment without printing it.
set -euo pipefail
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SECRET_DIR="$REPO_DIR/.secrets"
SECRET_FILE="$SECRET_DIR/entry-admin-password"
umask 077
mkdir -p "$SECRET_DIR"
chmod 700 "$SECRET_DIR"
if [[ ! -e "$SECRET_FILE" ]]; then
  openssl rand -base64 36 > "$SECRET_FILE"
  # Compose mounts this file into a container running as the unprivileged node user.
  # The containing directory remains private on the host.
  chmod 644 "$SECRET_FILE"
  echo "Created initial admin password: $SECRET_FILE"
else
  echo "Preserving existing initial admin password: $SECRET_FILE"
fi
echo "Start Entry: docker compose up -d --build"
echo "Start with Cloudflare: docker compose --profile cloudflare up -d --build"
echo "The generated password applies only to accounts that still have default passwords."
