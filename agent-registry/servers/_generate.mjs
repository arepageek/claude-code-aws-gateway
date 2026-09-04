#!/usr/bin/env node
/**
 * Seeds `servers/*.json` from the table below.
 *
 * Each generated file is a normal, hand-editable catalog entry — this script only
 * exists to author the initial set consistently and to re-emit it if the shape of
 * the wrapper changes. It is not run at deploy time; `infra/registry-stack.ts`
 * reads the committed JSON files.
 *
 * Wrapper shape:
 *
 *   {
 *     "name":        record name in AWS Agent Registry   (^[a-zA-Z0-9][a-zA-Z0-9_\-\.\/]*$, <=255)
 *     "displayName": human label                          (<=255)
 *     "description": long description for the record      (<=4096)
 *     "recordVersion": version of this catalog entry
 *     "tags":        { category, profiles, ... }          curation layer
 *     "server":      an MCP `server.json` document        -> Descriptors.McpServer.Data
 *     "sourceUrl":   optional https URL                   -> Descriptors.McpServer.Source.FromUrl
 *   }
 *
 * `server` follows the MCP server.json schema from the official registry spec, so
 * these entries stay portable: the same document publishes to any MCP registry.
 * https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/server-json/
 *
 * Two constraints from that schema that are easy to trip over:
 *   - `description` is capped at 100 characters (the *record* description is not).
 *   - `name` must be reverse-DNS with exactly one slash.
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * The dated, published schema URL — not the `draft/` path in the registry repo.
 *
 * AWS Agent Registry picks the descriptor schema version from this field and
 * rejects anything it does not recognise with
 * `mcp.server data does not match any supported version`. The GitHub raw draft URL
 * is not a published version, so it fails validation even though the document
 * itself is well formed.
 */
const SCHEMA = 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json';

// Namespace for the catalog entries. awslabs servers keep an io.github.awslabs
// namespace because that is where they are published from; entries you add for
// your own internal servers should use your own reverse-DNS namespace.
const NS = 'io.github.awslabs';

/**
 * `uvx` installs from PyPI, so an awslabs server is modelled as a pypi package
 * with a `uvx` runtime hint. That is exactly what the schema's `runtimeHint` is
 * for, and it means a renderer can reconstruct `uvx awslabs.x-mcp-server@latest`
 * without special-casing AWS.
 */
const AWS_ENV = [
  {
    name: 'AWS_PROFILE',
    description: 'AWS profile to use for credentials. Omit to use the default chain.',
    isRequired: false,
  },
  {
    name: 'AWS_REGION',
    description: 'Region the server operates against.',
    default: 'us-east-1',
    isRequired: false,
  },
  { name: 'FASTMCP_LOG_LEVEL', default: 'ERROR', isRequired: false },
];

/**
 * key, package suffix, <=100 char description, category, profiles, pinned version
 *
 * Versions are pinned deliberately, and the schema forces the issue: `version` is
 * validated with `not: { const: "latest" }`, so a floating tag is rejected outright.
 * That is the right behaviour for a governed catalog — a record should say exactly
 * what a developer will run. Refresh them with:
 *
 *   curl -s https://pypi.org/pypi/awslabs.<pkg>/json | jq -r .info.version
 */
