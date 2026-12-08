# Security

How the server protects the credentials and the data it reads, and where the responsibility of the client or host begins. Report vulnerabilities as described in [SECURITY.md](../SECURITY.md).

## Security model

- **One shared identity.** Every caller acts with the rights of the configured API key. Give it the least rights that work and rotate it regularly.
- **Per-user authorization belongs in front of the server.** The server checks a single bearer token and does not know the end user. For multi-user use, run it behind an identity-aware gateway that decides which users may call which tools, holds the bearer token, and is the only network path to the server. Hosts can also embed the tools through the `./gateway` module export and pass the caller identity into the audit log.
- **Tool access is not data access.** A gateway controls who may call which tool; every permitted caller still sees everything the API key can see. To separate data, run several instances with different keys.
- **Writes are off by default.** Tools that change or merge records are annotated as destructive, and tools that only add (a ticket, a reply, a customer) as non-destructive writes, so clients can ask for confirmation. Read-only tools get a client that refuses non-GET requests. When `ZENDESK_AUDIT_LOG` is set, a write tool does not run unless its start record is written; without it there is no audit record.
- **No answers are kept.** What the API answers is passed on to the caller and never stored or cached, not even briefly in memory: every call asks the API again. Rate limits are handled by retrying within a budget, not by reusing an earlier answer. The conformance test (`test/conformance.test.ts`) flags a cache in `src/`.
- **Upstream content is untrusted input.** Data returned by the API may be written by anyone with access to it. Tool results label it as data; clients that combine this server with other tools should treat it accordingly.
- **The API key stays on the API origin.** Redirects are never followed, the base URL must use `https`, and error messages and audit records are redacted (by each instance, with that instance's key) and size-capped. See the threat model below for what is and is not guaranteed.
- **The HTTP transport fails closed.** It refuses to start on a non-loopback address or with any origin allowed unless a token is set, compares tokens in constant time, throttles failed authentication per client address, checks `Origin` and `Host` (DNS rebinding), and caps request bodies.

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
