#!/usr/bin/env bash
# One-shot deploy helper for the mcpgov branch.
# Pins the image by digest (preferred over tag: avoids no-op deploys when a tag moves)
# and deploys the CloudFront-fronted stack.
set -euo pipefail

export AWS_REGION=us-east-1
DIGEST="${DIGEST:-sha256:c09030cb3784e7bab06dbee0c86362dee32bb5f8b9fe97a429721da097945e4f}"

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
