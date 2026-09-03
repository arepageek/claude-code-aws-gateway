# MCP / Tool Governance — extension notes

This feature is built as an **additive overlay** on upstream CCAG rather than a
scattered patch, so you can keep pulling upstream releases without losing it.

Everything substantial lives in files that upstream does not have. Contact with
existing files is **41 added lines and 1 modified line across 7 files** — all of them
single-line insertions except the request hook.

## Why not a real plugin

CCAG is a Rust binary with a compile-time-embedded portal (`include_str!`) and a
compiled CLI. There is no runtime plugin boundary to hook into, and adding one would be
a far larger change to upstream than this feature is. The overlay approach gets the same
practical benefit — a clean, mechanical rebase — without asking upstream to change shape.

Three deliberate choices keep the footprint small:

* **The policy cache is a module-level singleton**, not a field on `GatewayState`. That
  avoids editing the shared state struct and its construction in `main.rs`, which are
  exactly the densely-edited lines that cause rebase conflicts.
* **The overlay runs its own 5-second poll loop** instead of adding a branch inside
  `start_cache_poll_loop`. It still reuses the shared `cache_version` counter, so
  multi-replica propagation works exactly like the rest of CCAG.
* **The portal page is a separate self-injecting asset.** `static/index.html` (7.6k
  lines) gets one `<script>` tag; the UI injects its own nav item, page, and modal at
  runtime against the SPA's existing globals.

## Files owned entirely by the extension

Upstream will never touch these, so they can never conflict:

```
migrations/900_mcp_governance.sql   Schema. Numbered 900 so it can never collide with
                                   an upstream version number (upstream is at 012).
src/mcpgov/mod.rs                  Types, public API, the enforce() entry point
src/mcpgov/policy.rs               Pure engine: name parsing, globs, scope resolution
src/mcpgov/store.rs                Database access
src/mcpgov/cache.rs                In-memory cache + poll loop
src/mcpgov/sink.rs                 Buffered discovery / audit writers
src/mcpgov/admin.rs                Admin HTTP routes + portal asset route
static/ext/mcp-governance.js       Portal UI (self-injecting)
cli/src/commands/mcp.rs            `ccag mcp` subcommand
EXTENSION.md                       This file
```

All database objects are prefixed `mcpgov_`. All HTTP routes live under
`/admin/mcpgov/*` plus `/portal/ext/mcp-governance.js`.

## Touch points in upstream files

If a rebase conflicts, these are the only places to re-apply. In order of how likely
they are to move:

### 1. `src/api/handlers.rs` — the request hook (the only non-trivial one)

Two edits inside `pub async fn messages`:

**a.** The body must be mutable:

```rust
    Json(mut body): Json<request::AnthropicRequest>,
//       ^^^ added
```

**b.** The enforcement call, inserted between the `websearch_mode` lookup and the
`request::translate(...)` call:

```rust
    // ── mcpgov overlay: apply MCP/tool governance policy ──────────────────────
    let mcpgov_ctx = crate::mcpgov::RequestContext {
        user_identity: identity.user_identity.clone(),
        team_id,
        key_id: identity.key_id,
        request_id: Some(request_id.clone()),
    };
    let mcpgov_outcome = crate::mcpgov::enforce(
        &mut body.tools,
        &mut body.tool_choice,
        &mut body.messages,
        &mcpgov_ctx,
    )
    .await;
    if !mcpgov_outcome.is_noop() { /* tracing::info! ... */ }
    // ──────────────────────────────────────────────────────────────────────────
```

**Placement requirements**, if upstream reorders this function:

* After `identity` and `team_id` are resolved (policy scoping needs both).
* Before `request::translate(body, ...)`, which consumes `body` by value.
* In an `async` context (it reads the cache).

That window is stable by construction: it is the last point where the request still
owns its Anthropic-shaped `tools` array.

#### Why `messages` is passed too

