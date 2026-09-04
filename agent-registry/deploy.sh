#!/usr/bin/env bash
#
# Deploy the private AWS Agent Registry and seed it from servers/*.json.
#
# Author: Andrés Aguilar <andiaa@amazon.com>
# SPDX-License-Identifier: MIT
#
# AWS Agent Registry went GA on 2026-08-31 and the AWS CLI does not yet ship an
# `agent-registry` service model, so there is no plain-CLI path: this wraps CDK,
# which uses the CloudFormation resource types (those are live).
#
# Usage:
#   ./deploy.sh                       # deploy to the caller's account, us-east-1
#   REGION=us-west-2 ./deploy.sh
#   ./deploy.sh --diff-only           # show what would change and stop
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE/infra"

REGION="${REGION:-us-east-1}"
STACK="CCAG-AgentRegistry"
# AWS_IAM needs no identity provider. This is create-only on the registry:
# changing it later replaces the registry and discards every record.
AUTHORIZER_TYPE="${AUTHORIZER_TYPE:-AWS_IAM}"

# Region availability as of GA. Fail early rather than mid-deploy.
case "$REGION" in
  us-east-1|us-west-2|eu-west-1|ap-northeast-1|ap-southeast-2) ;;
  *)
    echo "error: AWS Agent Registry is not available in $REGION" >&2
    echo "       supported: us-east-1 us-west-2 eu-west-1 ap-northeast-1 ap-southeast-2" >&2
    exit 1
    ;;
esac

# The machine this was written on exports AWS_REGION=us-east-2, which would win
# over the profile's region in the CLI precedence chain and silently deploy to the
# wrong place. Pin it explicitly for everything below.
export AWS_REGION="$REGION"
export AWS_DEFAULT_REGION="$REGION"

echo "==> identity"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
aws sts get-caller-identity --query '{Account:Account,Arn:Arn}' --output table

echo
echo "==> catalog"
COUNT="$(find "$HERE/servers" -name '*.json' -not -name '_*' | wc -l | tr -d ' ')"
echo "    $COUNT entries in servers/"

echo
echo "==> dependencies"
if [ ! -d node_modules ]; then
  npm install --silent
else
  echo "    node_modules present, skipping npm install"
fi

CDK="npx --no-install cdk"
CTX=(-c "account=$ACCOUNT" -c "region=$REGION" -c "authorizerType=$AUTHORIZER_TYPE")
[ -n "${DESCRIPTOR_SCHEMA_VERSION:-}" ] && CTX+=(-c "descriptorSchemaVersion=$DESCRIPTOR_SCHEMA_VERSION")
[ -n "${JWT_DISCOVERY_URL:-}" ] && CTX+=(-c "jwtDiscoveryUrl=$JWT_DISCOVERY_URL")

echo
echo "==> typecheck"
npx --no-install tsc --noEmit

echo
echo "==> bootstrap check"
if ! aws cloudformation describe-stacks --stack-name CDKToolkit >/dev/null 2>&1; then
  echo "    CDKToolkit not found, bootstrapping $ACCOUNT/$REGION"
  $CDK bootstrap "aws://$ACCOUNT/$REGION" "${CTX[@]}"
else
  echo "    already bootstrapped"
fi

echo
echo "==> diff"
# cdk diff exits non-zero when there are changes, which is not an error here.
$CDK diff "$STACK" "${CTX[@]}" || true

if [ "${1:-}" = "--diff-only" ]; then
  echo
  echo "stopping after diff (--diff-only)"
  exit 0
fi

echo
echo "==> deploy"
$CDK deploy "$STACK" "${CTX[@]}" --require-approval never --outputs-file ./outputs.json

echo
echo "==> outputs"
cat ./outputs.json

echo
echo "Done. Verify with:  $HERE/bin/agentreg list"
