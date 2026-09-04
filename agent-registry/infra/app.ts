#!/usr/bin/env node
import * as path from 'path';

import * as cdk from 'aws-cdk-lib';

import { AgentRegistryStack } from './registry-stack';

const app = new cdk.App();

/**
 * Configuration comes from CDK context so the same app can target several
 * accounts without a config file holding account ids:
 *
 *   npx cdk deploy -c account=123456789012 -c region=us-east-1
 *
 * AWS Agent Registry is only available in us-east-1, us-west-2, eu-west-1,
 * ap-northeast-1 and ap-southeast-2, so the region is validated up front rather
 * than failing partway through a deploy.
 */
const SUPPORTED_REGIONS = [
  'us-east-1',
  'us-west-2',
  'eu-west-1',
  'ap-northeast-1',
  'ap-southeast-2',
];

const account =
  app.node.tryGetContext('account') ??
  process.env.CDK_DEPLOY_ACCOUNT ??
  process.env.CDK_DEFAULT_ACCOUNT;

const region =
  app.node.tryGetContext('region') ?? process.env.CDK_DEPLOY_REGION ?? 'us-east-1';

if (!account) {
  throw new Error('account is required: pass -c account=<id> or set CDK_DEPLOY_ACCOUNT');
}
if (!SUPPORTED_REGIONS.includes(region)) {
  throw new Error(
    `AWS Agent Registry is not available in ${region}. Supported: ${SUPPORTED_REGIONS.join(', ')}`,
  );
}

const authorizerType = (app.node.tryGetContext('authorizerType') ?? 'AWS_IAM') as
  | 'AWS_IAM'
  | 'CUSTOM_JWT';

new AgentRegistryStack(app, 'CCAG-AgentRegistry', {
  env: { account, region },
  description:
    'Private AWS Agent Registry for MCP servers, seeded from the committed catalog. ' +
    'Separate stack from CCAG-prod: it shares no resources and cannot affect the gateway.',
  registryName: app.node.tryGetContext('registryName') ?? 'ccag-mcp-registry',
  catalogDir: path.join(__dirname, '..', 'servers'),
  authorizerType,
  jwtDiscoveryUrl: app.node.tryGetContext('jwtDiscoveryUrl'),
  jwtAllowedAudience: splitList(app.node.tryGetContext('jwtAllowedAudience')),
  jwtAllowedClients: splitList(app.node.tryGetContext('jwtAllowedClients')),
  descriptorSchemaVersion: app.node.tryGetContext('descriptorSchemaVersion'),
  // -c consumerRoles=RoleA,RoleB — e.g. the instance role of the EC2 box that runs
  // Claude Code, so it can reach the registry with no static credentials.
  consumerRoleNames: splitList(app.node.tryGetContext('consumerRoles')),
  tags: {
    Project: 'ccag',
    Component: 'agent-registry',
  },
});

function splitList(v: string | undefined): string[] | undefined {
  if (!v) return undefined;
  return v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}
