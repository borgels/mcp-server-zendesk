# Changelog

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
