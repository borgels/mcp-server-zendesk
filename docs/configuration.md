# Configuration

How the server connects to Zendesk, and every setting it reads.

## Credentials

Requires Node.js 22 or later and your Zendesk subdomain (`acme` for `acme.zendesk.com`), plus one of:

- an **OAuth access token**: set `ZENDESK_API_KEY` to it and leave `ZENDESK_EMAIL` unset; or
- an **API token** (Admin Center > Apps and integrations > APIs > Zendesk API): set `ZENDESK_API_KEY` to the token and `ZENDESK_EMAIL` to the email of the agent or admin it belongs to. Zendesk is retiring API tokens (they stop working on 30 April 2027); prefer OAuth.

Changes are off until `ZENDESK_ENABLE_WRITES=true`.

## Environment variables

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

## Docker and HTTP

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
