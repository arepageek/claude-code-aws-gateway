import * as fs from 'fs';
import * as path from 'path';

import * as cdk from 'aws-cdk-lib';
import * as agentregistry from 'aws-cdk-lib/aws-agentregistry';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

/**
 * A private AWS Agent Registry, seeded from the JSON catalog in `../servers`.
 *
 * ## Why CloudFormation and not the SDK
 *
 * AWS Agent Registry went GA on 2026-08-31. At the time of writing neither the
 * AWS CLI (2.36.4) nor boto3 (1.41.0) ship the `agent-registry` service model, so
 * `aws agent-registry create-registry` does not exist yet. The CloudFormation
 * resource types *are* live (`AWS::AgentRegistry::Registry`,
 * `AWS::AgentRegistry::RegistryRecord`) and `aws-cdk-lib` 2.268.0 generates L1
 * constructs for them, which makes CDK the only declarative path available today
 * and the reason there is no plain-CLI equivalent of this stack.
 *
 * Everything here is L1 (`Cfn*`): there are no L2 constructs for this service yet.
 *
 * ## Shape
 *
 *   Registry  (one, AWS_IAM or CUSTOM_JWT authorizer)
 *     └── RegistryRecord  (one per servers/*.json, RecordType = MCP)
 *
 * Records are created from the committed catalog, so the registry's contents are
 * reviewable by pull request rather than clicked into a console.
 */

export interface AgentRegistryStackProps extends cdk.StackProps {
  /** Registry name. Max 64 chars, must start alphanumeric. */
  readonly registryName: string;
  /** Directory holding the catalog JSON files. */
  readonly catalogDir: string;
  /**
   * `AWS_IAM` needs no identity provider and is the right default to get running:
   * callers are authorized with SigV4 and normal IAM policy. Switch to
   * `CUSTOM_JWT` once you have an OIDC provider (Cognito, Okta, Entra) and want
   * developers and agents to authenticate as themselves with a bearer token,
   * which is also what lets you build a discovery UI without IAM credentials.
   *
   * This is a create-only property in CloudFormation: changing it replaces the
   * registry, and replacing it discards every record. Decide before the first
   * deploy, or expect to re-seed.
   */
  readonly authorizerType: 'AWS_IAM' | 'CUSTOM_JWT';
  /** Required when authorizerType is CUSTOM_JWT. Must end in /.well-known/openid-configuration */
  readonly jwtDiscoveryUrl?: string;
  readonly jwtAllowedAudience?: string[];
  readonly jwtAllowedClients?: string[];
  /**
   * Schema version for the MCP descriptor payload. The API documents this as
   * optional and validates the payload "against the MCP protocol schema", so it
   * is omitted by default and only set if a deploy reports that the service wants
   * an explicit version.
   */
  readonly descriptorSchemaVersion?: string;
  /**
   * Names of existing IAM roles that should get discovery access, for example the
   * instance role of a developer EC2 box that runs Claude Code. Attaching the
   * managed policy to an instance role is the cleanest way to authorize a machine:
   * the instance profile provides credentials, so nothing static is stored on it.
   */
  readonly consumerRoleNames?: string[];
}

/** One entry of the on-disk catalog. See servers/_generate.mjs for the contract. */
interface CatalogEntry {
  name: string;
  displayName?: string;
  description?: string;
  recordVersion?: string;
  tags?: Record<string, string>;
  sourceUrl?: string;
  server: Record<string, unknown>;
}

/** Hard limit on Descriptors.McpServer.Data, from the resource schema. */
const MAX_DESCRIPTOR_BYTES = 102400;

export class AgentRegistryStack extends cdk.Stack {
  public readonly registry: agentregistry.CfnRegistry;

