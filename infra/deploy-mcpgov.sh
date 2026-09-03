#!/usr/bin/env bash
# One-shot deploy helper for the mcpgov branch.
# Pins the image by digest (preferred over tag: avoids no-op deploys when a tag moves)
# and deploys the CloudFront-fronted stack.
set -euo pipefail

export AWS_REGION=us-east-1
DIGEST="${DIGEST:-sha256:f2c1c1bcf88ddfd218fb795dbbfeb9b0f1168f89b44694a71f9f958409b9bc09}"

cd "$(dirname "$0")"

echo "=== deploying CCAG-prod (us-east-1, CloudFront front, digest ${DIGEST}) ==="
npx cdk deploy \
  -c environment=prod \
  -c imageDigest="$DIGEST" \
  --require-approval never \
  --outputs-file /tmp/cdk-outputs.json

echo "=== deploy finished ==="
