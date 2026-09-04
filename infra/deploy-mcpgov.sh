#!/usr/bin/env bash
# One-shot deploy helper for the mcpgov branch.
# Pins the image by digest (preferred over tag: avoids no-op deploys when a tag moves)
# and deploys the CloudFront-fronted stack.
set -euo pipefail

export AWS_REGION=us-east-1
DIGEST="${DIGEST:-sha256:d20ebf69c0743dee0308b83738903e714c4ce56bd8215f061e109657edbc5c4d}"

cd "$(dirname "$0")"

echo "=== deploying CCAG-prod (us-east-1, CloudFront front, digest ${DIGEST}) ==="
# Named explicitly: the app also synthesises CCAG-prod-devbox, and `cdk deploy` with
# no target refuses to guess.
npx cdk deploy CCAG-prod \
  -c environment=prod \
  -c imageDigest="$DIGEST" \
  --require-approval never \
  --outputs-file /tmp/cdk-outputs.json

echo "=== deploy finished ==="
