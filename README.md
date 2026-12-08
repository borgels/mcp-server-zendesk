# mcp-server-zendesk

A [Model Context Protocol](https://modelcontextprotocol.io) server for [Zendesk Support](https://developer.zendesk.com/api-reference/ticketing/introduction/) (Ticketing API v2). It lets an MCP client (Claude or any other MCP-capable assistant) do a support agent's everyday work: find and read tickets with their conversation, see how the queue stands, reply publicly or with an internal note, assign, tag and solve tickets, apply macros, merge duplicates and keep customers and organizations up to date.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Zendesk. Zendesk is a trademark of Zendesk, Inc.

- Read-only by default; writes are opt-in per instance.
- One set of upstream credentials per server instance; the server does no per-user authorization itself (see [Security model](#security-model)).
- Two transports: stdio for local clients, stateless streamable HTTP for containers and gateways.
- Embeddable: the `./gateway` export exposes the same tools, validation, policy and audit to a host application.

## Tools

| Tool | Purpose |
|---|---|
| `zendesk_whoami` | The user the connection runs as (use it to check the connection). |
| `zendesk_search_tickets` | Find tickets by status, assignee (`me`, `none` or an id), group, requester, organization, priority, type, tags, dates and free text; one page in a fixed form. |
| `zendesk_get_ticket` | One ticket, optionally with its conversation (comments with their authors and attachments, without the client metadata Zendesk keeps). |
| `zendesk_show_attachment` | Show one attachment in the conversation: an image (JPEG, PNG, GIF, WebP, up to 3 MB) as an image, a text file (up to 256 KB) as text; other files are described. Read from Zendesk's own hosts only (`zendesk.com`, `zdusercontent.com`); the credentials go only to the account's own host, never with a redirect to the file host. |
| `zendesk_get_ticket_metrics` | First reply, resolution and waiting times, reopens and replies for one ticket. |
| `zendesk_queue_overview` | New, open, pending, on hold, unassigned and urgent or high tickets, created and solved in the last 7 days, for the account or one group (fixed form). |
| `zendesk_sla_risk` | Unsolved tickets past or near an SLA target, per group and agent, the most urgent listed (fixed form). |
| `zendesk_reply_times` | First reply and full resolution times (median, average, 90th percentile; calendar and business minutes) and reopens for tickets solved in a period, in total and per group; no figures per person (fixed form). |
| `zendesk_count_tickets` | Tickets created, updated or solved in a period, counted by status, group, agent, tag, organization, priority or channel (fixed form). |
| `zendesk_agent_workload` | Unsolved tickets per agent (new, open, pending, on hold, urgent or high, longest wait) for a group or the account, and the unassigned ones (fixed form). |
| `zendesk_customer_history` | A customer's or organization's tickets over time: per status, per month, top tags and the most recent (fixed form). |
| `zendesk_list_views` / `zendesk_view_tickets` | The views the user can use, with counts, and the tickets in one view. |
| `zendesk_list_satisfaction_ratings` | Satisfaction ratings, good or bad, in a period. |
| `zendesk_search_users` / `zendesk_get_user` | Customers and agents; one user with their recent tickets. |
| `zendesk_search_organizations` / `zendesk_get_organization` | Organizations; one with its recent tickets. |
| `zendesk_list_groups` | Assignable groups, or the agents in one group. |
| `zendesk_list_macros` / `zendesk_preview_macro` | Active macros (all of them, up to 1,000), and what one would do to a ticket (nothing is changed). |
| `zendesk_list_ticket_fields` | Ticket fields with drop-down options, for setting custom fields (up to 1,000). |
| `zendesk_list_tags` | Tags in use, the most used first, or those that begin with some letters. |
| `zendesk_list_custom_statuses` | Custom ticket statuses, with the id to set one with `zendesk_update_ticket` (`customStatusId`). |
| `zendesk_ticket_history` | Every change to a ticket from its audits: who, what, when, channel and the trigger or automation that did it. |
| `zendesk_search_help_center` | Help Center articles, e.g. the guide to link in a reply. |
| `zendesk_get_help_center_article` | The whole text of one article, as plain text. |
| `zendesk_get_job_status` | How a background job (a merge) is going. |
| `zendesk_create_ticket` *(write)* | Create a ticket, also for a new requester by email, optionally with files (at most 5, 3 MB each). |
| `zendesk_reply_ticket` *(write)* | A public reply (Zendesk emails it) or an internal note, optionally with a new status and files (at most 5, 3 MB each). |
| `zendesk_update_ticket` *(write)* | Status, priority, type, subject, assignee, group, tags (add/remove), requester, organization, custom fields, due date, CCs and followers, and an internal note in the same change (escalate in one call). |
| `zendesk_update_tickets` *(write, batch)* | Status, priority, assignee, group and tags for up to 100 tickets, one request per row. |
| `zendesk_apply_macro` *(write)* | Apply a macro's field changes and reply, as Zendesk's own preview gives them. |
| `zendesk_merge_tickets` *(write)* | Merge up to 5 tickets into one (cannot be undone). |
| `zendesk_create_user` / `zendesk_update_user` *(write)* | Create and change customers. The role is always `end-user`; agents and administrators are refused. |
| `zendesk_create_organization` / `zendesk_create_organizations` / `zendesk_update_organization` *(write)* | Create one or up to 100 organizations, and change one. |

The overviews (`sla_risk`, `reply_times`, `count_tickets`, `agent_workload`, `customer_history`) read in as few requests as they can: counts from `GET /search/count`, ticket sets from the cursor-based `GET /search/export` (100 per request) and SLA targets and metrics from `GET /tickets/show_many` with `include=slas` or `include=metric_sets` (100 per request). Each reads at most 2,000 tickets and says `complete: false` when there were more; throttling (429) is retried within the client's budget. For a person they cover only the tickets the person may see.

No tool deletes anything. Not yet covered (issues welcome): attachments on replies, side conversations, creating personal macros and views, suspended tickets.

## Quick start

Requires Node.js 22 or later and your Zendesk subdomain (`acme` for `acme.zendesk.com`), plus one of:

- an **OAuth access token**: set `ZENDESK_API_KEY` to it and leave `ZENDESK_EMAIL` unset; or
- an **API token** (Admin Center > Apps and integrations > APIs > Zendesk API): set `ZENDESK_API_KEY` to the token and `ZENDESK_EMAIL` to the email of the agent or admin it belongs to. Zendesk is retiring API tokens (they stop working on 30 April 2027); prefer OAuth.

Changes are off until `ZENDESK_ENABLE_WRITES=true`.

The package is not on npm; install it from the tarball attached to a [GitHub release](https://github.com/borgels/mcp-server-zendesk/releases) (replace `0.2.0` with the version you want):

```bash
npm install -g https://github.com/borgels/mcp-server-zendesk/releases/download/v0.2.0/mcp-server-zendesk-0.2.0.tgz
```

This puts the `mcp-server-zendesk` command (the stdio server) on your PATH. Or build from source:

```bash
git clone https://github.com/borgels/mcp-server-zendesk.git
cd mcp-server-zendesk
npm ci
npm run build
# the stdio server is then: node dist/transports/stdio.js
```

Claude Code:

```bash
# With an API token (leave out ZENDESK_EMAIL for an OAuth token):
claude mcp add zendesk \
  --env ZENDESK_SUBDOMAIN=<subdomain> --env ZENDESK_EMAIL=<you@example.com> --env ZENDESK_API_KEY=<token> \
  -- mcp-server-zendesk
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "zendesk": {
      "command": "mcp-server-zendesk",
      "env": {
        "ZENDESK_SUBDOMAIN": "<subdomain>",
        "ZENDESK_EMAIL": "<you@example.com>",
        "ZENDESK_API_KEY": "<token>"
      }
    }
  }
}
```

From a source checkout, use `"command": "node"` with `"args": ["/path/to/mcp-server-zendesk/dist/transports/stdio.js"]` instead.

### Docker and HTTP

Images are published to `ghcr.io/borgels/mcp-server-zendesk`: `latest` and the commit SHA from `main`, and `vX.Y.Z` for release tags. The container serves streamable HTTP at `/mcp` on port 3000, plus an unauthenticated `GET /healthz`.

```bash
TOKEN=$(openssl rand -hex 32); echo "$TOKEN"
docker run -d --name zendesk-mcp -p 127.0.0.1:3000:3000 \
  -e ZENDESK_SUBDOMAIN=<subdomain> \
  -e ZENDESK_EMAIL=<you@example.com> \
  -e ZENDESK_API_KEY=<token> \
  -e MCP_HTTP_TOKEN="$TOKEN" \
  ghcr.io/borgels/mcp-server-zendesk:latest

claude mcp add --transport http zendesk http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $TOKEN"
```

To keep an audit log in the container, mount a writable directory and point `ZENDESK_AUDIT_LOG` into it (e.g. `-v zendesk-audit:/audit -e ZENDESK_AUDIT_LOG=/audit/audit.jsonl`); the image runs as the `node` user and `/app` is not writable.

Clients send `Authorization: Bearer <MCP_HTTP_TOKEN>`. The server will not start on a non-loopback address without a token of at least 32 characters. It does not terminate TLS; run it behind a reverse proxy or gateway that does.

## Configuration

Configuration is read from the environment (see `.env.example`). Invalid numbers, booleans, URLs and unknown tool names stop the server at startup. Booleans accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`.

### Upstream API

| Variable | Default | Description |
|---|---|---|
| `ZENDESK_SUBDOMAIN` | – | **Required** (or `ZENDESK_BASE_URL`). The account's subdomain: `acme` for acme.zendesk.com (`acme.zendesk.com` is accepted too). |
| `ZENDESK_API_KEY` | – | **Required.** An OAuth access token (sent as `Authorization: Bearer`), or an API token when `ZENDESK_EMAIL` is set. |
| `ZENDESK_EMAIL` | – | The email of the user an API token belongs to; the token is sent as Basic `{email}/token:{token}`. Leave unset for an OAuth token. |
| `ZENDESK_BASE_URL` | – | Instead of the subdomain: the full API address, `https://acme.zendesk.com/api/v2`. Must be `https` on `zendesk.com` (loopback `http` is allowed for local mocks). |
| `ZENDESK_ALLOW_CUSTOM_BASE_URL` | `false` | Allow a base URL outside `zendesk.com` (a host-mapped domain still answers the API on the zendesk.com address, so this is rarely needed). |
| `ZENDESK_TIMEOUT_MS` | `30000` | Timeout per request attempt. |
| `ZENDESK_MAX_CONCURRENCY` | `4` | Maximum concurrent upstream requests. |
| `ZENDESK_MAX_RESPONSE_BYTES` | `10485760` | Largest response body read (at most 100 MB). |

### Access control

| Variable | Default | Description |
|---|---|---|
| `ZENDESK_ENABLE_WRITES` | `false` | Enable the write tools. |
| `ZENDESK_DISABLED_TOOLS` | – | Comma-separated tool names to disable, with or without the `zendesk_` prefix. |
| `ZENDESK_AUDIT_LOG` | – | Path of a JSONL audit log: one record per tool call start, finish and error, with ids in clear text, free text hashed, duration, status and the caller passed by an embedding host. Write tools refuse to run if the log cannot be written. |

### HTTP transport

| Variable | Default | Description |
|---|---|---|
| `MCP_HTTP_TOKEN` | – | Bearer token, at least 32 printable ASCII characters (also on loopback). Required unless bound to loopback. |
| `MCP_HTTP_HOST` or `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Bind address; `MCP_HTTP_HOST` takes precedence. |
| `PORT` | `3000` | Listen port. |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated browser origins allowed to call the server. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any origin; requires a token. |
| `MCP_ALLOWED_HOSTS` | loopback names on a loopback bind | Comma-separated accepted `Host` header names. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body. |
| `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS` | `20`, `60000` | Failed-authentication limit per client address; `0` disables it. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Permit a non-loopback bind without a token. Only for isolated networks. |

## Embedding (`./gateway`)

A host application can run the tools in-process instead of over MCP:

```ts
import { createZendeskGateway, normalizeZendeskSubdomain, zendeskToolCatalog } from 'mcp-server-zendesk/gateway';

// Throws ConfigError for anything that is not a Zendesk address; returns the subdomain.
const subdomain = normalizeZendeskSubdomain(input.address);

const gateway = createZendeskGateway({ apiKey: tenant.oauthAccessToken, subdomain });
// or, with an API token: createZendeskGateway({ apiKey: tenant.apiToken, email: tenant.tokenEmail, subdomain })
// or, with OAuth that renews itself:
// createZendeskGateway({
//   subdomain, clientId: app.clientId, clientSecret: app.clientSecret, refreshToken: tenant.refreshToken,
//   onRefreshToken: token => store.saveRefreshToken(tenant.id, token),
// })
const result = await gateway.callTool('search_tickets', { assignee: 'me', status: ['new', 'open'] }, { caller: 'user-1' });
```

- **Explicit credentials.** `apiKey` (or OAuth with a refresh token, below) and `subdomain` (or `baseUrl`) are required, and `email` when `apiKey` is an API token; a missing value throws when the gateway is created. A gateway never reads `ZENDESK_API_KEY`, `ZENDESK_EMAIL`, `ZENDESK_SUBDOMAIN` or `ZENDESK_BASE_URL` from the environment, so one tenant cannot silently fall back to the process's credentials. The stdio and HTTP transports still read them from the environment.
- **OAuth with a refresh token.** Instead of `apiKey`, pass `clientId`, `clientSecret` and `refreshToken` (and, if you have one, a current `accessToken`). Exactly one of the two ways is accepted; a mix, or `email` with OAuth, throws. The instance fetches an access token from `https://{subdomain}.zendesk.com/oauth/tokens` (always the account's own host, derived from `subdomain` or the origin of `baseUrl`, which must then be `https://*.zendesk.com` or loopback whatever `allowCustomBaseUrl` or `ZENDESK_ALLOW_CUSTOM_BASE_URL` says; there is no option for another address) with the refresh-token grant: before the first call, when the token is within 60 seconds of expiring (`expires_in`; a token without a lifetime is used until a 401), and once after a 401, after which the request is sent again once. A request that failed in any other way is never sent again because of the renewal. One renewal runs at a time per instance, so concurrent calls share it. Zendesk replaces the refresh token at every renewal and the old one stops working: the new one is passed to `onRefreshToken`, which is awaited before the new access token is used. If it throws, the call fails with a fixed text and nothing is sent; the instance keeps the new token in memory and offers the next one on the following call. The client secret, every refresh token and the access tokens are redacted from errors, results and audit records like `apiKey`; a token that has been replaced stays redacted for two more renewals and is then let go, so a long-lived instance does not grow without end. A failed renewal is reported by its status only, never Zendesk's text; a 400, 401 or 403 from the token endpoint says that the connection must be renewed (a person connects the account again).
- **One connection, several instances.** Zendesk's refresh token works once: when two instances (processes, servers) share a connection and renew at the same time, one of them is refused. Give each instance `currentRefreshToken`, a function that returns the refresh token the host holds now; it is read before every renewal, so an instance renews with the newest token, and when Zendesk refuses a renewal (400, 401, 403) and the host now holds another token, the renewal is tried once more with it. To rule out the race entirely, also give `renewalLock`, a function that runs the renewal it is given under the host's own lock for the connection (a database advisory lock, say) and returns its result; reading the token, asking Zendesk and `onRefreshToken` all happen inside it. A host token that does not look like one (printable ASCII, 16 characters or more), or a read that throws, fails the call with a fixed text and nothing is sent. A host with one instance per connection needs neither.
- **Several tenants in one process.** Create one gateway per set of credentials. Each instance redacts error text, tool results and audit records with its own key only; no secret is kept in a process-wide registry, and a dropped instance releases its key.
- **Instance policy from the host.** Pass `policy` to `createZendeskGateway`: `enableWrites` (default false), `disabledTools` (must name known tools) and `audit`, a function that receives each audit record instead of `ZENDESK_AUDIT_LOG` (without it the instance writes no audit; a write tool does not run if the sink throws on its start record). An instance with `policy` reads none of `ZENDESK_ENABLE_WRITES`, `ZENDESK_DISABLED_TOOLS`, `ZENDESK_AUDIT_LOG` or `ZENDESK_ALLOW_CUSTOM_BASE_URL`, so tenants in one process can have different settings. Without `policy` the instance uses the environment, like the MCP server. Each call runs in a scope of its own, so a call made from inside another instance's call never inherits its policy, sink or redactor, and every audit record is redacted as a whole with the instance's own key before the sink sees it. The limits (`ZENDESK_TIMEOUT_MS`, ...) are still read from the environment and apply to every gateway in the process. Per-user and per-tenant authorization is the host's job.
- **Result format.** A successful `callTool` result has `structuredContent` and one text block: a short summary, a blank line, and the same data as compact JSON, as the MCP specification recommends (many clients read only the text). The JSON is built from the redacted result, so it holds exactly `structuredContent`. An error result has only its text (a batch in which every row failed also keeps its outcome per row in `structuredContent`), and, when the upstream API answered with an HTTP error, `failure: { httpStatus, requestId? }`: the status, and the vendor's request id from a response header (`REQUEST_ID_HEADERS` in `src/errors.ts`) only when it is a hex id of 8 to 64 characters (one run of hex digits, or groups of four or more joined by single hyphens, as in a UUID) and does not hold the shape of a personal number. A host can count failures from it without reading their text. Never the response body, the vendor's error code or message.
- **Answers in a fixed form.** A tool that declares an output form (`outputSchema` in the catalog and on `gateway.tools`, JSON Schema with an object root) returns its data as `structuredContent` in exactly that form: amounts as decimal strings with exactly two decimals and an ISO 4217 currency code (or integers in minor units, named so, also for a currency with 0 or 3 decimals), dates as ISO 8601, a value the vendor did not give as `null`. A host can list the form to its clients and check each answer against it. Over MCP the server checks the answer itself before it sends `structuredContent`; one that does not fit is never refused, it goes on as text only behind a note that the call succeeded, marked as an error for the protocol only (a client with the form refuses a successful answer without `structuredContent`). A tool without a form passes the vendor's data on as before.
- **Act as a person.** A host that has verified the person a call is made for passes `actAs: { email, name? }` in the call context (`src/act-as.ts`). A handler reads it with `currentActAs()` and makes the call's changes as the person's own user in the system, found by that email (a header or a user field, as the vendor documents it). When the person has no single active user there, or the key may not act for others, the handler throws `ActAsRefusedError` and the result is an error with `actAsRefused` (`no_user`, `not_permitted`) and a fixed text: a change is never made as the key's own user instead. A malformed `actAs` refuses the call (`invalid`) before anything is sent. Whether a read also goes as the person is decided per server and written in its README. The server adds the email to no audit record, text or field of its own; data the system returns is passed on as it is. Only an absent `actAs` means no person (`null` is refused). Without `actAs` every call runs as the key's own user. In Zendesk the person must be exactly one active, unsuspended agent or administrator with that email (found with `GET /users/search`); their user id goes where Zendesk records who did something: a comment's `author_id` (replies, internal notes and a macro's reply) and a new ticket's `submitter_id`. Every call with a person, reads included, looks the person up first and is refused when there is no such user, also changes that Zendesk records under the connected user: other ticket field changes, merge comments, customers and organizations (the host's own log says who asked for them). A macro that assigns to, follows as or CCs the current user gets the person in place of the connected user Zendesk's preview fills in (`GET /users/me` gives the connected user's id); a macro that writes the current user's details into the reply (a `{{current_user...}}` placeholder) is refused for a person, because only Zendesk can fill that in, as the connected user.
- **Reading and changing as the person.** When a person is given, the server keeps the limits Zendesk puts on that person, so a shared key (or a key with more rights) cannot be used to do more than the person could in Zendesk itself. With the person's own OAuth connection Zendesk enforces the same limits; the server's checks then agree with Zendesk's. `assignee: "me"` is the person, not the connected user. A person whose `ticket_restriction` is `assigned`, `requested`, `groups` or `organization` sees and changes only those tickets: searches and counts get the matching terms (`assignee:`, `requester:`, `group:`, `organization:`; their groups and organizations from `GET /users/{id}/group_memberships` and `organization_memberships`), every ticket in an answer is checked again, a single ticket is read first and refused when it is not theirs, a batch row on someone else's ticket fails without being sent, and satisfaction ratings, which name only the ticket's agent and group, are refused for `requested` and `organization`. A person with `only_private_comments` (a light agent) may write internal notes only: a public reply, a public first message, a macro with a public reply and public merge comments are refused. For an agent with a custom role, a change reads the role (`GET /custom_roles`) and keeps to `ticket_editing`, `ticket_merge`, `ticket_comment_access`, `end_user_profile_access` (`edit-within-org`: only customers in the person's own organizations) and `organization_editing`. Anything the server cannot read or does not know (a new restriction, a restricted agent without a restriction or a custom role, more than 100 memberships, a role that cannot be read) refuses the call rather than guess, with a fixed text and nothing sent. Administrators have no limits. Without a person, every call goes as the connected user, as before.
- **Changes in batch.** A batch tool changes many independent rows in one call (`src/batch.ts`): its input is `items`, 1 to 200 rows (`MAX_BATCH_ITEMS`; a tool may set a lower limit for its API, never a higher one). Every row is checked before anything is sent (its schema, then the tool's own check, such as two rows for the same record); one bad row and nothing is sent, and the error names the row (`items[3].ticketId`). Where the API has a batch endpoint the rows go through it, split into the vendor's own chunk size; otherwise each row is its own request, at most 4 at a time (`BATCH_CONCURRENCY`). After a 401, 403 or 429 the rows not yet sent are not sent. The answer's `structuredContent` has `total`, `ok`, `failed`, `unknown` and `items`, one outcome per row by its `index`: `ok`, `failed` (certainly not carried out, with the reason: never sent, or its write request itself was refused with a 4xx other than 408) or `unknown` (a timeout, a 3xx, a 408 or a 5xx on the write, or any error from a request after the write: it may have been carried out, so check it before repeating it). A server marks the one request that writes a row with `rowWrite`; an error from any other request leaves the row `unknown`. The person to act as is resolved once, before the rows are sent. A result withheld by the key check says that the rows may have been carried out. The text says first what happened to the rows; it says that the call changed nothing only when every row failed, and only then is the result an error. The catalog marks a batch tool with `batch: { itemsField: 'items', maxItems, itemLogFields }`: `itemLogFields` names the fields of a row a host may log (ids, numbers, amounts; never free text), so a host can write one log line per row before it calls the tool and one outcome per row after it. For the host's permission check a batch is one call to one tool.
- **Tool catalog.** `zendeskToolCatalog` is a frozen list of every tool: `name` (without the `zendesk_` prefix), `title`, `description`, `riskLevel` (`read`, `write` or `destructive`), `enabledByDefault`, `inputSchema` (JSON Schema), `outputSchema` (JSON Schema, only on a tool with a fixed answer form), `batch` (only on a batch tool, see above), `functions` (the business functions it carries out, see below), `broad` (true when a tool can read more than its name says, so a host gives it only to roles that may read everything) and `upstream`, the API requests the tool may make (`access`, `method` and path template). It is generated from the same tool table as the MCP server, so it cannot drift from the registered tools. `zendeskGatewayTools` holds the same definitions without `upstream` and `broad`; `gateway.tools` lists those enabled on the instance.
- **Business functions.** Every tool says which business functions it carries out against the vendor's API: `functions` on the tool definition, in the catalog and on `gateway.tools`, with ids from the shared, versioned list in `src/functions.ts` (`supplier.create`, `supplier.bank_details`, `payment.approve`, `payment.execute`, `payment.refund`, `payment.register`, `ledger.post`, `invoice.issue`, `credit_note.issue`, `payroll.change`, `user.create`, `user.assign_role`, `user.grant_admin`). A host uses them to warn about segregation of duties, for example that one person can both create a supplier and pay it. A read tool has `functions: []`. A write tool that carries out none of them also has `[]`, with a comment saying so (all the zendesk tools do). A tool that does two names both: one that creates a supplier together with its bank details has `['supplier.create', 'supplier.bank_details']`, and one that sends an invoice and posts it has `['invoice.issue', 'ledger.post']`. An id never changes meaning: a changed function gets a new id and the old one is marked `deprecated`; the list only grows, and each change raises `FUNCTIONS_VERSION`. `zendeskServerInfo` says which version of the list the tools are labelled against (`functionsVersion`) and, when it is known, the vendor's API version (`vendorApi`, `Zendesk Support API v2` here), so a host can see when either changes. The conformance test runs `functionLabelProblems` on the catalog: a tool without `functions`, an unknown or deprecated id, or a function on a read tool fails it.

## Threat model

What this server guarantees about the API key, and what it does not. It is
the yardstick for every change that touches errors, results or audit.

**Scope.** Guarantees (a), (b) and (c) apply to the embeddable gateway
(`./gateway`), the surface a multi-tenant host uses. The standalone MCP
server, configured from the environment for one key, keeps best-effort
redaction: its errors and audit records are redacted with its key, but it is
not held to these guarantees.

**Guaranteed:**

- **(a) The key never reaches anything persisted or shared:** audit sinks and
  the audit log file, logs, error texts, export hooks or files. Errors are
  our own texts; audit records and everything a gateway instance returns are
  redacted with the instance's own key before they leave it.
- **(b) No vendor-controlled free text in errors.** An error carries our own
  fixed text, the HTTP status, numbers we parse (Retry-After), and codes from
  a fixed list we wrote down; never a response body, a vendor message or
  code, a redirect's `Location`, a type or field name from the vendor, or
  the message of an error thrown while reading a response. A failure kept
  inside an otherwise returned result is the status or a fixed text as well.
  Errors never quote the key, the configured address or a refused configuration value (a timeout names its limit in milliseconds).
- **(c) Results go only to the tenant whose key it is.** One gateway
  instance per tenant; every call runs in a scope of its own; nothing about a
  tenant is kept in process-wide state. The MCP server serves one key.

**Not guaranteed (residual risk):** a vendor that deliberately echoes the
customer's own key back in data. Results are redacted on a best-effort
basis: the exact key and its URL- and JSON-encoded forms, in strings, object
keys and the string form of numbers and booleans, are replaced by
`"‹redacted›"` before anything is serialised. Only the whole key is matched
in a result or an error text: the system's data is passed on as it came, and
a text that only shares some characters with the key is ordinary data. A key
that comes back otherwise transformed (cut short, split into pieces,
reversed, re-encoded, hashed) is not recognised. Such data reaches only the
tenant whose key it is, which already holds the key. **What leaves a gateway does not hold the key.** This is checked at
the sink, not inferred from our texts: every output is checked in its final
form, and one that fails the check is replaced by a fixed fallback. A tool
result as a whole (outer fields such as `isError` included) must not hold
the whole key in any of its forms; the tool list, audit records, stderr
lines and construction errors must not hold a piece of 6 characters of the
key (or of one of its encoded forms). Pieces are looked for only there,
never in what goes back to the caller (`SecretRedactor.forRecords`), and a
value derived from a secret and something public (base64 of `id:secret`,
say) is added with `addDerived`, so it is only ever matched whole. A result becomes a fixed
"withheld" error, an audit record or line becomes a fixed one, and a
construction error becomes the fixed refusal. Every error a gateway throws is a fresh error in final form: no `cause`, a `stack` of only `name: message` (no frames, paths or function names), and name, message and stack masked against the secret. The fallbacks are a small,
closed set (`src/fallbacks.ts`), and a key that shares a piece with any of
them, or with the tool list, is refused when the gateway is created.

**Key admission.** Every key is a secret the vendor issues. A gateway
accepts only printable ASCII (0x21-0x7E) of at least 16 characters, checked
before anything is built from the key. As a cheap first filter it also
refuses a key that shares a piece of 6 characters with a string literal in
`src/` (`src/fixed-corpus.generated.ts`, kept up to date by a test). The
refusal is a fixed text that never repeats the key. The standalone MCP server applies the same redaction to errors
and audit records on a best-effort basis; its successful results are passed
on as the API returned them.

## Security model

- **One shared identity.** Every caller acts with the rights of the configured API key. Give it the least rights that work and rotate it regularly.
- **Per-user authorization belongs in front of the server.** The server checks a single bearer token and does not know the end user. For multi-user use, run it behind an identity-aware gateway that decides which users may call which tools, holds the bearer token, and is the only network path to the server. Hosts can also embed the tools through the `./gateway` module export and pass the caller identity into the audit log.
- **Tool access is not data access.** A gateway controls who may call which tool; every permitted caller still sees everything the API key can see. To separate data, run several instances with different keys.
- **Writes are off by default.** Tools that change or merge records are annotated as destructive, and tools that only add (a ticket, a reply, a customer) as non-destructive writes, so clients can ask for confirmation. Read-only tools get a client that refuses non-GET requests. When `ZENDESK_AUDIT_LOG` is set, a write tool does not run unless its start record is written; without it there is no audit record.
- **No answers are kept.** What the API answers is passed on to the caller and never stored or cached, not even briefly in memory: every call asks the API again. Rate limits are handled by retrying within a budget, not by reusing an earlier answer. The conformance test (`test/conformance.test.ts`) flags a cache in `src/`.
- **Upstream content is untrusted input.** Data returned by the API may be written by anyone with access to it. Tool results label it as data; clients that combine this server with other tools should treat it accordingly.
- **The API key stays on the API origin.** Redirects are never followed, the base URL must use `https`, and error messages and audit records are redacted (by each instance, with that instance's key) and size-capped. See the threat model above for what is and is not guaranteed.
- **The HTTP transport fails closed.** It refuses to start on a non-loopback address or with any origin allowed unless a token is set, compares tokens in constant time, throttles failed authentication per client address, checks `Origin` and `Host` (DNS rebinding), and caps request bodies.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Development

```bash
npm run dev          # stdio transport
npm run dev:http     # HTTP transport on 127.0.0.1:3000
npm run typecheck
npm test
npm run build
```

`test/conformance.test.ts` checks the baseline shared by all servers built from this template: license, Node versions, strict type checking, CI steps and pinned actions, Dependabot, README sections, changelog, no answer cache, and a title, risk level and input schema for every tool in the catalog. It is the same file in every server; change it in the template, never in a server.

Project layout:

| Path | Contents |
|---|---|
| `src/tools/zendesk.ts` | Shared tool table (MCP and gateway), policy and audit wrapper. |
| `src/zendesk/` | Upstream client, API calls, policy, audit, tool annotations. |
| `src/transports/` | stdio and HTTP entry points; HTTP auth, origin and host checks. |
| `src/gateway.ts` | Embeddable entry point (`./gateway` export). |
| `src/config-env.ts` | Validated environment readers. |

## Releasing

1. Bump the version in `package.json`, `server.json` (`version`) and `src/version.ts`; tests and CI check that they agree. Update `CHANGELOG.md`. Merge.
2. Tag the merged commit and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`. Every version gets its tag, also one that is only used embedded, so each published or vendored package can be traced to its commit.
3. `release.yml` tests and packs the tarball and attaches it to a GitHub release for the tag; `publish.yml` pushes the `vX.Y.Z` image. Publishing to npm and the MCP Registry is off until the package is on npm; the header of `.github/workflows/release.yml` says how to turn it on.

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them.
