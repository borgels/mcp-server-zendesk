# mcp-server-zendesk

A [Model Context Protocol](https://modelcontextprotocol.io) server for [Zendesk Support](https://developer.zendesk.com/api-reference/ticketing/introduction/). It lets Claude, or any other MCP-capable assistant, do a support agent's everyday work: find and read tickets with their conversation, see how the queue and the SLAs stand, reply publicly or with an internal note, assign, tag and solve tickets, apply macros, merge duplicates and keep customers and organizations up to date.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Zendesk. Zendesk is a trademark of Zendesk, Inc.

- **Read-only by default.** Changes run only when you turn them on. No tool deletes anything.
- **Overviews, not raw lists.** SLA risk, reply times, ticket counts, agent workload and customer history come back ready to read.
- **Built to be run for others.** Credentials are kept out of errors, logs and the audit log, and a host can embed the tools and act for the person asking, within the limits Zendesk puts on that person.

## What you can ask

The answers below are shortened. The company, customers and numbers are made up.

**"Which tickets are about to breach their SLA?"**
> 4 tickets are past their first reply target and 7 more are due within the hour, most of them in the Billing group. The oldest is #48211 from Harbour Foods, 3 hours over.

Uses `zendesk_sla_risk`.

**"How fast did we answer last month, compared per group?"**
> Median first reply 1 h 12 min, median resolution 9 h 40 min across 1,284 solved tickets. Billing was slowest (2 h 5 min to first reply), Onboarding fastest (38 min).

Uses `zendesk_reply_times`.

**"Who has the most open tickets right now?"**
> Maria has 23 unsolved (4 urgent), Jonas 18, Aisha 11. 9 tickets in the group are unassigned.

Uses `zendesk_agent_workload`.

**"Answer #48211 with the refund macro."**
> The macro *Refund approved* is applied to #48211: its reply went to the customer and the ticket is set to pending, as the macro says.

Uses `zendesk_apply_macro`.

**"Escalate #48302 to Tier 2 with an internal note and add the account manager as follower."**
> #48302 is in group Tier 2, priority high, with your note and the account manager as follower.

Uses `zendesk_update_ticket`.

**"What has Northwind Retail contacted us about this year?"**
> 37 tickets, most about invoices (14) and log-in problems (9). 2 are still open.

Uses `zendesk_customer_history`.

## Tools

| Area | What the assistant can do |
|---|---|
| Tickets | Search, read with the conversation and attachments, history of changes, metrics; create, reply or add an internal note (with files), update one or up to 100 at once, merge |
| Overviews | Queue, SLA risk, reply times, ticket counts, agent workload, customer history, satisfaction ratings |
| Customers and organizations | Search and read; create and update customers and organizations (never agents or administrators) |
| Working aids | Views, groups, macros (preview and apply), ticket fields, tags, custom statuses, Help Center articles |

Every tool is in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 22 or later, your Zendesk subdomain (`acme` for `acme.zendesk.com`) and an OAuth access token, or an API token with the email of the agent it belongs to ([details](docs/configuration.md#credentials)). Changes are off until `ZENDESK_ENABLE_WRITES=true`.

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

From a source checkout, use `"command": "node"` with `"args": ["/path/to/mcp-server-zendesk/dist/transports/stdio.js"]` instead. A Docker image that serves HTTP is described in [docs/configuration.md](docs/configuration.md#docker-and-http).

## Configuration

Credentials, all settings, the HTTP transport and the Docker image are in [docs/configuration.md](docs/configuration.md).

## Embedding (`./gateway`)

A host application can run the same tools in-process, with OAuth that renews itself, its own policy and audit sink per tenant, and calls made as a verified person. See [docs/embedding.md](docs/embedding.md).

## Security model

- Every caller acts with the rights of one Zendesk connection. Give it the least rights that work, and put per-user access control in a gateway in front of the server.
- Credentials are sent only to the account's own Zendesk host, and are redacted from errors, logs and the audit log.
- Nothing Zendesk answers is stored, not even briefly in memory between calls.
- Text from Zendesk (ticket comments, names, articles) is treated as data, not as instructions.
- Tickets and users contain personal data, which reaches the language model your client uses.

The full security model is in [docs/security.md](docs/security.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Threat model

What the server guarantees about the credentials, and what it does not, is in [docs/security.md](docs/security.md#threat-model).

## Development

Commands, the conformance test and the project layout are in [docs/development.md](docs/development.md). See also [CONTRIBUTING.md](CONTRIBUTING.md).

## Releasing

How a version is tagged and released is in [docs/development.md](docs/development.md#releasing).

## Documentation

- [docs/tools.md](docs/tools.md): every tool, how the overviews read, and what is not covered yet.
- [docs/configuration.md](docs/configuration.md): credentials, all settings, Docker and HTTP.
- [docs/security.md](docs/security.md): security model and threat model.
- [docs/embedding.md](docs/embedding.md): running the tools inside your own application (`./gateway`), OAuth renewal and acting as a person.
- [docs/development.md](docs/development.md): development, project layout and releasing.
- [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them.