Enforcement has to police two surfaces, not one. This was found the hard way: with
`context7` denied and the policy in `enforce`, the portal correctly reported blocks and
the tool definition was correctly stripped — and Claude Code kept calling `context7`
anyway.

The reason is that a tool has two paths into a request:

1. its **definition**, in `tools[]`, and
2. its **prior use**, as a `tool_use` / `tool_result` pair in `messages[]`.

Strip only the definition and the first turn is protected. But the model also learns the
tool exists from the transcript, and will keep emitting `tool_use` blocks for it from
that memory — the Anthropic API accepts those blocks rather than rejecting an undeclared
name. The client then executes the call, because its MCP server is still connected
locally. Worse, the leak is self-sustaining: after the first strip the client stops
re-declaring the tool, so a policy that only reads `tools[]` finds nothing to act on and
the session keeps working indefinitely.

So the candidate set is the union of the declared names and the names found in the
transcript, and `enforce` removes denied `tool_use` blocks along with the `tool_result`
that answered them (both halves, or the API rejects the request for an unanswered call).
A message emptied by that removal gets a placeholder text block, since empty `content` is
also rejected. `observe` and `warn` leave the transcript byte-identical.

Doing this request-side is what keeps the overlay small: intercepting `tool_use` on the
way *back* would mean reassembling `partial_json` deltas and forking the streaming and
non-streaming response builders.

Only declared names feed the catalog. A name in the transcript proves a past call, not a
currently connected server, so recording it would resurrect catalog entries for tools a
developer has since removed.

### 2. `src/api/mod.rs` — mount the routes

One line, immediately before `.with_state(state)`:

```rust
        .merge(crate::mcpgov::admin::routes())
```

Must come before `.with_state()` so the router state types match.

### 3. `src/main.rs` — start the background tasks

One statement, after `start_cache_poll_loop(...)`:

```rust
    ccag::mcpgov::start(state.db().await).await;
```

### 4. `src/lib.rs` — declare the module

```rust
pub mod mcpgov;
```

### 5. `static/index.html` — load the portal UI

One line before `</body>`:

```html
<script src="/portal/ext/mcp-governance.js"></script>
```

### 6. `cli/src/commands/mod.rs` — declare the CLI module

```rust
pub mod mcp;
```

### 7. `cli/src/main.rs` — register the subcommand

An enum variant and a match arm:

```rust
    /// Govern MCP servers and tool access
    #[command(subcommand)]
    Mcp(commands::mcp::McpCommands),
```

```rust
        Commands::Mcp(cmd) => commands::mcp::run(cmd, cli.url, cli.token).await,
```

Note `cli/src/main.rs` contains a commented-out duplicate of the `Betas` match arm, so
match on surrounding context when editing programmatically.

## Rebase procedure

The clone currently has upstream as `origin`. Give the overlay its own branch so
upstream stays pristine:

```bash
# One-time setup
git remote rename origin upstream          # or add your own fork as `origin`
git checkout -b mcp-governance
git add migrations/900_mcp_governance.sql src/mcpgov static/ext cli/src/commands/mcp.rs \
        EXTENSION.md
git add -u                                  # the 7 touched files
git commit -m "feat(mcpgov): MCP/tool governance overlay"
```

Then, for each upstream release:

```bash
git fetch upstream
git rebase upstream/main
# Conflicts, if any, will only be in the 7 files above. Re-apply from this document.
make lint && make test
```

Keeping the overlay as **one commit** makes conflicts appear once rather than per
commit. `git rebase --onto` also works if you prefer to keep it as a series.

## Compatibility notes

* **`.sqlx/` is untouched.** The overlay uses sqlx's runtime query API
  (`sqlx::query_as::<_, T>("...")`) rather than the `query!` macros, so it needs no
  entries in the offline query cache and does not require `cargo sqlx prepare`. Keep it
  that way — upstream only uses the macros in `src/db/model_mappings.rs`.
* **Migration checksums.** Once `900_mcp_governance.sql` has been applied to a database,
  editing it will fail sqlx's checksum validation. Add a `901_*.sql` instead.