  constructor(scope: Construct, id: string, props: AgentRegistryStackProps) {
    super(scope, id, props);

    if (props.authorizerType === 'CUSTOM_JWT' && !props.jwtDiscoveryUrl) {
      throw new Error('jwtDiscoveryUrl is required when authorizerType is CUSTOM_JWT');
    }

    this.registry = new agentregistry.CfnRegistry(this, 'Registry', {
      name: props.registryName,
      description:
        'Private catalog of approved MCP servers, agents and skills. Seeded from ' +
        'agent-registry/servers/*.json and managed as code.',
      authorizerType: props.authorizerType,
      ...(props.authorizerType === 'CUSTOM_JWT'
        ? {
            discoveryConfiguration: {
              authorizerConfiguration: {
                customJwtAuthorizer: {
                  discoveryUrl: props.jwtDiscoveryUrl!,
                  ...(props.jwtAllowedAudience?.length
                    ? { allowedAudience: props.jwtAllowedAudience }
                    : {}),
                  ...(props.jwtAllowedClients?.length
                    ? { allowedClients: props.jwtAllowedClients }
                    : {}),
                },
              },
            },
          }
        : {}),
      // No auto-approval rules: submitted records require manual review, which is
      // the point of having an approval workflow. Records seeded by this stack are
      // created directly and do not pass through submission.
      tags: [
        { key: 'ManagedBy', value: 'agent-registry-cdk' },
        { key: 'Project', value: 'ccag' },
      ],
    });

    const entries = loadCatalog(props.catalogDir);
    if (entries.length === 0) {
      throw new Error(`no catalog entries found in ${props.catalogDir}`);
    }

    for (const entry of entries) {
      const data = JSON.stringify(entry.server);
      const bytes = Buffer.byteLength(data, 'utf8');
      if (bytes > MAX_DESCRIPTOR_BYTES) {
        throw new Error(
          `${entry.name}: descriptor is ${bytes} bytes, over the ${MAX_DESCRIPTOR_BYTES} limit`,
        );
      }

      const record = new agentregistry.CfnRegistryRecord(this, recordId(entry.name), {
        registryId: this.registry.attrRegistryId,
        name: entry.name,
        ...(entry.displayName ? { displayName: entry.displayName } : {}),
        ...(entry.description ? { description: entry.description } : {}),
        recordType: 'MCP',
        ...(entry.recordVersion ? { recordVersion: entry.recordVersion } : {}),
        descriptors: {
          mcpServer: {
            data,
            ...(props.descriptorSchemaVersion
              ? { dataSchemaVersion: props.descriptorSchemaVersion }
              : {}),
            // When the server is reachable over HTTPS, point the registry at it so
            // it can synchronise the descriptor (and the tool list) from the live
            // endpoint rather than only trusting what is committed here.
            ...(entry.sourceUrl ? { source: { fromUrl: { url: entry.sourceUrl } } } : {}),
          },
        },
        tags: buildTags(entry),
      });

      // No explicit dependency needed: `registryId` is a Ref to the registry, so
      // CloudFormation already orders the record after it.
      void record;
    }

    // Read-only discovery access for consumers. With the AWS_IAM authorizer the
    // registry's MCP endpoint is gated by IAM, so any principal that should be able
    // to discover tools — a developer's role, an agent's task role, the CCAG task
    // role — needs exactly these actions.
    //
    // `InvokeRegistryMcp` is the one that is easy to miss and the one that matters
    // most: it authorizes the MCP handshake and `tools/list`. Without it a client
    // cannot connect at all, and no amount of Search/List/Get permission helps. A
    // `Get*`/`List*`/`Search*` wildcard does not cover it, which is why the actions
    // are enumerated rather than globbed.
    const consumerPolicy = new iam.ManagedPolicy(this, 'ConsumerPolicy', {
      description: `Read-only discovery access to the ${props.registryName} agent registry`,
      statements: [
        new iam.PolicyStatement({
          sid: 'ConnectToRegistryMcpEndpoint',
          actions: ['agent-registry:InvokeRegistryMcp'],
          resources: [this.registry.attrRegistryArn],
        }),
        new iam.PolicyStatement({
          sid: 'DiscoverApprovedRecords',
          actions: [
            'agent-registry:SearchDiscoverableRegistryRecords',
            'agent-registry:ListDiscoverableRegistryRecords',
            'agent-registry:BatchGetDiscoverableRegistryRecord',
          ],
          resources: [
            this.registry.attrRegistryArn,
            `${this.registry.attrRegistryArn}/*`,
          ],
        }),
      ],
    });

    // Optionally grant an existing role (an EC2 instance role, an ECS task role)
    // discovery access, so the machines that run MCP clients can reach the registry
    // without any static credentials — the instance profile supplies them.
    //
    // Attaching from this stack rather than editing the role's own stack keeps the
    // grant in code without modifying infrastructure this project does not own.
    for (const roleName of props.consumerRoleNames ?? []) {
      consumerPolicy.attachToRole(
        iam.Role.fromRoleName(this, `Consumer${sanitizeId(roleName)}`, roleName, {
          // The role belongs to another stack; do not let CDK try to manage it.
          mutable: false,
        }),
      );
    }

    new cdk.CfnOutput(this, 'RegistryId', {
      value: this.registry.attrRegistryId,
      description: 'Registry id, used as registryId in API calls',
    });
    new cdk.CfnOutput(this, 'RegistryArn', { value: this.registry.attrRegistryArn });
    new cdk.CfnOutput(this, 'RegistryStatus', { value: this.registry.attrStatus });
    new cdk.CfnOutput(this, 'RecordCount', { value: String(entries.length) });
    new cdk.CfnOutput(this, 'ConsumerPolicyArn', {
      value: consumerPolicy.managedPolicyArn,
      description: 'Attach to any principal that should be able to search the registry',
    });
    new cdk.CfnOutput(this, 'ConsoleUrl', {
      value: `https://${this.region}.console.aws.amazon.com/agent-registry/home?region=${this.region}`,
      description: 'AWS Agent Registry console',
    });
  }
}

