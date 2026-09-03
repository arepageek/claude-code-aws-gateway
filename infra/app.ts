import * as cdk from 'aws-cdk-lib';
import * as fs from 'fs';
import * as path from 'path';
import { GatewayStack } from './stack';
import { DevboxStack } from './devbox-stack';

const app = new cdk.App();

// Read environment config from environments.json
const envFile = path.resolve(__dirname, '..', 'environments.json');
const environments = JSON.parse(fs.readFileSync(envFile, 'utf-8'));

// Select environment: -c environment=staging|prod (default: prod)
const envName = app.node.tryGetContext('environment') || 'prod';
const envConfig = environments[envName];
if (!envConfig) {
  throw new Error(`Unknown environment '${envName}'. Use -c environment=staging or -c environment=prod`);
}

const baseStackName = environments.stack_name || 'CCAG';
// Include environment name in stack name to allow multiple deploys per account
// e.g. CCAG-staging, CCAG-prod (unless stack_name already includes it)
const stackName = envConfig.stack_name || `${baseStackName}-${envName}`;

new GatewayStack(app, stackName, {
  env: {
    account: envConfig.account_id,
    region: environments.region,
  },
  desiredCount: envConfig.desired_count,
  ecrRepoName: environments.ecr_repo_name,
  domainName: envConfig.domain_name || undefined,
  hostedZoneName: envConfig.hosted_zone_name || undefined,
  certificateArn: envConfig.certificate_arn || undefined,
  adminUsers: envConfig.admin_users || undefined,
  adminPassword: envConfig.admin_password || undefined,
  imageTag: app.node.tryGetContext('imageTag') || undefined,
  imageDigest: app.node.tryGetContext('imageDigest') || undefined,
  rdsIamAuth: app.node.tryGetContext('rdsIamAuth') === 'true' || envConfig.rds_iam_auth === true,
  allowedCidrs: (envConfig.allowed_cidrs || [])
    .filter((e: any) => typeof e === 'string' || !e.expires || new Date(e.expires) > new Date())
    .map((e: any) => typeof e === 'string' ? e : e.cidr),
  cloudfrontFront:
    app.node.tryGetContext('cloudfrontFront') === 'true' || envConfig.cloudfront_front === true,
});

// Optional throwaway desktop for testing Claude Code against the gateway.
// Its own stack, so `cdk destroy CCAG-devbox` cannot touch the gateway's database.
// Deploy with: npx cdk deploy CCAG-devbox -c environment=prod -c devboxVpcId=vpc-...
const devboxVpcId = app.node.tryGetContext('devboxVpcId') || envConfig.devbox_vpc_id;
if (devboxVpcId) {
  new DevboxStack(app, `${stackName}-devbox`, {
    env: { account: envConfig.account_id, region: environments.region },
    vpcId: devboxVpcId,
    instanceType: app.node.tryGetContext('devboxInstanceType') || envConfig.devbox_instance_type,
  });
}
