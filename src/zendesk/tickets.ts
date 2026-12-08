import { z } from 'zod/v4';
import { BatchRowNotSentError, rowWrite, runBatch, type BatchOutcome } from '../batch.js';
import { formatUnknownError, nestedFailuresAsStatus, nestedFailureText } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import {
  accessTerms,
  scopeTerms,
  actingPerson,
  assertPersonMay,
  isRestricted,
  maySeeTicket,
  ownershipOf,
  PersonAccessError,
  ticketForPerson,
  type ActingPerson,
} from './acting.js';
import type { UpstreamClient } from './client.js';
import {
  count,
  idNumber,
  idSchema,
  idText,
  list,
  nextPage,
  record,
  text,
  toTicketSummary,
  type TicketSummary, allPages } from './form.js';
import { redactInScope } from './policy.js';
import { decodeUploads, uploadFiles, uploadsSchema, type UploadInput } from './attachments.js';

/** Statuses a person can set. `new` is Zendesk's own, and `closed` follows from solved by Zendesk's automations. */
export const settableStatus = z.enum(['open', 'pending', 'hold', 'solved']);
export const ticketStatus = z.enum(['new', 'open', 'pending', 'hold', 'solved', 'closed']);
export const priority = z.enum(['low', 'normal', 'high', 'urgent']);
export const ticketType = z.enum(['problem', 'incident', 'question', 'task']);

