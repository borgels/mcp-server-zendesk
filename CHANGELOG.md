# Changelog

## Unreleased

- The package is not on npm: README and server.json no longer offer `npx`; install from the tarball on the GitHub
  release. `release.yml` attaches the tarball to a release for the tag and skips npm and the MCP Registry until the
  repository variable `NPM_PUBLISH` is `true`.
- README quick start shows `ZENDESK_EMAIL` with an API token, and that changes
  need `ZENDESK_ENABLE_WRITES=true`.
- Reading and changing as the person (`actAs`): `assignee: "me"` is the person,
  and the server keeps the limits Zendesk puts on them. A person with a ticket
  restriction (`assigned`, `requested`, `groups`, `organization`) sees and
  changes only those tickets, in searches, counts, views, single tickets,
  metrics, macro previews, a user's or organization's tickets, ratings and
  every change. A person who may only write internal notes cannot send a
  public reply. An agent's custom role is kept for ticket editing, merging,
  public comments, customer profiles and organizations. Anything unknown or
  unreadable refuses the call with a fixed text, and nothing is sent.
- Guards against a model led by text in a ticket or an email. A new ticket's
  first message is an internal note unless `public: true`. Emailing someone
  not yet on the ticket (a public first message to a requester, a new
  requester) needs `newRecipient: true`. A customer's organization and an
  organization's email domains need `allowAccessChange: true`. Merging tickets
  from different requesters needs `allowDifferentRequesters: true`. A macro's
  reply is internal unless the macro makes it public, and the preview says the
  same. `update_tickets` changes the status of at most 25 tickets per call.
  The audit records `public`, `status`, `assigneeId`, `requesterId`, the
  explicit yes fields and which access fields a change sets (a requester's
  email only as a hash). `zendesk_reply_ticket` is annotated destructive: a
  public reply cannot be taken back.
- A connection shared by several instances: the gateway takes
  `currentRefreshToken` (read before every renewal, so an instance renews with
  the newest refresh token, and tried once more when Zendesk refused the old
  one and the host holds a newer one) and `renewalLock` (runs each renewal
  under the host's own lock for the connection).
- Five overviews for everyday work, each in a fixed form: `zendesk_sla_risk`
  (tickets past or near an SLA target, per group and agent),
  `zendesk_reply_times` (first reply and resolution times per group for a
  period, no figures per person), `zendesk_count_tickets` (counts by status,
  group, agent, tag, organization, priority or channel), `zendesk_agent_workload`
  (unsolved tickets per agent) and `zendesk_customer_history` (a customer's or
  organization's tickets over time). They use search count, search export
  and show_many, read at most 2,000 tickets and say when they did not read all.
- Escalate in one call: `zendesk_update_ticket` takes `note` (an internal note
  in the same change, written as the person) and `addCcs`, `removeCcs`,
  `addFollowers` and `removeFollowers` (user ids or emails);
  `zendesk_create_ticket` takes `ccs`. A new CC needs `newRecipient: true`.
  Ticket summaries now have `ccIds` and `followerIds`.
- Attachments: `zendesk_get_ticket` gives each attachment's `contentUrl`;
  `zendesk_show_attachment` shows an image as an image and a text file as
  text (size limits; Zendesk's own hosts only; the credentials never follow a
  redirect to the file host; a file that holds the key is not shown).
  `zendesk_reply_ticket` and `zendesk_create_ticket` take `attachments`
  (uploaded with `POST /uploads`). Gateway results carry `shown` for the host
  to add after `content`, with image data passed on unchanged.
- `zendesk_get_help_center_article`: the whole text of an article.
- Lists past the first 100: `zendesk_list_macros`, `zendesk_list_views` and
  `zendesk_list_ticket_fields` read every page (up to 1,000) and say
  `complete`. New: `zendesk_list_tags`, `zendesk_ticket_history` (a ticket's
  audits) and `zendesk_list_custom_statuses`; `zendesk_update_ticket` and
  `zendesk_update_tickets` take `customStatusId`.
- A macro that assigns to, follows as or CCs the current user can be applied
  and previewed for a person: the person takes the connected user's place.
  One that writes the current user's details into the reply is still refused.

## 0.2.0

- The gateway can renew its own OAuth access token: pass `clientId`,
  `clientSecret` and `refreshToken` (optionally `accessToken` and
  `onRefreshToken`) instead of `apiKey`. The token is fetched from
  `https://{subdomain}.zendesk.com/oauth/tokens` before the first call, within
  60 seconds of expiring and once after a 401 (the request is then sent once
  more). Zendesk's new refresh token is handed to `onRefreshToken` and awaited
  before the new access token is used; if it throws, nothing is sent. One
  renewal at a time per instance. With OAuth the address must be on
  `zendesk.com` (or loopback), even when custom base URLs are allowed. All of these secrets are redacted like
  `apiKey`, and a refused renewal says that the connection must be renewed,
  without Zendesk's text.

## 0.1.0

First release.

- 29 tools for Zendesk Support: searching and reading tickets with their
  conversation, a queue overview, views with counts, ticket metrics,
  satisfaction ratings, customers, organizations, groups, macros, ticket
  fields, Help Center search and job status; and changes: create a ticket,
  reply publicly or as an internal note, update one ticket or up to 100 in one
  call, apply a macro, merge tickets, create and change customers (end users
  only), and create and change organizations (one or up to 100 in one call).
- Fixed answer forms (`outputSchema`) for ticket lists, the queue overview,
  views, satisfaction ratings, users and organizations.
- OAuth access token (Bearer) or API token with the user's email (Basic).
  The address is built from the subdomain and pinned to `zendesk.com`.
- Embeddable gateway (`./gateway`) with `subdomain` or `baseUrl`, and
  `actAs`: a change is made in the person's own Zendesk user (a comment's
  author, a new ticket's submitter) or refused.
- No tool deletes anything.