function loadCatalog(dir: string): CatalogEntry[] {
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json') && !f.startsWith('_'))
    .sort();

  return files.map((f) => {
    const full = path.join(dir, f);
    let parsed: CatalogEntry;
    try {
      parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
    } catch (e) {
      throw new Error(`${f}: not valid JSON — ${(e as Error).message}`);
    }
    if (!parsed.name) throw new Error(`${f}: "name" is required`);
    if (!parsed.server) throw new Error(`${f}: "server" (the MCP server.json) is required`);
    // Fail here rather than after a 20-minute rollback: the service enforces this
    // pattern on the record name.
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_\-./]*$/.test(parsed.name)) {
      throw new Error(`${f}: name "${parsed.name}" does not match ^[a-zA-Z0-9][a-zA-Z0-9_\\-./]*$`);
    }
    return parsed;
  });
}

/** Characters CloudFormation accepts in a tag value. Notably: no commas. */
const TAG_VALUE_RE = /^[a-zA-Z0-9\s._:/=+@-]*$/;

/**
 * Turn a catalog entry's tags into CloudFormation tags.
 *
 * `profiles` is the one multi-valued field, and a tag value cannot contain a comma,
 * so a `profiles: "default,sre"` entry is expanded into one boolean tag per
 * profile (`profile-default`, `profile-sre`). That is better than a delimited
 * string anyway: a single tag key can be referenced from an IAM condition or a
 * cost allocation report, a substring of a packed value cannot.
 */
function buildTags(entry: CatalogEntry): cdk.CfnTag[] {
  const tags: cdk.CfnTag[] = [];
  for (const [key, value] of Object.entries(entry.tags ?? {})) {
    if (key === 'profiles') {
      for (const profile of value.split(',').map((s) => s.trim()).filter(Boolean)) {
        tags.push({ key: `profile-${profile}`, value: 'true' });
      }
      continue;
    }
    if (!TAG_VALUE_RE.test(value)) {
      throw new Error(
        `${entry.name}: tag "${key}" value "${value}" contains characters CloudFormation ` +
          `rejects (allowed: a-z A-Z 0-9 whitespace . _ : / = + @ -)`,
      );
    }
    tags.push({ key, value });
  }
  return tags;
}

/** Reduce an arbitrary string to characters valid in a CloudFormation logical id. */
function sanitizeId(s: string): string {
  return s.replace(/[^a-zA-Z0-9]/g, '');
}

/** Stable, CloudFormation-safe construct id derived from the catalog entry name. */
function recordId(name: string): string {
  const pascal = name
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((p) => p[0].toUpperCase() + p.slice(1))
    .join('');
  return `Record${pascal}`;
}
