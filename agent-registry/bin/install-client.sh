#!/usr/bin/env bash
#
# Point the Claude Code installation on an EC2 instance at the private registry.
#
# Author: Andrés Aguilar <andiaa@amazon.com>
# SPDX-License-Identifier: MIT
#
# Runs over SSM, so it needs no SSH key and no inbound port. The instance
# authenticates to the registry with its **instance profile** — nothing static is
# written to the box, which is the main reason to prefer running clients on EC2 over
# handing out credentials.
#
# Prerequisites:
#   - the instance is an SSM managed node (AmazonSSMManagedInstanceCore)
#   - its instance role carries the registry's ConsumerPolicy. Grant it with:
#       cd infra && npx cdk deploy CCAG-AgentRegistry -c consumerRoles=<RoleName> ...
#
# Usage:
#   ./bin/install-client.sh i-0123456789abcdef0            # defaults to user 'dev'
#   TARGET_USER=ubuntu ./bin/install-client.sh i-0123...
#   ./bin/install-client.sh i-0123... --uninstall
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

INSTANCE_ID="${1:-}"
[ -n "$INSTANCE_ID" ] || { echo "usage: $0 <instance-id> [--uninstall]" >&2; exit 1; }
UNINSTALL=false
[ "${2:-}" = "--uninstall" ] && UNINSTALL=true

REGION="${AWS_AGENTREG_REGION:-us-east-1}"
# The devbox in this repo creates its desktop under `dev` (DESKTOP_USER in
# infra/devbox-userdata.sh), and Claude Code config is per-user, so the default
# targets that account rather than `ubuntu`.
TARGET_USER="${TARGET_USER:-dev}"
PROXY_VERSION="${PROXY_VERSION:-1.6.5}"
SERVER_NAME="${SERVER_NAME:-agent-registry}"

export AWS_REGION="$REGION"
export AWS_DEFAULT_REGION="$REGION"

MCP_URL="$("$HERE/agentreg" endpoint)"
echo "registry endpoint : $MCP_URL"
echo "target instance   : $INSTANCE_ID"
echo "target user       : $TARGET_USER"

# Built as a file and base64'd rather than passed inline: SSM parameters go through
# JSON encoding and a shell, and quoting a multi-line script through both reliably is
# not worth the effort.
REMOTE="$(mktemp)"
trap 'rm -f "$REMOTE"' EXIT

if $UNINSTALL; then
  cat > "$REMOTE" <<EOS
set -u
su - ${TARGET_USER} -c 'claude mcp remove ${SERVER_NAME} -s user' 2>&1 || true
echo "--- remaining ---"
su - ${TARGET_USER} -c 'claude mcp list' 2>&1 | head -20
EOS
else
  cat > "$REMOTE" <<EOS
set -u

echo "=== uv / uvx ==="
if ! command -v uvx >/dev/null 2>&1; then
  # Installed into /usr/local/bin so every user on the box gets it, not just the
  # one that happened to run the installer.
  curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh >/dev/null 2>&1 \
    || { echo "FAILED to install uv"; exit 1; }
fi
command -v uvx && uvx --version

echo
echo "=== claude ==="
su - ${TARGET_USER} -c 'claude --version' 2>&1 | head -2

echo
echo "=== register the MCP server (user scope, so it applies to every project) ==="
# Idempotent: remove any previous entry first, since 'mcp add' errors on duplicates.
su - ${TARGET_USER} -c 'claude mcp remove ${SERVER_NAME} -s user' >/dev/null 2>&1 || true
su - ${TARGET_USER} -c 'PATH=/usr/local/bin:\$PATH claude mcp add ${SERVER_NAME} --scope user -- uvx mcp-proxy-for-aws@${PROXY_VERSION} ${MCP_URL} --service agent-registry --region ${REGION}' 2>&1 | tail -3

echo
echo "=== verify (this actually connects and lists tools) ==="
su - ${TARGET_USER} -c 'PATH=/usr/local/bin:\$PATH claude mcp get ${SERVER_NAME}' 2>&1 | head -12
EOS
fi

# Redirection rather than `base64 -i FILE`: -i means --input on BSD/macOS but
# --ignore-garbage on GNU, so the flag is not portable. `tr -d` then flattens GNU's
# default 76-column wrapping.
B64="$(base64 < "$REMOTE" | tr -d '\n')"

CMD_ID="$(aws ssm send-command \
  --instance-ids "$INSTANCE_ID" \
  --document-name AWS-RunShellScript \
  --comment "configure private agent registry MCP client" \
  --parameters "commands=[\"echo $B64 | base64 -d > /tmp/agentreg-client.sh && bash /tmp/agentreg-client.sh 2>&1; rm -f /tmp/agentreg-client.sh\"]" \
  --query 'Command.CommandId' --output text)"

echo "ssm command       : $CMD_ID"
echo -n "waiting"
# Poll rather than `ssm wait`, which gives no progress and a fixed short timeout.
for _ in $(seq 1 40); do
  STATUS="$(aws ssm get-command-invocation --command-id "$CMD_ID" \
    --instance-id "$INSTANCE_ID" --query Status --output text 2>/dev/null || echo Pending)"
  case "$STATUS" in
    Success|Failed|Cancelled|TimedOut) break ;;
  esac
  echo -n "."
  sleep 5
done
echo " $STATUS"
echo

aws ssm get-command-invocation --command-id "$CMD_ID" --instance-id "$INSTANCE_ID" \
  --query StandardOutputContent --output text

ERR="$(aws ssm get-command-invocation --command-id "$CMD_ID" --instance-id "$INSTANCE_ID" \
  --query StandardErrorContent --output text)"
if [ -n "$ERR" ] && [ "$ERR" != "None" ]; then
  echo "--- stderr ---"
  echo "$ERR"
fi

[ "$STATUS" = "Success" ] || exit 1
