# Private MCP registry on AWS Agent Registry

A private, governed catalog of MCP servers, managed as code and discoverable from Claude Code, Kiro, and any MCP client.

Built on **AWS Agent Registry**, which went GA on 2026-08-31 as part of Amazon Bedrock AgentCore. This directory is self-contained and shares nothing with the CCAG gateway stack.

```
agent-registry/
├── servers/          the catalog — one MCP server.json per file, reviewable by PR
├── infra/            CDK: one Registry + one RegistryRecord per catalog entry
├── bin/agentreg      day-2 CLI (approve, search, deprecate, connect)
└── deploy.sh         deploy + seed
```

## Why this shape

Three constraints drove every decision, and they are worth knowing before changing anything.

**The catalog is standard `server.json`, not a bespoke schema.** Each file in `servers/` holds a document conforming to the MCP [server.json spec](https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/server-json/) published by the official MCP registry project. AWS validates the descriptor against that same schema. Keeping the catalog in the standard format means an entry can be published to any MCP registry, not just this one.

**Deployment is CloudFormation/CDK because nothing else works yet.** As of writing, neither the AWS CLI (2.36.4) nor boto3 (1.41.0) ship the `agent-registry` service model — `aws agent-registry create-registry` does not exist. The CloudFormation resource types *are* live and `aws-cdk-lib` 2.268.0 generates L1 constructs for them, so CDK is the only declarative path. There is no plain-CLI equivalent of `deploy.sh` to write.

**`bin/agentreg` signs raw HTTPS with SigV4 for the same reason.** Record lifecycle transitions (submit for approval, approve, deprecate) are control-plane calls with no CloudFormation equivalent — `Status` is a read-only property. Delete that script the day `aws agent-registry-control` exists.

## Deploy

```bash
./deploy.sh                      # current account, us-east-1
REGION=us-west-2 ./deploy.sh
./deploy.sh --diff-only          # show changes and stop
```

Agent Registry is only available in **us-east-1, us-west-2, eu-west-1, ap-northeast-1, ap-southeast-2**. `deploy.sh` refuses anything else up front.

Records are created in `DRAFT`, and **the MCP endpoint only returns `APPROVED` records**. A fresh deploy therefore discovers nothing until:

```bash
./bin/agentreg approve all
```

## Day-2 operations

```bash
./bin/agentreg list                          # records and status
./bin/agentreg search "investigate logs"     # semantic search, APPROVED only
./bin/agentreg tools                         # what the MCP endpoint exposes
./bin/agentreg approve <recordId|all>
./bin/agentreg deprecate <recordId>          # stop it being discoverable
./bin/agentreg endpoint                      # the MCP URL
./bin/agentreg connect                       # the client config to use
```

## Connecting a client

The MCP endpoint is:

```
https://agent-registry.<region>.api.aws/registry/<registryId>/mcp
```

It exposes three tools: `search_discoverable_registry_records` (natural language), `list_discoverable_registry_records` (paginated), and `batch_get_discoverable_registry_record` (bulk fetch of full descriptors).

### With the AWS_IAM authorizer (what this deploys)

Callers authenticate with SigV4. Claude Code speaks bearer tokens and OAuth, **not SigV4**, so it connects through AWS's signing proxy:

```bash
claude mcp add agent-registry -- \
  uvx mcp-proxy-for-aws@latest \
  https://agent-registry.us-east-1.api.aws/registry/<registryId>/mcp \
  --service agent-registry --region us-east-1
```

The caller's IAM principal needs `agent-registry:InvokeRegistryMcp` for the handshake and `tools/list`, plus `SearchDiscoverableRegistryRecords`, `ListDiscoverableRegistryRecords` and `BatchGetDiscoverableRegistryRecord` for the tools. Attach the `ConsumerPolicyArn` from the stack outputs to grant exactly that.

`InvokeRegistryMcp` is the one to remember: without it the client cannot connect at all, and it is not covered by a `Get*`/`List*`/`Search*` wildcard.

### On an EC2 box that runs Claude Code (the recommended setup)

This is the best place to run a client, because the instance profile supplies the credentials and **nothing static is written to the machine**.

Two steps. First grant the instance role discovery access, from this stack:

```bash
cd infra && npx cdk deploy CCAG-AgentRegistry \
  -c account=<id> -c region=us-east-1 -c authorizerType=AWS_IAM \
  -c consumerRoles=<InstanceRoleName>
```

Then configure the client over SSM — no SSH key, no inbound port:

```bash
./bin/install-client.sh i-0123456789abcdef0        # defaults to user 'dev'
TARGET_USER=ubuntu ./bin/install-client.sh i-0123...
./bin/install-client.sh i-0123... --uninstall
```

It installs `uv` into `/usr/local/bin` (so every user on the box gets `uvx`), registers the server at **user scope** so it applies to all of that user's projects, and finishes by running `claude mcp get`, which actually connects and health-checks rather than just writing config.

The instance role needs the `ConsumerPolicy` for both halves of the flow: `InvokeRegistryMcp` for the handshake and `SearchDiscoverableRegistryRecords` for the search. Granting only the first produces a client that connects and then fails every query, which is a confusing failure mode worth knowing about.

### With the CUSTOM_JWT authorizer (native OAuth, no proxy)

For Claude Code to connect directly — no proxy, no AWS credentials on the laptop — the registry needs an OIDC provider:

