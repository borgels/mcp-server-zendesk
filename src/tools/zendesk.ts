import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import {
  APPEND_TOOL_ANNOTATIONS,
  READ_TOOL_ANNOTATIONS,
  UNTRUSTED_CONTENT_NOTE,
  UNTRUSTED_RESULT_NOTE,
  WRITE_TOOL_ANNOTATIONS,
} from '../zendesk/annotations.js';
import { assertAuditLogWritable, auditTarget, newRequestId, writeAuditEvent } from '../zendesk/audit.js';
import { readOnlyClient, type UpstreamClient } from '../zendesk/client.js';
import type { ActAs } from '../act-as.js';
import { formatUnknownError, type SecretRedactor } from '../errors.js';
import { PERSON_READ_LOOKUPS, PERSON_WRITE_LOOKUPS } from '../zendesk/acting.js';
import {
  idSchema,
  organizationSummaryShape,
  queueOverviewShape,
  ratingListShape,
  ticketListShape,
  userSummaryShape,
  viewListShape,
} from '../zendesk/form.js';
import {
  accessChangeSchema,
  CREATE_ORGANIZATIONS_MAX,
  createOrganization,
  createOrganizations,
  createUser,
  customValuesSchema,
  getOrganization,
  getUser,
  listGroups,
  organizationFieldsShape,
  searchHelpCenter,
  searchOrganizations,
  searchUsers,
  updateOrganization,
  updateUser,
  userFieldsShape,
  whoami,
} from '../zendesk/people.js';
import {
  applyMacro,
  createTicket,
  createTicketShape,
  getJobStatus,
  getTicket,
  getTicketMetrics,
  listMacros,
  listTicketFields,
  listViews,
  mergeTickets,
  previewMacro,
  queueOverview,
  replyTicket,
  replyTicketShape,
  satisfactionRatings,
  searchTickets,
  searchTicketsShape,
  ticketChangeRow,
  UPDATE_TICKETS_MAX,
  UPDATE_TICKETS_STATUS_MAX,
  updateTicket,
  updateTicketShape,
  updateTickets,
  viewTickets,
} from '../zendesk/tickets.js';
import {
  agentWorkload,
  agentWorkloadOutputShape,
  agentWorkloadShape,
  countTickets,
  countTicketsOutputShape,
  countTicketsShape,
  customerHistory,
  customerHistoryOutputShape,
  customerHistoryShape,
  INSIGHT_TICKET_LIMIT,
  replyTimes,
  replyTimesOutputShape,
  replyTimesShape,
  SEARCH_COUNT,
  SEARCH_EXPORT,
  SHOW_MANY_TICKETS,
  slaRisk,
  slaRiskOutputShape,
  slaRiskShape,
} from '../zendesk/insights.js';
import {
  getArticleShape,
  getHelpCenterArticle,
  shownContentOf,
  showAttachment,
  showAttachmentShape,
  UPLOADS,
} from '../zendesk/attachments.js';
import {
  listCustomStatuses,
  listCustomStatusesOutputShape,
  listTags,
  listTagsOutputShape,
  listTagsShape,
  ticketHistory,
  ticketHistoryOutputShape,
  ticketHistoryShape,
} from '../zendesk/lists.js';
import type { FunctionId } from '../functions.js';
import { batchChangedNothing, batchItems, batchOutputShape, batchSummary, type BatchOutcome } from '../batch.js';
import { checkInputPolicy, checkToolPolicy, isToolDisabled, redactInScope, runInCallScope, validatePolicyConfig } from '../zendesk/policy.js';

type ToolAnnotations = typeof READ_TOOL_ANNOTATIONS | typeof WRITE_TOOL_ANNOTATIONS | typeof APPEND_TOOL_ANNOTATIONS;

/**
 * One upstream request a tool may make: `read` or `write`, the HTTP method
 * and the path template relative to the base URL (`{name}` marks a
 * caller-supplied segment). Published in the gateway tool catalog so a host
 * can see what each tool touches; keep it in step with the handler.
 */
export interface UpstreamOperation {
  access: 'read' | 'write';
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
}

/** A client that carries the redactor of its instance (ZendeskClient does). */
export interface RedactingClient extends UpstreamClient {
  readonly redactor: SecretRedactor;
}

/**
 * One definition per tool, shared by the MCP server and the gateway entry
 * point: same input schema, same handler, same policy and audit path.
 */