const AWSLABS = [
  ['aws-api', 'aws-api-mcp-server', 'Run AWS CLI and API calls with validation and guardrails', 'core', 'default', '1.5.4'],
  ['aws-documentation', 'aws-documentation-mcp-server', 'Search and read the official AWS documentation', 'core', 'default', '1.2.0'],
  ['aws-iac', 'aws-iac-mcp-server', 'Author and validate infrastructure as code for AWS', 'iac', 'default,platform', '1.0.25'],
  ['ccapi', 'ccapi-mcp-server', 'Manage any AWS resource through the Cloud Control API', 'iac', 'platform', '1.0.18'],
  ['cloudwatch', 'cloudwatch-mcp-server', 'Query CloudWatch logs, metrics and alarms', 'observability', 'default,sre', '0.2.0'],
  ['cloudwatch-appsignals', 'cloudwatch-applicationsignals-mcp-server', 'Application Signals APM: service health, SLOs and traces', 'observability', 'sre', '0.2.0'],
  ['cloudtrail', 'cloudtrail-mcp-server', 'Audit AWS API activity through CloudTrail events', 'security', 'sre,security', '0.1.0'],
  ['prometheus', 'prometheus-mcp-server', 'Query Amazon Managed Prometheus with PromQL', 'observability', 'sre', '0.3.0'],
  ['aws-pricing', 'aws-pricing-mcp-server', 'Look up AWS service pricing and estimate costs', 'finops', 'default,finops', '1.1.0'],
  ['billing-cost-management', 'billing-cost-management-mcp-server', 'Analyse AWS spend, budgets and cost anomalies', 'finops', 'finops', '0.0.36'],
  ['dynamodb', 'dynamodb-mcp-server', 'Design and operate Amazon DynamoDB tables', 'data', 'backend', '2.1.7'],
  ['postgres', 'postgres-mcp-server', 'Query Amazon RDS and Aurora PostgreSQL databases', 'data', 'backend', '1.2.0'],
  ['s3-tables', 's3-tables-mcp-server', 'Query and manage Amazon S3 Tables', 'data', 'data', '0.1.0'],
  ['eks', 'eks-mcp-server', 'Inspect and troubleshoot Amazon EKS clusters', 'compute', 'platform,sre', '0.2.0'],
  ['ecs', 'ecs-mcp-server', 'Deploy and debug containers on Amazon ECS', 'compute', 'platform,backend', '0.1.35'],
  ['aws-serverless', 'aws-serverless-mcp-server', 'Build and deploy Lambda, API Gateway and SAM applications', 'compute', 'backend', '0.2.0'],
  ['iam', 'iam-mcp-server', 'Inspect and manage IAM users, roles and policies', 'security', 'security,platform', '1.1.0'],
  ['well-architected-security', 'well-architected-security-mcp-server', 'Review workloads against Well-Architected security guidance', 'security', 'security', '0.2.0'],
  ['agentcore', 'amazon-bedrock-agentcore-mcp-server', 'Build and operate Amazon Bedrock AgentCore resources', 'ai', 'platform', '0.2.0'],
];

const entries = [];

// The one fully remote, fully managed AWS MCP server. No install, no AWS account
// required, so it is the cheapest thing to hand a new developer — and the only
// entry here that exercises Source.FromUrl, letting the registry synchronise the
// descriptor from the live endpoint instead of trusting this file.
entries.push({
  name: 'aws-knowledge',
  displayName: 'AWS Knowledge',
  description:
    'Fully managed remote MCP server for official AWS content: documentation, ' +
    "What's New posts, blogs, getting-started material, architectural references, " +
    'Well-Architected guidance, and regional availability of AWS APIs and ' +
    'CloudFormation resources. Requires no AWS account and nothing to install, so ' +
    'it is the recommended starting point for any developer.',
  recordVersion: '1.0.0',
  tags: { category: 'core', profiles: 'default', transport: 'remote', vendor: 'aws' },
  sourceUrl: 'https://knowledge-mcp.global.api.aws',
  server: {
    $schema: SCHEMA,
    name: `${NS}/aws-knowledge`,
    title: 'AWS Knowledge',
    description: 'Official AWS docs, blogs, Well-Architected guidance and regional availability',
    version: '1.0.0',
    websiteUrl: 'https://github.com/awslabs/mcp/tree/main/src/aws-knowledge-mcp-server',
    repository: { url: 'https://github.com/awslabs/mcp', source: 'github', subfolder: 'src/aws-knowledge-mcp-server' },
    remotes: [{ type: 'streamable-http', url: 'https://knowledge-mcp.global.api.aws' }],
  },
});

for (const [key, pkg, desc, category, profiles, version] of AWSLABS) {
  if (desc.length > 100) throw new Error(`description too long for ${key}: ${desc.length}`);
  entries.push({
    name: key,
    displayName: `AWS ${key.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}`,
    description:
      `${desc}. Official awslabs MCP server, run on demand with ` +
      `uvx awslabs.${pkg}@${version} (PyPI).`,
    recordVersion: version,
    tags: { category, profiles, transport: 'stdio', vendor: 'aws' },
    server: {
      $schema: SCHEMA,
      name: `${NS}/${key}`,
      title: `AWS ${key}`,
      description: desc,
      // The server version tracks the package version: for these servers the
      // package *is* the server, so keeping them equal avoids inventing a second
      // version line that would immediately drift.
      version,
      websiteUrl: `https://github.com/awslabs/mcp/tree/main/src/${pkg}`,
      repository: { url: 'https://github.com/awslabs/mcp', source: 'github', subfolder: `src/${pkg}` },
      packages: [
        {
          registryType: 'pypi',
          registryBaseUrl: 'https://pypi.org',
          identifier: `awslabs.${pkg}`,
          version,
          runtimeHint: 'uvx',
          transport: { type: 'stdio' },
          environmentVariables: AWS_ENV,
        },
      ],
    },
  });
}

mkdirSync(HERE, { recursive: true });
for (const e of entries) {
  const file = join(HERE, `${e.name}.json`);
  writeFileSync(file, JSON.stringify(e, null, 2) + '\n');
}
console.log(`wrote ${entries.length} catalog entries to ${HERE}`);