```bash
AUTHORIZER_TYPE=CUSTOM_JWT \
JWT_DISCOVERY_URL=https://<idp>/.well-known/openid-configuration \
./deploy.sh
```

Then either dynamic client registration (set `allowedAudience` to the MCP URL, leave `allowedClients` empty, and the client just needs the URL) or a pre-registered client (`allowedClients: [clientId]`, and Claude Code gets `--client-id` plus `--callback-port`; Cognito and Auth0 match redirect URIs literally, so the fixed port is required).

**`AuthorizerType` is create-only.** Changing it replaces the registry and discards every record, so decide before the first deploy or plan to re-seed with `agentreg approve all`.

## Adding a server

Drop a file in `servers/`, then `./deploy.sh && ./bin/agentreg approve <id>`.

```json
{
  "name": "jira",
  "displayName": "Jira interno",
  "description": "Longer description for the registry record. Up to 4096 chars.",
  "recordVersion": "1.2.0",
  "tags": { "category": "tools", "profiles": "default,backend" },
  "sourceUrl": "https://mcp.acme.internal/jira/mcp",
  "server": {
    "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
    "name": "com.acme/jira",
    "description": "Query and create Jira issues (max 100 chars here)",
    "version": "1.2.0",
    "remotes": [{ "type": "streamable-http", "url": "https://mcp.acme.internal/jira/mcp" }]
  }
}
```

`servers/_generate.mjs` seeds the 20 AWS entries from a table and documents the conventions; it is not run at deploy time.

### Gotchas the schema and the service enforce

* **`$schema` must be a published, dated URL** like `https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json`. The `draft/` path in the registry GitHub repo is rejected with `mcp.server data does not match any supported version`.
* **`version: "latest"` is invalid.** The schema encodes `not: { const: "latest" }`, so package versions must be pinned. Refresh them with `curl -s https://pypi.org/pypi/awslabs.<pkg>/json | jq -r .info.version`.
* **`server.description` is capped at 100 characters.** The *record* description is not — put the long text there.
* **Tag values cannot contain commas.** `profiles: "a,b"` is expanded by the stack into one boolean tag per profile (`profile-a`, `profile-b`), which also makes them usable in IAM conditions and cost allocation.
* **`sourceUrl` lets the registry re-derive the descriptor from the live endpoint**, including the server's own advertised name. The `aws-knowledge` record comes back named `AWSKnowledgeMCP` rather than `aws-knowledge` for exactly this reason. That is the sync working, not a bug — but it means `Name` is not always what you sent.

## What is in the catalog

20 records: the fully managed remote [AWS Knowledge MCP server](https://knowledge-mcp.global.api.aws) (no install, no AWS account needed), plus 19 official `awslabs` servers pinned to current PyPI versions and run with `uvx` — core (`aws-api`, `aws-documentation`), IaC (`aws-iac`, `ccapi`), observability (`cloudwatch`, `cloudwatch-appsignals`, `prometheus`), security (`cloudtrail`, `iam`, `well-architected-security`), FinOps (`aws-pricing`, `billing-cost-management`), data (`dynamodb`, `postgres`, `s3-tables`), compute (`eks`, `ecs`, `aws-serverless`) and `agentcore`.

## Cost

Consumption-based with a monthly free tier of 5,000 records, 1,000,000 Search calls and 2,000,000 combined Get/List calls. A 20-record catalog sits well inside it.

## How this relates to the rest of the repo

CCAG's `mcpgov` overlay — a separate piece of work, on the `mcp-governance` branch — governs the **request path**: it strips denied tool definitions from in-flight requests, which a developer cannot bypass. This registry governs **discovery**: which servers exist, which are approved, and what a client should connect to.

They compose, and they answer different questions. That overlay's `EXTENSION.md` lists client-side policy distribution as deliberately out of scope; this is that piece, kept in its own directory so the overlay's rebaseability is untouched. Neither branch depends on the other: this one adds only `agent-registry/`.

Two caveats worth stating plainly:

* Discovery is advisory. A developer can still configure a server this registry does not list. Enforcement stays with `mcpgov` (request path) or an `AgentCore Gateway` with Cedar policies (invocation path).
* Semantic search uses cross-region inference. Records are stored only in the registry's own Region, but embedding prompts and results may be processed in any commercial AWS Region. Assess that if you have data residency requirements.

## What is deliberately not here

* **No admin UI.** Administration is `bin/agentreg` plus the AWS Agent Registry console. The intended next step is to serve it from the existing CCAG portal — routes under `/admin/registry/*` in the Rust backend and a self-injecting `static/ext/agent-registry.js`, the same pattern as `static/ext/mcp-governance.js` — so there is one frontend rather than two.
* **No enforcement.** This registry decides what is *discoverable*, not what is *callable*. A developer can still configure a server it does not list. Enforcement belongs to `mcpgov` on the request path, or to an AgentCore Gateway with Cedar policies on the invocation path.
* **No `managed-mcp.json` generation.** That file is deployed by MDM in this setup, and a single entry pointing at a gateway ages better than a rendered list that has to be re-synced every time the catalog changes.

## Author

Andrés Aguilar — <andiaa@amazon.com>

Part of [claude-code-aws-gateway](https://github.com/antkawam/claude-code-aws-gateway), MIT licensed.