/** A tag as Zendesk stores it: no spaces (Zendesk turns them into underscores, so we refuse them instead). */
export const tagSchema = z.string().trim().min(1).max(80).regex(/^[^\s,"]+$/, 'a tag has no spaces, commas or quotes');

export const customFieldsSchema = z
  .array(
    z.strictObject({
      id: idSchema.describe('Ticket field id (zendesk_list_ticket_fields).'),
      value: z
        .union([z.string().max(10_000), z.number(), z.boolean(), z.array(z.string().max(200)).max(100), z.null()])
        .describe("The field's value: for a drop-down, the option's value (tag), not its name."),
    }),
  )
  .max(50);

/**
 * The explicit yes to email someone who is not already on the ticket. A model reading text from a ticket or an email
 * could be led to send a message somewhere it should not go; this field is the person's own decision, and it is
 * written to the audit.
 */
export const newRecipientSchema = z
  .literal(true)
  .optional()
  .describe(
    'Set to true only when the person asked for it: the change emails, or makes a recipient of, someone who is not yet on the ticket (a public first message to a requester, a new requester). Recorded in the audit.',
  );

export const NEW_RECIPIENT_NEEDED =
  'This would email someone who is not yet on the ticket. Give newRecipient: true only when the person asked for exactly that; nothing was sent.';

/** A person on a ticket's CC or follower list: their user id, or an email (Zendesk creates a customer for a new one). */
const personRefSchema = z.union([idSchema, z.email().max(254)]);
const ccListSchema = z.array(personRefSchema).min(1).max(48);

/** Zendesk's `email_ccs` / `followers` entries for a list of user ids or emails. */
function peopleChanges(refs: readonly string[] | undefined, action: 'put' | 'delete') {
  return (refs ?? []).map(ref => (/^\d+$/.test(ref) ? { user_id: idNumber(ref), action } : { user_email: ref, action }));
}

const pageSchema = z.number().int().min(1).max(100).optional().describe('Page, from 1 (default 1).');
const perPageSchema = z.number().int().min(1).max(100).optional().describe('Results per page, 1-100 (default 25).');

const tickets = (path: string) => `/tickets/${path}`;
const ticketPath = (ticketId: string) => tickets(encodePathParam(ticketId, 'ticketId'));

/** A value for Zendesk search: quoted when it has anything but word characters. */
function searchValue(value: string): string {
  return /^[\w.@+-]+$/.test(value) ? value : `"${value.replace(/["\\]/g, '')}"`;
}

/** YYYY-MM-DD, `days` days before now (UTC). */
export function daysAgo(days: number, now: Date = new Date()): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------------------------------------------
// Reading tickets

export const searchTicketsShape = {
  query: z
    .string()
    .trim()
    .max(1000)
    .optional()
    .describe('Free text and/or Zendesk search syntax, e.g. "printer" or "subject:invoice". Added to the filters below.'),
  status: z.array(ticketStatus).max(6).optional().describe('Only these statuses.'),
  assignee: z
    .union([z.literal('me'), z.literal('none'), idSchema])
    .optional()
    .describe('"me" for the person the call is made for (else the connected user), "none" for unassigned, or an agent\'s user id.'),
  groupId: idSchema.optional().describe('Only this group.'),
  organizationId: idSchema.optional().describe('Only this organization.'),
  requester: z.string().trim().min(1).max(254).optional().describe("Requester's email address or user id."),
  priority: z.array(priority).max(4).optional().describe('Only these priorities.'),
  type: ticketType.optional().describe('Only this ticket type.'),
  tags: z.array(tagSchema).max(10).optional().describe('Only tickets with all of these tags.'),
  createdAfter: z.iso.date().optional().describe('Created on or after this day (YYYY-MM-DD).'),
  updatedAfter: z.iso.date().optional().describe('Updated on or after this day (YYYY-MM-DD).'),
  solvedAfter: z.iso.date().optional().describe('Solved on or after this day (YYYY-MM-DD).'),
  sortBy: z.enum(['updated_at', 'created_at', 'priority', 'status', 'ticket_type']).optional().describe('Default updated_at.'),
  sortOrder: z.enum(['asc', 'desc']).optional().describe('Default desc.'),
  page: pageSchema,
  perPage: perPageSchema,
};

type SearchTicketsInput = {
  query?: string;
  status?: string[];
  assignee?: string;
  groupId?: string;
  organizationId?: string;
  requester?: string;
  priority?: string[];
  type?: string;
  tags?: string[];
  createdAfter?: string;
  updatedAfter?: string;
  solvedAfter?: string;
  sortBy?: string;
  sortOrder?: string;
  page?: number;
  perPage?: number;
};

/**
 * The Zendesk search query for the filters: `type:ticket` and one term per filter. `me` is the person the call is made
 * for when there is one (Zendesk's own `me` is the connected user), and `access` limits the search to the tickets the
 * person may see (accessTerms).
 */
export function ticketQuery(input: SearchTicketsInput, person?: ActingPerson, access: readonly string[] = []): string | null {
  const terms: string[] = [];
  if (input.status?.length) terms.push(...input.status.map(status => `status:${status}`));
  if (input.assignee) terms.push(`assignee:${input.assignee === 'me' && person ? person.id : input.assignee}`);
  if (input.groupId) terms.push(`group:${input.groupId}`);
  if (input.organizationId) terms.push(`organization:${input.organizationId}`);
  if (input.requester) terms.push(`requester:${searchValue(input.requester)}`);
  if (input.priority?.length) terms.push(...input.priority.map(value => `priority:${value}`));
  if (input.type) terms.push(`ticket_type:${input.type}`);
  for (const tag of input.tags ?? []) terms.push(`tags:${searchValue(tag)}`);
  if (input.createdAfter) terms.push(`created>=${input.createdAfter}`);
  if (input.updatedAfter) terms.push(`updated>=${input.updatedAfter}`);
  if (input.solvedAfter) terms.push(`solved>=${input.solvedAfter}`);
  if (input.query) terms.push(input.query);
  // The access and the filters together, so that a filter on the same keyword narrows the access and never widens it.
  const scoped = scopeTerms(access, terms);
  return scoped === null ? null : ['type:ticket', ...scoped].join(' ');
}

/** Only the tickets the person may see; `removed` tells whether any were left out. */
export function visibleTickets(person: ActingPerson | undefined, tickets: TicketSummary[]): { tickets: TicketSummary[]; removed: boolean } {
  const kept = tickets.filter(ticket => maySeeTicket(person, ticket));
  return { tickets: kept, removed: kept.length !== tickets.length };
}

export async function searchTickets(client: UpstreamClient, input: SearchTicketsInput) {
  const page = input.page ?? 1;
  const person = await actingPerson(client);
  const access = accessTerms(person);
  const query = ticketQuery(input, person, access ?? []);
  if (access === null || query === null) return { tickets: [], count: 0, nextPage: null };
  const body = record(
    await client.get('/search', {
      query,
      sort_by: input.sortBy ?? 'updated_at',
      sort_order: input.sortOrder ?? 'desc',
      page,
      per_page: input.perPage ?? 25,
    }),
  );
  const found = visibleTickets(
    person,
    list(body.results)
      .filter(result => record(result).result_type === undefined || record(result).result_type === 'ticket')
      .map(toTicketSummary),
  );
  // For a person who sees only some tickets, Zendesk's count is not theirs: free text can widen the search ("refund
  // group:70" adds a group to the access, as repeated keywords are read as "or"), and the page is filtered here.
  return { tickets: found.tickets, count: found.removed || isRestricted(person) ? null : count(body.count), nextPage: nextPage(body, page) };
}

const MAX_COMMENTS = 100;

/** A comment, without the metadata Zendesk keeps about the client (address, browser, location). */
function toComment(value: unknown) {
  const comment = record(value);
  return {
    id: idText(comment.id),
    authorId: idText(comment.author_id),
    public: typeof comment.public === 'boolean' ? comment.public : null,
    body: text(comment.plain_body) ?? text(comment.body),
    createdAt: text(comment.created_at),
    attachments: list(comment.attachments).map(item => {
      const attachment = record(item);
      return {
        id: idText(attachment.id),
        fileName: text(attachment.file_name),
        contentType: text(attachment.content_type),
        size: count(attachment.size),
        // Show it with zendesk_show_attachment; the address is on Zendesk's own hosts.
        contentUrl: text(attachment.content_url),
        inline: attachment.inline === true,
      };
    }),
  };
}

function toPerson(value: unknown) {
  const user = record(value);
  return { id: idText(user.id), name: text(user.name), role: text(user.role) };
}

/** The conversation: comments mapped, with the authors' names and roles; anything else passed on as status only. */
function conversation(value: unknown): unknown {
  const body = record(value);
  if (!Array.isArray(body.comments)) return nestedFailuresAsStatus(value);
  return {
    comments: body.comments.map(toComment),
    authors: list(body.users).map(toPerson),
    count: count(body.count),
  };
}

export async function getTicket(
  client: UpstreamClient,
  input: { ticketId: string; includeComments?: boolean; commentOrder?: 'asc' | 'desc' },
): Promise<unknown> {
  const path = ticketPath(input.ticketId);
  const person = await actingPerson(client);
  const answer = await client.get(path);
  if (!maySeeTicket(person, ownershipOf(record(record(answer).ticket)))) throw new PersonAccessError('ticket');
  const ticket = nestedFailuresAsStatus(answer);
  if (!input.includeComments) return ticket;
  // A combined read: the ticket is returned even when its comments cannot be read; the failure is kept as status only.
  const comments = await client
    .get(`${path}/comments`, { include: 'users', sort_order: input.commentOrder ?? 'asc', per_page: MAX_COMMENTS })
    .then(conversation, (error: unknown) => ({ error: nestedFailureText(error) }));
  return { ticket, comments };
}

export async function getTicketMetrics(client: UpstreamClient, input: { ticketId: string }): Promise<unknown> {
  const person = await actingPerson(client);
  if (isRestricted(person)) await ticketForPerson(client, person, ticketPath(input.ticketId));
  return nestedFailuresAsStatus(await client.get(`${ticketPath(input.ticketId)}/metrics`));
}

/** Counts for the queue, each from Zendesk's search count; one count that fails is null, the rest are kept. */
export async function queueOverview(client: UpstreamClient, input: { groupId?: string }, now: Date = new Date()) {
  const since = daysAgo(7, now);
  const person = await actingPerson(client);
  const access = accessTerms(person);
  // A group the person may not see has no tickets for them: nothing is counted outside their access.
  const scoped = scopeTerms(access, [input.groupId && `group:${input.groupId}`]);
  const scope = ['type:ticket', ...(scoped ?? [])].join(' ');
  const queries = {
    new: `${scope} status:new`,
    open: `${scope} status:open`,
    pending: `${scope} status:pending`,
    onHold: `${scope} status:hold`,
    unassigned: `${scope} status<solved assignee:none`,
    urgentOrHigh: `${scope} status<solved priority>=high`,
    createdLast7Days: `${scope} created>=${since}`,
    solvedLast7Days: `${scope} solved>=${since}`,
  } as const;
  const entries = await Promise.all(
    Object.entries(queries).map(async ([key, query]) => {
      // A person who may see no tickets has none in any count.
      if (scoped === null) return [key, 0] as const;
      try {
        return [key, count(record(await client.get('/search/count', { query })).count)] as const;
      } catch {
        return [key, null] as const;
      }
    }),
  );
  const counts = Object.fromEntries(entries) as Record<keyof typeof queries, number | null>;
  return { groupId: input.groupId ?? null, ...counts, since };
}

export async function satisfactionRatings(
  client: UpstreamClient,
  input: { score?: string; since?: string; until?: string; page?: number; perPage?: number },
) {
  const page = input.page ?? 1;
  const person = await actingPerson(client);
  // A rating names the ticket's agent and group, not its requester or organization: for a person who sees only the
  // tickets they requested or their organizations' tickets, ratings cannot be limited, so they are not read.
  const kind = person?.access.kind ?? 'all';
  if (kind === 'requested' || kind === 'organization') throw new PersonAccessError('ratings');
  const seconds = (day: string | undefined, endOfDay = false) =>
    day ? Math.floor(Date.parse(`${day}T${endOfDay ? '23:59:59' : '00:00:00'}Z`) / 1000) : undefined;
  const body = record(
    await client.get('/satisfaction_ratings', {
      score: input.score,
      start_time: seconds(input.since),
      end_time: seconds(input.until, true),
      sort_order: 'desc',
      page,
      per_page: input.perPage ?? 25,
    }),
  );
  return {
    ratings: list(body.satisfaction_ratings)
      .filter(value => {
        const rating = record(value);
        return maySeeTicket(person, {
          assigneeId: idText(rating.assignee_id),
          groupId: idText(rating.group_id),
          requesterId: null,
          organizationId: null,
        });
      })
      .map(value => {
      const rating = record(value);
      return {
        id: idText(rating.id) ?? '',
        ticketId: idText(rating.ticket_id),
        score: text(rating.score),
        comment: text(rating.comment),
        reason: text(rating.reason),
        assigneeId: idText(rating.assignee_id),
        groupId: idText(rating.group_id),
        createdAt: text(rating.created_at),
      };
    }),
    nextPage: nextPage(body, page),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Views

export async function listViews(client: UpstreamClient, input: { includeCounts?: boolean }) {
  const { items, complete } = await allPages(client, '/views/active', 'views');
  const views = items.map(view => {
    const restriction = record(view.restriction);
    return {
      id: idText(view.id) ?? '',
      title: text(view.title),
      personal: restriction.type === 'User',
      ticketCount: null as number | null,
    };
  });
  if (input.includeCounts && views.length > 0) {
    // Zendesk counts at most 20 views per request; a failed or stale count stays null.
    for (let start = 0; start < views.length; start += 20) {
      const chunk = views.slice(start, start + 20);
      try {
        const counted = record(await client.get('/views/count_many', { ids: chunk.map(view => view.id).join(',') }));
        for (const entry of list(counted.view_counts).map(record)) {
          const view = chunk.find(candidate => candidate.id === idText(entry.view_id));
          if (view && entry.fresh !== false) view.ticketCount = count(entry.value);
        }
      } catch {
        // counts are optional
      }
    }
  }
  return { views, complete };
}

export async function viewTickets(
  client: UpstreamClient,
  input: { viewId: string; page?: number; perPage?: number; sortBy?: string; sortOrder?: string },
) {
  const page = input.page ?? 1;
  const person = await actingPerson(client);
  const body = record(
    await client.get(`/views/${encodePathParam(input.viewId, 'viewId')}/tickets`, {
      page,
      per_page: input.perPage ?? 25,
      sort_by: input.sortBy,
      sort_order: input.sortOrder,
    }),
  );
  // A view is the connected user's; for a person it shows only the tickets they may see.
  const found = visibleTickets(person, list(body.tickets).map(toTicketSummary));
  return { tickets: found.tickets, count: found.removed || isRestricted(person) ? null : count(body.count), nextPage: nextPage(body, page) };
}

// ---------------------------------------------------------------------------------------------------------------
// Changing tickets

/** The ticket from a change's answer (`{ ticket, audit }`), in summary form. */
function changedTicket(answer: unknown): TicketSummary {
  return toTicketSummary(record(answer).ticket);
}

export const createTicketShape = {
  subject: z.string().trim().min(1).max(250).describe('Subject.'),
  body: z.string().trim().min(1).max(64_000).describe('The first message: what the ticket is about.'),
  html: z.boolean().optional().describe('The body is HTML (default: plain text).'),
  public: z
    .boolean()
    .optional()
    .describe(
      'true: the first message is visible to the requester, and Zendesk emails it to them. Default false: an internal note only agents see. Make it public only when the person asked for the message to go to the customer.',
    ),
  newRecipient: newRecipientSchema,
  requesterEmail: z.email().max(254).optional().describe("Requester's email. A new customer is created when none has it."),
  requesterName: z.string().trim().min(1).max(200).optional().describe('Name for a new requester.'),
  requesterId: idSchema.optional().describe("Requester's user id (instead of the email)."),
  status: settableStatus.optional(),
  priority: priority.optional(),
  type: ticketType.optional(),
  groupId: idSchema.optional().describe('Group id.'),
  assigneeId: idSchema.optional().describe("Assigned agent's user id."),
  organizationId: idSchema.optional().describe('Organization id.'),
  tags: z.array(tagSchema).max(50).optional().describe('Tags.'),
  customFields: customFieldsSchema.optional().describe('Custom field values.'),
  dueAt: z.iso.datetime({ offset: true }).optional().describe('Due date for a task (ISO 8601).'),
  ccs: ccListSchema
    .optional()
    .describe('People to CC (user ids or emails): Zendesk emails them the public replies. Needs newRecipient.'),
  attachments: uploadsSchema.optional().describe('Files to attach to the first message (at most 5, 3 MB each).'),
};

type CreateTicketInput = {
  subject: string;
  body: string;
  html?: boolean;
  public?: boolean;
  newRecipient?: true;
  requesterEmail?: string;
  requesterName?: string;
  requesterId?: string;
  status?: string;
  priority?: string;
  type?: string;
  groupId?: string;
  assigneeId?: string;
  organizationId?: string;
  tags?: string[];
  customFields?: Array<{ id: string; value: unknown }>;
  dueAt?: string;
  ccs?: string[];
  attachments?: UploadInput[];
};

export async function createTicket(client: UpstreamClient, input: CreateTicketInput) {
  if (input.requesterEmail && input.requesterId) {
    throw new Error('Give the requester as an email or as a user id, not both.');
  }
  // Internal unless the caller says public: a public first message is emailed to the requester.
  const isPublic = input.public === true;
  if (isPublic && (input.requesterEmail || input.requesterId) && input.newRecipient !== true) throw new Error(NEW_RECIPIENT_NEEDED);
  if (input.ccs?.length && input.newRecipient !== true) throw new Error(NEW_RECIPIENT_NEEDED);
  const files = decodeUploads(input.attachments);
  const person = await actingPerson(client);
  await assertPersonMay(client, person, { publicComment: isPublic });
  const actor = person?.id;
  const ticket: Record<string, unknown> = {
    subject: input.subject,
    comment: { [input.html ? 'html_body' : 'body']: input.body, public: isPublic },
  };
  if (input.requesterId) ticket.requester_id = idNumber(input.requesterId);
  if (input.requesterEmail) {
    ticket.requester = { email: input.requesterEmail, ...(input.requesterName ? { name: input.requesterName } : {}) };
  }
  if (actor !== undefined) ticket.submitter_id = actor;
  if (input.status) ticket.status = input.status;
  if (input.priority) ticket.priority = input.priority;
  if (input.type) ticket.type = input.type;
  if (input.groupId) ticket.group_id = idNumber(input.groupId);
  if (input.assigneeId) ticket.assignee_id = idNumber(input.assigneeId);
  if (input.organizationId) ticket.organization_id = idNumber(input.organizationId);
  if (input.tags) ticket.tags = input.tags;
  if (input.customFields) ticket.custom_fields = customFields(input.customFields);
  if (input.dueAt) ticket.due_at = input.dueAt;
  if (input.ccs?.length) ticket.email_ccs = peopleChanges(input.ccs, 'put');
  // The files go up last, after every check: an upload nobody uses expires in Zendesk.
  const token = await uploadFiles(client, files);
  if (token) (ticket.comment as Record<string, unknown>).uploads = [token];
  return changedTicket(await client.post('/tickets', { ticket }));
}

function customFields(fields: Array<{ id: string; value: unknown }>) {
  return fields.map(field => ({ id: idNumber(field.id), value: field.value }));
}

export const replyTicketShape = {
  ticketId: idSchema.describe('Ticket id.'),
  body: z.string().trim().min(1).max(64_000).describe('The reply or note.'),
  public: z
    .boolean()
    .describe('true: a public reply, which Zendesk sends to the requester (and CCs) by email. false: an internal note only agents see.'),
  html: z.boolean().optional().describe('The body is HTML (default: plain text).'),
  status: settableStatus.optional().describe('Set the status in the same change, e.g. pending after asking the customer something.'),
  attachments: uploadsSchema.optional().describe('Files to attach to the reply or note (at most 5, 3 MB each).'),
};

export async function replyTicket(
  client: UpstreamClient,
  input: { ticketId: string; body: string; public: boolean; html?: boolean; status?: string; attachments?: UploadInput[] },
) {
  const files = decodeUploads(input.attachments);
  const person = await actingPerson(client);
  if (isRestricted(person)) await ticketForPerson(client, person, ticketPath(input.ticketId));
  await assertPersonMay(client, person, { publicComment: input.public, ticketEditing: input.status !== undefined });
  const actor = person?.id;
  const ticket: Record<string, unknown> = {
    comment: {
      [input.html ? 'html_body' : 'body']: input.body,
      public: input.public,
      ...(actor !== undefined ? { author_id: actor } : {}),
    },
  };
  if (input.status) ticket.status = input.status;
  const token = await uploadFiles(client, files);
  if (token) (ticket.comment as Record<string, unknown>).uploads = [token];
  return changedTicket(await client.put(ticketPath(input.ticketId), { ticket }));
}

const assigneeSchema = z
  .union([idSchema, z.literal('none')])
  .describe('Agent user id, or "none" to unassign.');

export const ticketChangeFields = {
  status: settableStatus.optional(),
  priority: priority.optional(),
  assigneeId: assigneeSchema.optional(),
  groupId: idSchema.optional().describe('Group id.'),
  addTags: z.array(tagSchema).max(50).optional().describe('Tags to add (the others are kept).'),
  removeTags: z.array(tagSchema).max(50).optional().describe('Tags to remove.'),
  customStatusId: idSchema
    .optional()
    .describe("A custom ticket status (zendesk_list_custom_statuses), when the account uses them; it also sets the status it belongs to."),
};

export const updateTicketShape = {
  ticketId: idSchema.describe('Ticket id.'),
  ...ticketChangeFields,
  type: ticketType.optional(),
  subject: z.string().trim().min(1).max(250).optional().describe('New subject.'),
  organizationId: idSchema.optional().describe('Organization id.'),
  requesterId: idSchema.optional().describe("New requester's user id. Public replies then go to them: needs newRecipient."),
  newRecipient: newRecipientSchema,
  customFields: customFieldsSchema.optional().describe('Custom field values to set.'),
  dueAt: z.union([z.iso.datetime({ offset: true }), z.null()]).optional().describe('Due date for a task (ISO 8601), or null to clear it.'),
  note: z
    .string()
    .trim()
    .min(1)
    .max(64_000)
    .optional()
    .describe('An internal note to add in the same change, e.g. why the ticket is escalated. Only agents see it.'),
  addCcs: ccListSchema.optional().describe('Add these people as CCs (user ids or emails): they get the public replies by email. Needs newRecipient.'),
  removeCcs: ccListSchema.optional().describe('Remove these CCs (user ids or emails).'),
  addFollowers: ccListSchema.optional().describe('Add these agents as followers (user ids or emails): they are told about updates.'),
  removeFollowers: ccListSchema.optional().describe('Remove these followers (user ids or emails).'),
};

/** What update_ticket adds to a change: an internal note, CCs and followers. */
type TicketExtras = {
  note?: string;
  addCcs?: string[];
  removeCcs?: string[];
  addFollowers?: string[];
  removeFollowers?: string[];
};

type TicketChange = {
  status?: string;
  priority?: string;
  assigneeId?: string;
  groupId?: string;
  addTags?: string[];
  removeTags?: string[];
  customStatusId?: string;
  type?: string;
  subject?: string;
  organizationId?: string;
  requesterId?: string;
  customFields?: Array<{ id: string; value: unknown }>;
  dueAt?: string | null;
  newRecipient?: true;
};

/** The ticket fields of a change, as Zendesk names them. Throws when the change has none. */
export function ticketChange(input: TicketChange): Record<string, unknown> {
  const ticket: Record<string, unknown> = {};
  if (input.status) ticket.status = input.status;
  if (input.priority) ticket.priority = input.priority;
  if (input.assigneeId) ticket.assignee_id = input.assigneeId === 'none' ? null : idNumber(input.assigneeId);
  if (input.groupId) ticket.group_id = idNumber(input.groupId);
  if (input.addTags?.length) ticket.additional_tags = input.addTags;
  if (input.removeTags?.length) ticket.remove_tags = input.removeTags;
  if (input.type) ticket.type = input.type;
  if (input.subject) ticket.subject = input.subject;
  if (input.organizationId) ticket.organization_id = idNumber(input.organizationId);
  if (input.requesterId) ticket.requester_id = idNumber(input.requesterId);
  if (input.customFields?.length) ticket.custom_fields = customFields(input.customFields);
  if (input.dueAt !== undefined) ticket.due_at = input.dueAt;
  if (input.customStatusId) ticket.custom_status_id = idNumber(input.customStatusId);
  if (Object.keys(ticket).length === 0) throw new Error('Nothing to change: give at least one field.');
  return ticket;
}

/**
 * Change a ticket, and in the same change, when asked: add an internal note (escalate with the reason in one call),
 * and add or remove CCs and followers.
 */
export async function updateTicket(client: UpstreamClient, input: TicketChange & TicketExtras & { ticketId: string }) {
  const ccs = [...peopleChanges(input.addCcs, 'put'), ...peopleChanges(input.removeCcs, 'delete')];
  const followers = [...peopleChanges(input.addFollowers, 'put'), ...peopleChanges(input.removeFollowers, 'delete')];
  const extras = input.note !== undefined || ccs.length > 0 || followers.length > 0;
  let ticket: Record<string, unknown>;
  try {
    ticket = ticketChange(input);
  } catch (error) {
    if (!extras) throw error;
    ticket = {};
  }
  const editsFields = Object.keys(ticket).length > 0 || ccs.length > 0 || followers.length > 0;
  // A new requester and a new CC get the ticket's public replies by email.
  if ((input.requesterId || input.addCcs?.length) && input.newRecipient !== true) throw new Error(NEW_RECIPIENT_NEEDED);
  // The person must be an agent in Zendesk who may see and change the ticket. The note is theirs; other changes are
  // recorded as the connected user (a ticket update has no author field without a comment).
  const person = await actingPerson(client);
  if (isRestricted(person)) await ticketForPerson(client, person, ticketPath(input.ticketId));
  await assertPersonMay(client, person, { ticketEditing: editsFields });
  if (ccs.length) ticket.email_ccs = ccs;
  if (followers.length) ticket.followers = followers;
  if (input.note !== undefined) ticket.comment = { body: input.note, public: false, ...(person ? { author_id: person.id } : {}) };
  return changedTicket(await client.put(ticketPath(input.ticketId), { ticket }));
}

export const ticketChangeRow = z.strictObject({ ticketId: idSchema.describe('Ticket id.'), ...ticketChangeFields });

export const UPDATE_TICKETS_MAX = 100;
/** At most this many rows of one call may change status: a status change can make Zendesk email the customer. */
export const UPDATE_TICKETS_STATUS_MAX = 25;

const describeError = (error: unknown): string => redactInScope(formatUnknownError(error));

/** Change up to 100 tickets: each row its own update, so each row has its own outcome (src/batch.ts). */
export async function updateTickets(
  client: UpstreamClient,
  input: { items: Array<TicketChange & { ticketId: string }> },
): Promise<BatchOutcome> {
  // A custom status sets the status it belongs to: it counts as a status change too.
  const statusRows = input.items.filter(row => row.status !== undefined || row.customStatusId !== undefined).length;
  if (statusRows > UPDATE_TICKETS_STATUS_MAX) {
    throw new Error(
      `At most ${UPDATE_TICKETS_STATUS_MAX} rows of one call may change status, since a status change can email the customer (${statusRows} do); nothing was sent. Split the change into several calls.`,
    );
  }
  // The person is resolved once, before any row: a refusal sends nothing.
  const person = await actingPerson(client);
  await assertPersonMay(client, person, { ticketEditing: true });
  return runBatch(input.items, {
    check: (row, index) => {
      if (input.items.findIndex(other => other.ticketId === row.ticketId) !== index) return 'the same ticket as an earlier row';
      try {
        ticketChange(row);
        return undefined;
      } catch {
        return 'nothing to change in this row';
      }
    },
    sendOne: async row => {
      if (isRestricted(person)) {
        // Read before the write: a failure here certainly changed nothing, so the row is failed, not unknown.
        try {
          await ticketForPerson(client, person, ticketPath(row.ticketId));
        } catch (error) {
          throw new BatchRowNotSentError(describeError(error));
        }
      }
      return rowWrite(client.put(ticketPath(row.ticketId), { ticket: ticketChange(row) })).then(changedTicket);
    },
    describeError,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Macros, merge and jobs

export async function listMacros(client: UpstreamClient, input: { query?: string }) {
  const { items, complete } = input.query
    ? await allPages(client, '/macros/search', 'macros', { query: input.query })
    : await allPages(client, '/macros/active', 'macros');
  return {
    complete,
    macros: items
      .filter(macro => macro.active !== false)
      .map(macro => ({
        id: idText(macro.id),
        title: text(macro.title),
        description: text(macro.description),
        changes: list(macro.actions).map(action => text(record(action).field)).filter(Boolean),
      })),
  };
}

const macroPath = (ticketId: string, macroId: string) =>
  `${ticketPath(ticketId)}/macros/${encodePathParam(macroId, 'macroId')}/apply`;

/** What a macro would do to a ticket: Zendesk's own preview, nothing is changed. */
async function macroResult(client: UpstreamClient, ticketId: string, macroId: string) {
  const result = record(record(await client.get(macroPath(ticketId, macroId))).result);
  return { ticket: record(result.ticket), comment: record(result.comment) };
}

/** Fields of a macro's result a change may carry. Anything else Zendesk puts in the preview is left out. */
const MACRO_FIELDS = [
  'status',
  'priority',
  'type',
  'subject',
  'assignee_id',
  'group_id',
  'tags',
  'custom_fields',
  'collaborator_ids',
  'follower_ids',
  'brand_id',
  'problem_id',
] as const;

function macroPreview(result: { ticket: Record<string, unknown>; comment: Record<string, unknown> }) {
  const changes = Object.fromEntries(MACRO_FIELDS.filter(field => field in result.ticket).map(field => [field, result.ticket[field]]));
  const body = text(result.comment.body) ?? text(result.comment.scoped_body);
  return {
    changes: nestedFailuresAsStatus(changes),
    // As apply_macro sends it: public only when the macro makes it public.
    comment: body === null ? null : { body, public: result.comment.public === true },
  };
}

export async function previewMacro(client: UpstreamClient, input: { ticketId: string; macroId: string }) {
  const person = await actingPerson(client);
  if (isRestricted(person)) await ticketForPerson(client, person, ticketPath(input.ticketId));
  return macroPreview(await macroResultFor(client, person?.id, input.ticketId, input.macroId));
}

export const MACRO_FOR_CONNECTED_USER =
  "This macro writes the name or details of whoever applies it into the reply, and Zendesk would fill in the connected user instead of the person asking. Apply it in Zendesk itself; nothing was changed.";

/**
 * Macro actions that may name "the current user" for a person: assign to them, add them as a follower or as a CC.
 * The person is put in place of the connected user Zendesk's preview fills in.
 */
const PERSON_ACTIONS = new Set(['assignee_id', 'follower', 'cc']);

/**
 * The actions of a macro that name the current user, by field; refused when the current user is named anywhere else
 * (a {{current_user.name}} placeholder in the reply text, say), since only Zendesk can fill that in, as the connected user.
 */
function currentUserActions(macro: Record<string, unknown>): Set<string> {
  const fields = new Set<string>();
  for (const action of list(macro.actions).map(record)) {
    const value = JSON.stringify(action.value ?? null);
    if (!/current_user/.test(value)) continue;
    const field = text(action.field) ?? '';
    const plain = action.value === 'current_user' || (Array.isArray(action.value) && action.value.length === 1 && action.value[0] === 'current_user');
    if (!PERSON_ACTIONS.has(field) || !plain) throw new Error(MACRO_FOR_CONNECTED_USER);
    fields.add(field);
  }
  return fields;
}

/**
 * What a macro would do to a ticket, for a person when there is one: where the macro names the current user (assign to,
 * follow as, CC as), the person is put in place of the connected user Zendesk's preview fills in.
 */
async function macroResultFor(client: UpstreamClient, personId: number | undefined, ticketId: string, macroId: string) {
  let fields = new Set<string>();
  if (personId !== undefined) {
    const macro = record(record(await client.get(`/macros/${encodePathParam(macroId, 'macroId')}`)).macro);
    fields = currentUserActions(macro);
  }
  const result = await macroResult(client, ticketId, macroId);
  if (personId === undefined || fields.size === 0) return result;
  const ticket = { ...result.ticket };
  if (fields.has('assignee_id')) ticket.assignee_id = personId;
  if (fields.has('follower') || fields.has('cc')) {
    const connected = idText(record(record(await client.get('/users/me')).user).id);
    const swap = (ids: unknown) => {
      const kept = list(ids).filter(id => idText(id) !== connected);
      return kept.some(id => idText(id) === String(personId)) ? kept : [...kept, personId];
    };
    if (fields.has('follower')) ticket.follower_ids = swap(ticket.follower_ids);
    if (fields.has('cc')) ticket.collaborator_ids = swap(ticket.collaborator_ids);
  }
  return { ticket, comment: result.comment };
}

export async function applyMacro(client: UpstreamClient, input: { ticketId: string; macroId: string }) {
  const person = await actingPerson(client);
  const actor = person?.id;
  if (isRestricted(person)) await ticketForPerson(client, person, ticketPath(input.ticketId));
  // Zendesk's preview runs as the connected user: for a person, a macro that assigns to, follows as or CCs "the current
  // user" gets the person instead; one that writes the current user's details into the reply is refused.
  const result = await macroResultFor(client, actor, input.ticketId, input.macroId);
  const ticket: Record<string, unknown> = Object.fromEntries(
    MACRO_FIELDS.filter(field => field in result.ticket).map(field => [field, result.ticket[field]]),
  );
  const htmlBody = text(result.comment.html_body);
  const body = text(result.comment.body);
  if (htmlBody !== null || body !== null) {
    ticket.comment = {
      ...(htmlBody !== null ? { html_body: htmlBody } : { body }),
      // Internal unless the macro itself makes the reply public: a public reply is emailed to the requester.
      public: result.comment.public === true,
      ...(actor !== undefined ? { author_id: actor } : {}),
    };
  }
  if (Object.keys(ticket).length === 0) throw new Error('The macro changes nothing on this ticket; nothing was sent.');
  const comment = ticket.comment as { public?: boolean } | undefined;
  await assertPersonMay(client, person, {
    publicComment: comment?.public === true,
    ticketEditing: Object.keys(ticket).some(field => field !== 'comment'),
  });
  return changedTicket(await client.put(ticketPath(input.ticketId), { ticket }));
}

function toJob(answer: unknown) {
  const job = record(record(answer).job_status);
  return {
    jobId: text(job.id),
    status: text(job.status),
    progress: count(job.progress),
    total: count(job.total),
    message: text(job.message),
    results: list(job.results).map(value => {
      const row = record(value);
      return {
        id: idText(row.id),
        status: text(row.status),
        success: typeof row.success === 'boolean' ? row.success : null,
        errors: row.errors === undefined && row.error === undefined ? null : 'Zendesk reported an error for this row.',
      };
    }),
  };
}

export const DIFFERENT_REQUESTERS =
  'These tickets have different requesters, and merging them shows one customer\'s conversation to another. Give allowDifferentRequesters: true only when the person asked for exactly that; nothing was changed.';

/** Refuses a merge of tickets from different requesters unless the caller allows it; reads them in one request. */
async function assertSameRequester(client: UpstreamClient, ids: string[]): Promise<void> {
  const answer = record(await client.get('/tickets/show_many', { ids: ids.join(',') }));
  const found = list(answer.tickets).map(record);
  const requesters = new Set(found.map(ticket => idText(ticket.requester_id)));
  if (found.length !== ids.length || requesters.has(null)) throw new Error('Not every ticket could be read; nothing was changed.');
  if (requesters.size > 1) throw new Error(DIFFERENT_REQUESTERS);
}

export async function mergeTickets(
  client: UpstreamClient,
  input: {
    targetTicketId: string;
    sourceTicketIds: string[];
    targetComment?: string;
    sourceComment?: string;
    commentsPublic?: boolean;
    allowDifferentRequesters?: true;
  },
) {
  if (input.sourceTicketIds.includes(input.targetTicketId)) throw new Error('A ticket cannot be merged into itself.');
  if (new Set(input.sourceTicketIds).size !== input.sourceTicketIds.length) throw new Error('A source ticket is named twice.');
  // The person must be an agent in Zendesk who may see every ticket and merge. Zendesk writes the merge comments as the
  // connected user: the merge endpoint has no author field.
  const isPublic = input.commentsPublic ?? false;
  const person = await actingPerson(client);
  if (isRestricted(person)) {
    for (const id of [input.targetTicketId, ...input.sourceTicketIds]) await ticketForPerson(client, person, ticketPath(id));
  }
  await assertPersonMay(client, person, { merge: true, publicComment: isPublic });
  if (input.allowDifferentRequesters !== true) await assertSameRequester(client, [input.targetTicketId, ...input.sourceTicketIds]);
  const answer = await client.post(`${ticketPath(input.targetTicketId)}/merge`, {
    ids: input.sourceTicketIds.map(idNumber),
    ...(input.targetComment ? { target_comment: input.targetComment } : {}),
    ...(input.sourceComment ? { source_comment: input.sourceComment } : {}),
    target_comment_is_public: isPublic,
    source_comment_is_public: isPublic,
  });
  return toJob(answer);
}

export async function getJobStatus(client: UpstreamClient, input: { jobId: string }) {
  return toJob(await client.get(`/job_statuses/${encodePathParam(input.jobId, 'jobId')}`));
}

export async function listTicketFields(client: UpstreamClient) {
  const { items, complete } = await allPages(client, '/ticket_fields', 'ticket_fields');
  return {
    complete,
    fields: items
      .filter(field => field.active !== false)
      .map(field => ({
        id: idText(field.id),
        title: text(field.title),
        type: text(field.type),
        required: field.required === true,
        options: list(field.custom_field_options).map(option => ({ name: text(record(option).name), value: text(record(option).value) })),
      })),
  };
}