export interface ToolDefinition<S extends z.ZodRawShape = z.ZodRawShape> {
  /** MCP tool name (`zendesk_*`). The gateway exposes it without the prefix. */
  name: string;
  title: string;
  description: string;
  inputShape: S;
  /** Strict object built from inputShape: unknown arguments are rejected. */
  inputSchema: z.ZodObject;
  /**
   * The fixed form of the tool's answer (MCP outputSchema), when it has one: the handler maps the vendor's response
   * into exactly this shape (docs/NEW-SERVER.md has the conventions for amounts and dates). Declared on the MCP
   * server's tool and in the gateway catalog; an answer that does not fit is never refused, it goes on as text only
   * (mcpToolResult). Leave it out for a tool that passes the vendor's data on as it is.
   */
  outputShape?: z.ZodRawShape;
  /** Strict object built from outputShape. */
  outputSchema?: z.ZodObject;
  annotations: ToolAnnotations;
  /** Whether the result carries upstream content (vs. server metadata). */
  returnsUpstreamContent: boolean;
  /** Short human-readable summary used by the gateway result text. */
  summary: string;
  /** Every upstream request the handler may make. */
  upstream: readonly UpstreamOperation[];
  /**
   * True when the tool can read more than its name says: anything in the
   * system, chosen by the input (a generic get-by-path, a raw query).
   * Published as `broad` in the gateway catalog, so a host that grants tools
   * per role gives it only to roles that may read everything. Default false.
   */
  broad?: boolean;
  /**
   * A batch tool (src/batch.ts): its input has `items` with 1 to `maxItems` rows, and its answer one outcome per row.
   * `itemLogFields` names the fields of a row that a host may log per row before the call (ids and numbers, never
   * free text). Published as `batch` in the gateway catalog.
   */
  batch?: { maxItems: number; itemLogFields: readonly string[] };
  /**
   * The business functions the tool carries out against the vendor's API (src/functions.ts), published as `functions`
   * in the gateway catalog so a host can warn about segregation of duties. A read tool has `[]`. A write tool that
   * carries out none of them also has `[]`, with a comment saying so. A tool that does two (creates a supplier and sets
   * its bank details) names both.
   */
  functions: readonly FunctionId[];
  /**
   * Read-only tools (readOnlyHint) receive a client view that refuses
   * non-GET requests, so a mis-annotated tool cannot write.
   */
  handler: (client: UpstreamClient, input: z.infer<z.ZodObject<S>>) => Promise<unknown>;
}

function defineTool<S extends z.ZodRawShape>(definition: Omit<ToolDefinition<S>, 'inputSchema' | 'outputSchema'>): ToolDefinition {
  const description = definition.returnsUpstreamContent
    ? `${definition.description} ${UNTRUSTED_CONTENT_NOTE}`
    : definition.description;
  return {
    ...definition,
    description,
    inputSchema: z.strictObject(definition.inputShape),
    ...(definition.outputShape ? { outputSchema: z.strictObject(definition.outputShape) } : {}),
  } as unknown as ToolDefinition;
}

const pageSchema = z.number().int().min(1).max(100).optional().describe('Page, from 1 (default 1).');
const perPageSchema = z.number().int().min(1).max(100).optional().describe('Results per page, 1-100 (default 25).');
const optional = <T extends Record<string, z.ZodType>>(shape: T) =>
  Object.fromEntries(Object.entries(shape).map(([key, schema]) => [key, schema.optional()])) as { [K in keyof T]: z.ZodOptional<T[K]> };

const TICKET_CHANGE = { access: 'write', method: 'PUT', path: '/tickets/{ticketId}' } as const;
/** Read before a call for a person who sees only some tickets, to check they may see this one. */
const TICKET_READ = { access: 'read', method: 'GET', path: '/tickets/{ticketId}' } as const;

