# Tools

Every tool the server offers. The write tools run only with `ZENDESK_ENABLE_WRITES=true` (or `policy.enableWrites` in the gateway); see [configuration.md](configuration.md#access-control).

- Read-only by default; writes are opt-in per instance.
- One set of upstream credentials per server instance; the server does no per-user authorization itself (see [Security model](security.md#security-model)).
- Two transports: stdio for local clients, stateless streamable HTTP for containers and gateways.
- Embeddable: the `./gateway` export exposes the same tools, validation, policy and audit to a host application.

## All tools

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