* **Enum parsing is forward-compatible.** Unknown values for `mode`, `default_action`,
  `applies_to`, and catalog statuses fall back to the *least restrictive* variant, so a
  database written by a newer build cannot cause an older gateway to over-enforce.
* **The overlay is inert until configured.** The seeded global policy is
  `observe` + `allow` + `mcp_only`, so installing it changes no request behaviour. If its
  tables are missing or unreadable, it logs and allows rather than failing requests.

## Deployment

The CloudFront front door lives in a **separate commit** from the governance overlay,
so it can be dropped independently when rebasing. It adds one new file
(`infra/cloudfront-front.ts`) plus a prop, a conditional, and an output change in
`infra/stack.ts`, and one line in `infra/app.ts`.

Enable it per environment in `environments.json`:

```json
{ "prod": { "cloudfront_front": true } }
```

The ALB becomes `internal` and CloudFront reaches it via a VPC origin, so the load
balancer is never publicly routable.

Because the branch is not a published release, the image has to be built and pushed
rather than pulled from GitHub Releases:

```bash
# 1. ECR repo (the stack looks it up, it does not create it)
aws ecr create-repository --repository-name ccag \
  --image-scanning-configuration scanOnPush=true --image-tag-mutability IMMUTABLE

# 2. Build for arm64 (Fargate runs ARM64 here). --provenance=false keeps the
#    manifest single-platform; the default buildx output is an OCI index with an
#    extra unknown/unknown attestation entry.
aws ecr get-login-password | docker login --username AWS --password-stdin <acct>.dkr.ecr.<region>.amazonaws.com
docker buildx build --platform linux/arm64 --provenance=false --sbom=false \
  -f Dockerfile -t <acct>.dkr.ecr.<region>.amazonaws.com/ccag:<tag> --push .

# 3. Deploy, pinned by digest (avoids no-op deploys when a tag moves)
cd infra && ./deploy-mcpgov.sh
```

Use `Dockerfile`, not `Dockerfile.release` — the latter expects binaries prebuilt by
CI in `build/${TARGETPLATFORM}/`.

### Gotchas hit while deploying this

* **The ALB security group must allow the CloudFront managed prefix list, not the VPC
  CIDR.** Even with an internal ALB and a CloudFront ENI inside the VPC, traffic
  presents CloudFront's public origin-facing addresses. A VPC-CIDR rule silently does
  not match and every request 504s after the connection attempts time out. The prefix
  list id is per-region; look it up with
  `aws ec2 describe-managed-prefix-lists --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing`.
* **EC2 rejects non-ASCII in security group rule descriptions** (allowed set is
  `a-zA-Z0-9` and `_-:/()#,@[]+=&;{}!$*`). This fails stack creation late, after the
  VPC is built, leaving the stack in `ROLLBACK_COMPLETE` — which must be deleted, not
  updated, before retrying.
* **A `ROLLBACK_COMPLETE` stack cannot be updated.** `aws cloudformation delete-stack`
  then redeploy.
* **RDS has `deletionProtection: true` and `removalPolicy: SNAPSHOT`.** `cdk destroy`
  will not remove the database until protection is disabled manually, and it leaves a
  snapshot behind that keeps costing storage.

## What is deliberately not implemented

* **Response-side flagging in `warn` mode.** Warn records an audit event and logs; it
  does not add a response header, because that would mean touching both the streaming
  and non-streaming response builders. The audit log covers the use case.
* **Argument-level policy.** Rules match tool *names*, not call *arguments*: you can deny
  `mcp__github__create_issue`, not "create_issue except in repo X". Argument-level rules
  are what AgentCore Gateway's Cedar policies do, and are the natural home for that if
  the AgentCore phase goes ahead.
* **Client-side policy distribution.** Generating `managed-settings.json` /
  `managed-mcp.json` from the same policy is a later phase; it only affects what the
  developer *sees*, not what is enforced.