export const ZENDESK_TOOLS: ToolDefinition[] = [
  // -------------------------------------------------------------------------------------------- reading
  defineTool({
    name: 'zendesk_whoami',
    title: 'Who am I (Zendesk)',
    description: 'The Zendesk user the connection runs as: id, name, email, role, language and time zone. Use it to check the connection.',
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the connected user.',
    upstream: [{ access: 'read', method: 'GET', path: '/users/me' }],
    functions: [],
    handler: async client => whoami(client),
  }),
  defineTool({
    name: 'zendesk_search_tickets',
    title: 'Search Tickets (Zendesk)',
    description:
      'Find tickets by status, assignee, group, requester, organization, priority, type, tags, dates and free text. Answers one page of tickets in a fixed form, newest change first. For "my open tickets" use assignee "me" and status ["new","open"].',
    inputShape: searchTicketsShape,
    outputShape: ticketListShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Searched tickets.',
    upstream: [...PERSON_READ_LOOKUPS, { access: 'read', method: 'GET', path: '/search' }],
    functions: [],
    handler: async (client, input) => searchTickets(client, input),
  }),
  defineTool({
    name: 'zendesk_get_ticket',
    title: 'Get Ticket (Zendesk)',
    description:
      'Fetch one ticket by id, optionally with its conversation: the comments (public replies and internal notes) with their authors. A failed read of the comments is reported in the result.',
    inputShape: {
      ticketId: idSchema.describe('Ticket id.'),
      includeComments: z.boolean().optional().describe('Also read the conversation (up to 100 comments).'),
      commentOrder: z.enum(['asc', 'desc']).optional().describe('asc: oldest first (default); desc: newest first.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched ticket.',
    upstream: [
      ...PERSON_READ_LOOKUPS,
      { access: 'read', method: 'GET', path: '/tickets/{ticketId}' },
      { access: 'read', method: 'GET', path: '/tickets/{ticketId}/comments' },
    ],
    functions: [],
    handler: async (client, input) => getTicket(client, input),
  }),
  defineTool({
    name: 'zendesk_get_ticket_metrics',
    title: 'Get Ticket Metrics (Zendesk)',
    description: 'Times for one ticket: first reply, resolution, waiting time, reopens and replies, in calendar and business minutes.',
    inputShape: { ticketId: idSchema.describe('Ticket id.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched ticket metrics.',
    upstream: [...PERSON_READ_LOOKUPS, TICKET_READ, { access: 'read', method: 'GET', path: '/tickets/{ticketId}/metrics' }],
    functions: [],
    handler: async (client, input) => getTicketMetrics(client, input),
  }),
  defineTool({
    name: 'zendesk_queue_overview',
    title: 'Queue Overview (Zendesk)',
    description:
      'How the queue stands, for the whole account or one group: new, open, pending, on hold, unassigned and urgent or high tickets, and how many were created and solved in the last 7 days. A count Zendesk could not give is null.',
    inputShape: { groupId: idSchema.optional().describe('Only this group.') },
    outputShape: queueOverviewShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Counted the queue.',
    upstream: [...PERSON_READ_LOOKUPS, { access: 'read', method: 'GET', path: '/search/count' }],
    functions: [],
    handler: async (client, input) => queueOverview(client, input),
  }),
  defineTool({
    name: 'zendesk_sla_risk',
    title: 'SLA Risk (Zendesk)',
    description: `Unsolved tickets that have passed, or will soon pass, an SLA target (first reply, next reply, resolution), counted per group and per agent, with the most urgent tickets listed. For the daily check of what must be answered first. Reads up to ${INSIGHT_TICKET_LIMIT} unsolved tickets; complete is false when there were more.`,
    inputShape: slaRiskShape,
    outputShape: slaRiskOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Checked SLA targets.',
    upstream: [...PERSON_READ_LOOKUPS, SEARCH_EXPORT, SHOW_MANY_TICKETS],
    functions: [],
    handler: async (client, input) => slaRisk(client, input),
  }),
  defineTool({
    name: 'zendesk_reply_times',
    title: 'Reply Times (Zendesk)',
    description: `First reply and full resolution times (median, average, 90th percentile, in calendar and business minutes) and reopened tickets for the tickets solved in a period, in total and per group. No figures per person. Reads up to ${INSIGHT_TICKET_LIMIT} solved tickets; complete is false when there were more.`,
    inputShape: replyTimesShape,
    outputShape: replyTimesOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Measured reply times.',
    upstream: [...PERSON_READ_LOOKUPS, SEARCH_EXPORT, SHOW_MANY_TICKETS],
    functions: [],
    handler: async (client, input) => replyTimes(client, input),
  }),
  defineTool({
    name: 'zendesk_count_tickets',
    title: 'Count Tickets (Zendesk)',
    description: `How many tickets were created, updated or solved in a period, grouped by status, group, agent, tag, organization, priority or channel, optionally within one group or some statuses. By status the counts are exact; otherwise up to ${INSIGHT_TICKET_LIMIT} tickets are counted, with Zendesk's total beside them.`,
    inputShape: countTicketsShape,
    outputShape: countTicketsOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Counted tickets.',
    upstream: [...PERSON_READ_LOOKUPS, SEARCH_COUNT, SEARCH_EXPORT],
    functions: [],
    handler: async (client, input) => countTickets(client, input),
  }),
  defineTool({
    name: 'zendesk_agent_workload',
    title: 'Agent Workload (Zendesk)',
    description: `Unsolved tickets per agent (new, open, pending, on hold, urgent or high, and the longest wait since an update), for one group or the whole account, plus the unassigned ones. For spreading the work. Reads up to ${INSIGHT_TICKET_LIMIT} unsolved tickets.`,
    inputShape: agentWorkloadShape,
    outputShape: agentWorkloadOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Counted the workload per agent.',
    upstream: [
      ...PERSON_READ_LOOKUPS,
      SEARCH_EXPORT,
      { access: 'read', method: 'GET', path: '/groups/{groupId}/users' },
      { access: 'read', method: 'GET', path: '/users/show_many' },
    ],
    functions: [],
    handler: async (client, input) => agentWorkload(client, input),
  }),
  defineTool({
    name: 'zendesk_customer_history',
    title: 'Customer History (Zendesk)',
    description: `A customer's or an organization's tickets over time: per status, created and solved per month, the most used tags and the 20 most recent tickets. For a customer call or an account review. Default the last 12 months; reads up to ${INSIGHT_TICKET_LIMIT} tickets.`,
    inputShape: customerHistoryShape,
    outputShape: customerHistoryOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: "Read the customer's history.",
    upstream: [...PERSON_READ_LOOKUPS, SEARCH_EXPORT],
    functions: [],
    handler: async (client, input) => customerHistory(client, input),
  }),
  defineTool({
    name: 'zendesk_list_views',
    title: 'List Views (Zendesk)',
    description: "The views the connected user can use (shared and personal), optionally with the number of tickets in each.",
    inputShape: { includeCounts: z.boolean().optional().describe('Also count the tickets in each view.') },
    outputShape: viewListShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed views.',
    upstream: [
      { access: 'read', method: 'GET', path: '/views/active' },
      { access: 'read', method: 'GET', path: '/views/count_many' },
    ],
    functions: [],
    handler: async (client, input) => listViews(client, input),
  }),
  defineTool({
    name: 'zendesk_view_tickets',
    title: 'View Tickets (Zendesk)',
    description: 'The tickets in one view, as the view sorts them, one page at a time.',
    inputShape: {
      viewId: idSchema.describe('View id (zendesk_list_views).'),
      page: pageSchema,
      perPage: perPageSchema,
      sortBy: z.enum(['created_at', 'updated_at', 'priority', 'status', 'subject']).optional().describe("Override the view's sort."),
      sortOrder: z.enum(['asc', 'desc']).optional(),
    },
    outputShape: ticketListShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the tickets in the view.',
    upstream: [...PERSON_READ_LOOKUPS, { access: 'read', method: 'GET', path: '/views/{viewId}/tickets' }],
    functions: [],
    handler: async (client, input) => viewTickets(client, input),
  }),
  defineTool({
    name: 'zendesk_list_satisfaction_ratings',
    title: 'List Satisfaction Ratings (Zendesk)',
    description: "Customers' satisfaction ratings, newest first, optionally only good or bad ones and within a period.",
    inputShape: {
      score: z.enum(['good', 'bad', 'good_with_comment', 'bad_with_comment', 'offered', 'unoffered', 'received']).optional(),
      since: z.iso.date().optional().describe('From this day (YYYY-MM-DD).'),
      until: z.iso.date().optional().describe('To and including this day (YYYY-MM-DD).'),
      page: pageSchema,
      perPage: perPageSchema,
    },
    outputShape: ratingListShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed satisfaction ratings.',
    upstream: [...PERSON_READ_LOOKUPS, { access: 'read', method: 'GET', path: '/satisfaction_ratings' }],
    functions: [],
    handler: async (client, input) => satisfactionRatings(client, input),
  }),
  defineTool({
    name: 'zendesk_search_users',
    title: 'Search Users (Zendesk)',
    description: 'Find customers and agents by name, email, phone or other details. Answers one page in a fixed form.',
    inputShape: {
      query: z.string().trim().min(1).max(500).describe('Name, email, phone or Zendesk search syntax.'),
      role: z.enum(['end-user', 'agent', 'admin']).optional().describe('Only this role (end-user is a customer).'),
      page: pageSchema,
      perPage: perPageSchema,
    },
    outputShape: {
      users: z.array(z.strictObject(userSummaryShape)).describe('The users on this page.'),
      nextPage: z.number().nullable().describe('The page to ask for next; null when this is the last page.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Searched users.',
    upstream: [{ access: 'read', method: 'GET', path: '/users/search' }],
    functions: [],
    handler: async (client, input) => searchUsers(client, input),
  }),
  defineTool({
    name: 'zendesk_get_user',
    title: 'Get User (Zendesk)',
    description: "Fetch one user (customer or agent), optionally with the 25 tickets they requested most recently.",
    inputShape: {
      userId: idSchema.describe('User id.'),
      includeTickets: z.boolean().optional().describe("Also list the user's most recent requested tickets."),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched user.',
    upstream: [
      ...PERSON_READ_LOOKUPS,
      { access: 'read', method: 'GET', path: '/users/{userId}' },
      { access: 'read', method: 'GET', path: '/users/{userId}/tickets/requested' },
    ],
    functions: [],
    handler: async (client, input) => getUser(client, input),
  }),
  defineTool({
    name: 'zendesk_search_organizations',
    title: 'Search Organizations (Zendesk)',
    description: 'Find customer organizations by the start of their name, or list them all when no name is given.',
    inputShape: {
      name: z.string().trim().min(2).max(200).optional().describe('The start of the name (at least 2 characters).'),
      page: pageSchema,
    },
    outputShape: {
      organizations: z.array(z.strictObject(organizationSummaryShape)).describe('The organizations on this page.'),
      nextPage: z.number().nullable().describe('The page to ask for next; null when this is the last page.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Searched organizations.',
    upstream: [
      { access: 'read', method: 'GET', path: '/organizations/autocomplete' },
      { access: 'read', method: 'GET', path: '/organizations' },
    ],
    functions: [],
    handler: async (client, input) => searchOrganizations(client, input),
  }),
  defineTool({
    name: 'zendesk_get_organization',
    title: 'Get Organization (Zendesk)',
    description: "Fetch one organization, optionally with its 25 most recently updated tickets.",
    inputShape: {
      organizationId: idSchema.describe('Organization id.'),
      includeTickets: z.boolean().optional().describe("Also list the organization's most recent tickets."),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched organization.',
    upstream: [
      ...PERSON_READ_LOOKUPS,
      { access: 'read', method: 'GET', path: '/organizations/{organizationId}' },
      { access: 'read', method: 'GET', path: '/organizations/{organizationId}/tickets' },
    ],
    functions: [],
    handler: async (client, input) => getOrganization(client, input),
  }),
  defineTool({
    name: 'zendesk_list_groups',
    title: 'List Groups (Zendesk)',
    description: 'The groups tickets can be assigned to, or, with a group id, the agents in that group.',
    inputShape: { groupId: idSchema.optional().describe('List the agents in this group instead.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed groups.',
    upstream: [
      { access: 'read', method: 'GET', path: '/groups/assignable' },
      { access: 'read', method: 'GET', path: '/groups/{groupId}/users' },
    ],
    functions: [],
    handler: async (client, input) => listGroups(client, input),
  }),
  defineTool({
    name: 'zendesk_list_macros',
    title: 'List Macros (Zendesk)',
    description: 'The active macros (saved replies and actions) the connected user can use, optionally found by title.',
    inputShape: { query: z.string().trim().min(1).max(200).optional().describe('Words in the title.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed macros.',
    upstream: [
      { access: 'read', method: 'GET', path: '/macros/active' },
      { access: 'read', method: 'GET', path: '/macros/search' },
    ],
    functions: [],
    handler: async (client, input) => listMacros(client, input),
  }),
  defineTool({
    name: 'zendesk_preview_macro',
    title: 'Preview Macro (Zendesk)',
    description: 'What a macro would change on a ticket and the reply it would add. Nothing is changed.',
    inputShape: { ticketId: idSchema.describe('Ticket id.'), macroId: idSchema.describe('Macro id.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Previewed macro.',
    upstream: [
      ...PERSON_READ_LOOKUPS,
      TICKET_READ,
      { access: 'read', method: 'GET', path: '/macros/{macroId}' },
      { access: 'read', method: 'GET', path: '/users/me' },
      { access: 'read', method: 'GET', path: '/tickets/{ticketId}/macros/{macroId}/apply' },
    ],
    functions: [],
    handler: async (client, input) => previewMacro(client, input),
  }),
  defineTool({
    name: 'zendesk_list_ticket_fields',
    title: 'List Ticket Fields (Zendesk)',
    description: 'The active ticket fields, custom ones included, with the options of drop-down fields. Use it before setting custom fields.',
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed ticket fields.',
    upstream: [{ access: 'read', method: 'GET', path: '/ticket_fields' }],
    functions: [],
    handler: async client => listTicketFields(client),
  }),
  defineTool({
    name: 'zendesk_search_help_center',
    title: 'Search Help Center (Zendesk)',
    description: 'Search the Help Center articles, for example to find the guide to link in a reply.',
    inputShape: {
      query: z.string().trim().min(1).max(500).describe('Words to search for.'),
      locale: z.string().trim().regex(/^[a-z]{2}(-[a-z]{2})?$/i).optional().describe('Only this language, e.g. en-us or da.'),
      perPage: z.number().int().min(1).max(50).optional().describe('Results, 1-50 (default 10).'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Searched the Help Center.',
    upstream: [{ access: 'read', method: 'GET', path: '/help_center/articles/search' }],
    functions: [],
    handler: async (client, input) => searchHelpCenter(client, input),
  }),
  defineTool({
    name: 'zendesk_ticket_history',
    title: 'Ticket History (Zendesk)',
    description:
      'Every change to one ticket, oldest first: who changed which field from what to what and when, through which channel, and which trigger or automation did it. For "who closed this?" or "why did it move?". Comment texts are in zendesk_get_ticket.',
    inputShape: ticketHistoryShape,
    outputShape: ticketHistoryOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: "Read the ticket's history.",
    upstream: [...PERSON_READ_LOOKUPS, TICKET_READ, { access: 'read', method: 'GET', path: '/tickets/{ticketId}/audits' }],
    functions: [],
    handler: async (client, input) => ticketHistory(client, input),
  }),
  defineTool({
    name: 'zendesk_list_tags',
    title: 'List Tags (Zendesk)',
    description: 'The tags in use, the most used first, or the tags that begin with some letters. To pick the right tag before tagging or searching.',
    inputShape: listTagsShape,
    outputShape: listTagsOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed tags.',
    upstream: [
      { access: 'read', method: 'GET', path: '/tags' },
      { access: 'read', method: 'GET', path: '/autocomplete/tags' },
    ],
    functions: [],
    handler: async (client, input) => listTags(client, input),
  }),
  defineTool({
    name: 'zendesk_list_custom_statuses',
    title: 'List Custom Statuses (Zendesk)',
    description: "The account's custom ticket statuses (e.g. \"Waiting for supplier\" under pending), with the id to set one with zendesk_update_ticket.",
    inputShape: {},
    outputShape: listCustomStatusesOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed custom statuses.',
    upstream: [{ access: 'read', method: 'GET', path: '/custom_statuses' }],
    functions: [],
    handler: async client => listCustomStatuses(client),
  }),
  defineTool({
    name: 'zendesk_show_attachment',
    title: 'Show Attachment (Zendesk)',
    description:
      "Show one attachment of a ticket in the conversation, so you can look at it: a JPEG, PNG, GIF or WebP image (up to 3 MB) comes back as an image, a text file (up to 256 KB) as text. Other files (PDFs, Office files) and larger ones are described with their name, type and size, to be opened in Zendesk. The attachment ids are in zendesk_get_ticket with includeComments.",
    inputShape: showAttachmentShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Read the attachment.',
    upstream: [
      ...PERSON_READ_LOOKUPS,
      TICKET_READ,
      { access: 'read', method: 'GET', path: '/tickets/{ticketId}/comments' },
      // The attachment's content_url, on Zendesk's own hosts only (zendesk.com, zdusercontent.com).
      { access: 'read', method: 'GET', path: '{contentUrl}' },
    ],
    functions: [],
    handler: async (client, input) => showAttachment(client, input),
  }),
  defineTool({
    name: 'zendesk_get_help_center_article',
    title: 'Get Help Center Article (Zendesk)',
    description: 'The whole text of one Help Center article, as plain text, with its title and address, e.g. to answer from it or quote it in a reply.',
    inputShape: getArticleShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the article.',
    upstream: [
      { access: 'read', method: 'GET', path: '/help_center/articles/{articleId}' },
      { access: 'read', method: 'GET', path: '/help_center/{locale}/articles/{articleId}' },
    ],
    functions: [],
    handler: async (client, input) => getHelpCenterArticle(client, input),
  }),
  defineTool({
    name: 'zendesk_get_job_status',
    title: 'Get Job Status (Zendesk)',
    description: 'How a background job is going, such as a merge: queued, working, completed or failed.',
    inputShape: { jobId: z.string().trim().regex(/^[A-Za-z0-9]{1,64}$/).describe('Job id from an earlier answer.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched job status.',
    upstream: [{ access: 'read', method: 'GET', path: '/job_statuses/{jobId}' }],
    functions: [],
    handler: async (client, input) => getJobStatus(client, input),
  }),
  // -------------------------------------------------------------------------------------------- changing
  defineTool({
    name: 'zendesk_create_ticket',
    title: 'Create Ticket (Zendesk)',
    description:
      'Create a ticket, for example from a phone call or on behalf of a customer. A new requester email creates the customer. The first message is an internal note unless public is true; a public first message to a requester also needs newRecipient: true. Requires write access on this instance; confirm with the user before creating.',
    inputShape: createTicketShape,
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created ticket.',
    upstream: [...PERSON_WRITE_LOOKUPS, UPLOADS, { access: 'write', method: 'POST', path: '/tickets' }],
    // Creating a ticket is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => createTicket(client, input),
  }),
  defineTool({
    name: 'zendesk_reply_ticket',
    title: 'Reply to Ticket (Zendesk)',
    description:
      'Add a public reply (Zendesk emails it to the requester and CCs; it cannot be taken back) or an internal note to a ticket, optionally setting the status in the same change. Requires write access on this instance; confirm the text with the user before a public reply.',
    inputShape: replyTicketShape,
    // Not only an append: a public reply is emailed and cannot be taken back, and the status can change with it.
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Added the comment.',
    upstream: [...PERSON_WRITE_LOOKUPS, TICKET_READ, UPLOADS, TICKET_CHANGE],
    // A reply is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => replyTicket(client, input),
  }),
  defineTool({
    name: 'zendesk_update_ticket',
    title: 'Update Ticket (Zendesk)',
    description:
      'Change a ticket: status, priority, type, subject, assignee, group, tags (add or remove), requester, organization, custom fields, due date, CCs and followers, and add an internal note in the same change (to escalate with the reason in one call). Adding a CC or a new requester needs newRecipient: true. Requires write access on this instance; confirm with the user before changing.',
    inputShape: updateTicketShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated ticket.',
    upstream: [...PERSON_WRITE_LOOKUPS, TICKET_READ, TICKET_CHANGE],
    // Changing a ticket is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => updateTicket(client, input),
  }),
  defineTool({
    name: 'zendesk_update_tickets',
    title: 'Update Tickets (Zendesk)',
    description: `Change up to ${UPDATE_TICKETS_MAX} tickets in one call: status, priority, assignee, group and tags per row. At most ${UPDATE_TICKETS_STATUS_MAX} rows may change status, since a status change can email the customer. Every row is checked before anything is sent; the answer has one outcome per row (ok, failed with the reason, or unknown: may have been changed). Repeat only rows that failed. Requires write access on this instance; confirm with the user before changing.`,
    inputShape: { items: batchItems(ticketChangeRow, UPDATE_TICKETS_MAX) },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated tickets.',
    upstream: [...PERSON_WRITE_LOOKUPS, TICKET_READ, TICKET_CHANGE],
    batch: { maxItems: UPDATE_TICKETS_MAX, itemLogFields: ['ticketId', 'status', 'priority', 'assigneeId', 'groupId'] },
    // Changing tickets is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => updateTickets(client, input),
  }),
  defineTool({
    name: 'zendesk_apply_macro',
    title: 'Apply Macro (Zendesk)',
    description:
      "Apply a macro to a ticket: its field changes and its reply, as Zendesk's own preview gives them. The reply is an internal note unless the macro itself makes it public; a public reply emails the requester. When acting for a person, a macro that refers to the current user is refused (apply it in Zendesk). Requires write access on this instance; preview it and confirm with the user first.",
    inputShape: { ticketId: idSchema.describe('Ticket id.'), macroId: idSchema.describe('Macro id.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Applied macro.',
    upstream: [
      ...PERSON_WRITE_LOOKUPS,
      TICKET_READ,
      { access: 'read', method: 'GET', path: '/macros/{macroId}' },
      { access: 'read', method: 'GET', path: '/users/me' },
      { access: 'read', method: 'GET', path: '/tickets/{ticketId}/macros/{macroId}/apply' },
      TICKET_CHANGE,
    ],
    // Applying a macro is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => applyMacro(client, input),
  }),
  defineTool({
    name: 'zendesk_merge_tickets',
    title: 'Merge Tickets (Zendesk)',
    description:
      'Merge up to 5 tickets into one: the sources are closed with a comment and their conversation is linked into the target. Tickets from different requesters are refused unless allowDifferentRequesters is true. Zendesk writes the merge comments as the connected user. It cannot be undone. Answers a job id (zendesk_get_job_status). Requires write access on this instance; confirm with the user first.',
    inputShape: {
      targetTicketId: idSchema.describe('The ticket to keep.'),
      sourceTicketIds: z.array(idSchema).min(1).max(5).describe('The tickets to merge into it.'),
      targetComment: z.string().trim().max(10_000).optional().describe('Comment on the target (Zendesk writes one if left out).'),
      sourceComment: z.string().trim().max(10_000).optional().describe('Comment on each source (Zendesk writes one if left out).'),
      commentsPublic: z.boolean().optional().describe('Whether the comments are public (default false: internal notes).'),
      allowDifferentRequesters: z
        .literal(true)
        .optional()
        .describe(
          "Set to true only when the person asked for it: merge tickets whose requesters differ, which shows one customer's conversation to another. Recorded in the audit.",
        ),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Started the merge.',
    upstream: [
      ...PERSON_WRITE_LOOKUPS,
      { access: 'read', method: 'GET', path: '/tickets/{ticketId}' },
      { access: 'read', method: 'GET', path: '/tickets/show_many' },
      { access: 'write', method: 'POST', path: '/tickets/{targetTicketId}/merge' },
    ],
    // Merging tickets is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => mergeTickets(client, input),
  }),
  defineTool({
    name: 'zendesk_create_user',
    title: 'Create Customer (Zendesk)',
    description:
      'Create a customer (end user). Agents and administrators are not created here. Requires write access on this instance; confirm with the user before creating.',
    inputShape: {
      ...optional(userFieldsShape),
      name: userFieldsShape.name.describe('Name.'),
      email: z.email().max(254).optional().describe('Email.'),
      allowAccessChange: accessChangeSchema,
    },
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created customer.',
    upstream: [...PERSON_WRITE_LOOKUPS, { access: 'write', method: 'POST', path: '/users' }],
    // A customer (end user) is not a user with rights in the system: none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => createUser(client, input),
  }),
  defineTool({
    name: 'zendesk_update_user',
    title: 'Update Customer (Zendesk)',
    description:
      "Change a customer's (end user's) name, phone, organization, notes, details, tags, external id or custom fields. Agents and administrators are refused. Requires write access on this instance; confirm with the user before changing.",
    inputShape: { userId: idSchema.describe('User id of the customer.'), ...optional(userFieldsShape), allowAccessChange: accessChangeSchema },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated customer.',
    upstream: [
      ...PERSON_WRITE_LOOKUPS,
      { access: 'read', method: 'GET', path: '/users/{userId}' },
      { access: 'write', method: 'PUT', path: '/users/{userId}' },
    ],
    // Changing a customer's profile is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => updateUser(client, input),
  }),
  defineTool({
    name: 'zendesk_create_organization',
    title: 'Create Organization (Zendesk)',
    description: 'Create a customer organization. Requires write access on this instance; confirm with the user before creating.',
    inputShape: { name: z.string().trim().min(1).max(200).describe('Name.'), ...optional(organizationFieldsShape), allowAccessChange: accessChangeSchema },
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created organization.',
    upstream: [...PERSON_WRITE_LOOKUPS, { access: 'write', method: 'POST', path: '/organizations' }],
    // Creating an organization is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => createOrganization(client, input),
  }),
  defineTool({
    name: 'zendesk_create_organizations',
    title: 'Create Organizations (Zendesk)',
    description: `Create up to ${CREATE_ORGANIZATIONS_MAX} customer organizations in one call, for example from a customer list. Every row is checked before anything is sent; the answer has one outcome per row (ok, failed with the reason, or unknown: may have been created). Repeat only rows that failed. Requires write access on this instance; confirm with the user before creating.`,
    inputShape: {
      items: batchItems(
        z.strictObject({
          name: z.string().trim().min(1).max(200).describe('Name.'),
          ...optional(organizationFieldsShape),
          allowAccessChange: accessChangeSchema,
        }),
        CREATE_ORGANIZATIONS_MAX,
      ),
    },
    outputShape: batchOutputShape(),
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created organizations.',
    upstream: [...PERSON_WRITE_LOOKUPS, { access: 'write', method: 'POST', path: '/organizations' }],
    batch: { maxItems: CREATE_ORGANIZATIONS_MAX, itemLogFields: [] },
    // Creating organizations is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => createOrganizations(client, input),
  }),
  defineTool({
    name: 'zendesk_update_organization',
    title: 'Update Organization (Zendesk)',
    description:
      "Change an organization's name, notes, details, email domains, tags, group, external id or custom fields. Requires write access on this instance; confirm with the user before changing.",
    inputShape: {
      organizationId: idSchema.describe('Organization id.'),
      name: z.string().trim().min(1).max(200).optional().describe('New name.'),
      ...optional(organizationFieldsShape),
      allowAccessChange: accessChangeSchema,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated organization.',
    upstream: [...PERSON_WRITE_LOOKUPS, { access: 'write', method: 'PUT', path: '/organizations/{organizationId}' }],
    // Changing an organization is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => updateOrganization(client, input),
  }),
];

/** Keeps customValuesSchema in the bundle's public surface for hosts that validate custom fields themselves. */
export { customValuesSchema };

/** The answer of a batch tool, as its handler returns it (src/batch.ts). */
export function asBatchOutcome(tool: ToolDefinition, data: unknown): BatchOutcome | undefined {
  if (!tool.batch || typeof data !== 'object' || data === null) return undefined;
  const outcome = data as Partial<BatchOutcome>;
  return Array.isArray(outcome.items) && typeof outcome.total === 'number' ? (outcome as BatchOutcome) : undefined;
}

export function findTool(name: string): ToolDefinition | undefined {
  return ZENDESK_TOOLS.find(tool => tool.name === name);
}

/** Validate the tool policy environment. Cheap; runs for every server instance. */
export function validateToolConfig(): void {
  validatePolicyConfig(ZENDESK_TOOLS.map(tool => tool.name));
}

/**
 * Startup checks for entry points (transports, gateway): tool policy plus a
 * writable audit log. The audit check is not repeated per HTTP request, so
 * read tools keep working if the log becomes unwritable later; write tools
 * then fail closed when their start record cannot be written.
 */
export function validateStartupConfig(): void {
  validateToolConfig();
  assertAuditLogWritable();
}

/** Tools enabled on this instance (ZENDESK_DISABLED_TOOLS removes them entirely). */
export function enabledTools(): ToolDefinition[] {
  return ZENDESK_TOOLS.filter(tool => !isToolDisabled(tool.name));
}

export function registerTools(server: McpServer, client: RedactingClient): void {
  validateToolConfig();
  for (const tool of enabledTools()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        annotations: tool.annotations,
      },
      async (input: Record<string, unknown>) => {
        try {
          // In a scope with this server's redactor, like a gateway call: audit records and context are redacted.
          return mcpToolResult(tool, await runInCallScope({ redactor: client.redactor }, () => executeTool(tool, client, input)));
        } catch (error) {
          // Central redaction with this instance's secrets: no error text reaches the client unredacted.
          return {
            isError: true,
            content: [{ type: 'text' as const, text: formatUnknownError(error, client.redactor) }],
          };
        }
      },
    );
  }
}

/** Optional call context supplied by an embedding host. */
export interface CallContext {
  /** Caller identity, recorded in audit events. */
  caller?: string;
  /** Request id to reuse in audit events, for correlation with the host's own log. */
  requestId?: string;
  /**
   * Gateway only: the person to act as, as the host verified them (src/act-as.ts). Never written to audit events.
   * Without it the call runs as the key's own user.
   */
  actAs?: ActAs;
}

function contextString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  // Redacted before it is cut short: a cut key would no longer match the redactor.
  const trimmed = redactInScope(value).trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/** Normalise a host-supplied context; malformed values are ignored. */
export function normaliseCallContext(context: unknown): { requestId: string; caller?: string } {
  const value = (context && typeof context === 'object' ? context : {}) as Record<string, unknown>;
  return {
    requestId: contextString(value.requestId, 200) ?? newRequestId(),
    caller: contextString(value.caller, 320),
  };
}

/**
 * Run one validated tool call through the instance policy and the audit
 * log. Used by both the MCP server and the gateway entry point.
 */
export async function executeTool(
  tool: ToolDefinition,
  client: RedactingClient,
  input: Record<string, unknown>,
  context?: CallContext,
): Promise<unknown> {
  const { requestId, caller } = normaliseCallContext(context);
  // A batch is audited as one call with its number of rows; the outcome per row goes in the finish record as counts.
  const rows = tool.batch && Array.isArray(input.items) ? input.items.length : undefined;
  const target = rows === undefined ? auditTarget(input) : { ...auditTarget(input), items: rows };
  const { redactor } = client;

  const policy = checkToolPolicy(tool.name, tool.annotations.readOnlyHint);
  const inputPolicy = policy.allowed ? checkInputPolicy(tool.name, input) : policy;
  if (!inputPolicy.allowed) {
    await writeAuditEvent(
      { requestId, tool: tool.name, caller, action: 'policy_denied', target, reason: inputPolicy.reason },
      { redactor },
    );
    throw new Error(inputPolicy.reason);
  }

  // Write tools fail closed: no write runs without its start record.
  await writeAuditEvent(
    { requestId, tool: tool.name, caller, action: 'start', target, reason: policy.reason },
    { required: !tool.annotations.readOnlyHint, redactor },
  );
  const startedAt = performance.now();

  try {
    const handlerClient = tool.annotations.readOnlyHint ? readOnlyClient(client, tool.name) : client;
    const result = await tool.handler(handlerClient, input as never);
    const batch = asBatchOutcome(tool, result);
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'finish',
      target: batch ? { ...target, ok: batch.ok, failed: batch.failed, unknown: batch.unknown } : target,
      status: batch && batchChangedNothing(batch) ? 'error' : 'ok',
      durationMs: Math.round(performance.now() - startedAt),
    }, { redactor });
    return result;
  } catch (error) {
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'error',
      target,
      status: 'error',
      durationMs: Math.round(performance.now() - startedAt),
      error,
    }, { redactor });
    throw error;
  }
}

const MAX_REJECTED_FIELDS = 20;
const MAX_REJECTED_FIELD_LENGTH = 64;

/** Audit a call rejected before execution (unknown tool or invalid input); field names only. */
export async function auditRejectedCall(
  toolName: string,
  input: unknown,
  reason: string,
  context?: unknown,
): Promise<void> {
  const { requestId, caller } = normaliseCallContext(context);
  const fields =
    input && typeof input === 'object' && !Array.isArray(input)
      ? Object.keys(input)
          .sort()
          .slice(0, MAX_REJECTED_FIELDS)
          .map(key => redactInScope(key).slice(0, MAX_REJECTED_FIELD_LENGTH))
      : [];
  await writeAuditEvent({
    requestId,
    tool: redactInScope(toolName).slice(0, 100),
    caller,
    action: 'rejected',
    target: { fields },
    reason: redactInScope(reason).slice(0, 200),
  });
}

/** Compact JSON (no pretty-printing): indentation only costs tokens. */
export function compactJson(data: unknown): string {
  return JSON.stringify(data ?? null);
}

/** In front of an answer that did not fit the tool's fixed form: the call went through, the data is below as text. */
export const OUTPUT_NOT_IN_FORM_NOTE =
  "The call succeeded, but the answer did not match the tool's declared output form, so it is given as text only below. Do not repeat the call.";

/**
 * The MCP result of a successful call. A tool with a fixed form returns its data as structuredContent too, after
 * checking it against the form; the JSON text stays first for clients that read only text. An answer that does not fit
 * is never refused: it goes on as text only, behind a note that the call succeeded, marked as an error for the protocol
 * only, because a client that has the form refuses a successful answer without structuredContent (and so does the
 * SDK's own server).
 */
export function mcpToolResult(tool: ToolDefinition, data: unknown) {
  const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
    { type: 'text', text: compactJson(data) },
  ];
  // A batch says first what happened to its rows (src/batch.ts). It is an error only when every row certainly failed.
  const batch = asBatchOutcome(tool, data);
  if (batch) {
    content.unshift({ type: 'text', text: batchSummary(batch) });
    if (batchChangedNothing(batch)) {
      if (tool.returnsUpstreamContent) content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
      return { isError: true, content };
    }
  }
  if (tool.returnsUpstreamContent) {
    content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
  }
  // An attachment to show (zendesk_show_attachment): after the data, an image or text behind its caption.
  content.push(...(shownContentOf(data) ?? []));
  if (!tool.outputSchema) return { content };
  if (!tool.outputSchema.safeParse(data).success) {
    return { isError: true, content: [{ type: 'text' as const, text: OUTPUT_NOT_IN_FORM_NOTE }, ...content] };
  }
  return { content, structuredContent: data as Record<string, unknown> };
}
