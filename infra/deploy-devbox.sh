#!/usr/bin/env bash
# Deploy the throwaway desktop stack. Separate from deploy-mcpgov.sh so the gateway
# and the devbox are never deployed (or destroyed) together.
set -euo pipefail

export AWS_REGION=us-east-1

cd "$(dirname "$0")"

echo "=== deploying CCAG-prod-devbox (us-east-1) ==="
npx cdk deploy CCAG-prod-devbox \
  -c environment=prod \
  --require-approval never \
  --outputs-file /tmp/devbox-outputs.json

echo "=== deploy finished ==="
