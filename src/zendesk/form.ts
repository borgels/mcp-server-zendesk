import { z } from 'zod/v4';

/**
 * Fixed answer forms (outputSchema) and the small mappers that build them from Zendesk's records. Conventions, the
 * same in every borgels server:
 *
 * - Ids as strings, even though Zendesk uses numbers.
 * - Timestamps as Zendesk gives them (ISO 8601 with an offset, `2026-11-27T09:14:00Z`).
 * - A value Zendesk did not give is `null`, never left out, so the form is the same for every record.
 * - The answer is an object at the root; a list goes in a field (`{ tickets: [...] }`).
 */

/** A Zendesk id as the tools take it: digits only, as a string. */
export const idSchema = z.string().trim().regex(/^\d{1,19}$/, 'a Zendesk id is digits only');

/** The id as Zendesk wants it in a request body. Zendesk ids are below 2^53, so a number is exact. */
export function idNumber(id: string): number {
  return Number(id);
}

export function text(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

export function idText(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string' && /^\d{1,19}$/.test(value)) return value;
  return null;
}

export function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A list of Zendesk ids as strings; anything that is not an id is left out. */
export function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.map(idText).filter((id): id is string => id !== null) : [];
}

export function tags(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((tag): tag is string => typeof tag === 'string') : [];
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** The next page number when Zendesk says there is one (`next_page` is a URL or null). */
/** Pages read for a whole list (100 per page): at most this many items are listed. */
export const LIST_PAGES = 10;

/**
 * Every item of a list Zendesk pages (100 per page, following `next_page`), up to LIST_PAGES pages. `complete` is
 * false when there were more.
 */
export async function allPages(
  client: { get<T>(path: string, query?: Record<string, string | number | boolean | undefined>): Promise<T> },
  path: string,
  key: string,
  query: Record<string, string | number | boolean | undefined> = {},
): Promise<{ items: Record<string, unknown>[]; complete: boolean }> {
  const items: Record<string, unknown>[] = [];
  for (let page = 1; page <= LIST_PAGES; page += 1) {
    const body = record(await client.get(path, { ...query, per_page: 100, page }));
    items.push(...list(body[key]).map(record));
    if (nextPage(body, page) === null) return { items, complete: true };
  }
  return { items, complete: false };
}

export function nextPage(body: Record<string, unknown>, page: number): number | null {
  return typeof body.next_page === 'string' && body.next_page !== '' ? page + 1 : null;
}

const nullableText = z.string().nullable();
const nullableId = z.string().nullable();

export const ticketSummaryShape = {
  id: z.string().describe('Ticket id.'),
  subject: nullableText.describe('Subject.'),
  status: nullableText.describe('new, open, pending, hold, solved or closed.'),
  priority: nullableText.describe('low, normal, high or urgent; null when not set.'),
  type: nullableText.describe('problem, incident, question or task; null when not set.'),
  requesterId: nullableId.describe('User id of the requester.'),
  assigneeId: nullableId.describe('User id of the assigned agent; null when unassigned.'),
  groupId: nullableId.describe('Group id; null when none.'),
  organizationId: nullableId.describe('Organization id; null when none.'),
  tags: z.array(z.string()).describe('Tags.'),
  createdAt: nullableText.describe('When the ticket was created (ISO 8601).'),
  updatedAt: nullableText.describe('When the ticket was last updated (ISO 8601).'),
  dueAt: nullableText.describe('Due date of a task (ISO 8601); null when none.'),
  ccIds: z.array(z.string()).describe('User ids of the people CCed on the ticket.'),
  followerIds: z.array(z.string()).describe('User ids of the agents following the ticket.'),
};

export const ticketSummary = z.strictObject(ticketSummaryShape);
export type TicketSummary = z.infer<typeof ticketSummary>;

export function toTicketSummary(value: unknown): TicketSummary {
  const ticket = record(value);
  return {
    id: idText(ticket.id) ?? '',
    subject: text(ticket.subject) ?? text(ticket.raw_subject),
    status: text(ticket.status),
    priority: text(ticket.priority),
    type: text(ticket.type),
    requesterId: idText(ticket.requester_id),
    assigneeId: idText(ticket.assignee_id),
    groupId: idText(ticket.group_id),
    organizationId: idText(ticket.organization_id),
    tags: tags(ticket.tags),
    createdAt: text(ticket.created_at),
    updatedAt: text(ticket.updated_at),
    dueAt: text(ticket.due_at),
    ccIds: ids(ticket.email_cc_ids),
    followerIds: ids(ticket.follower_ids),
  };
}

export const ticketListShape = {
  tickets: z.array(ticketSummary).describe('The tickets on this page.'),
  count: z.number().nullable().describe('Total number of matching tickets, when Zendesk gives it.'),
  nextPage: z.number().nullable().describe('The page to ask for next; null when this is the last page.'),
};

export const userSummaryShape = {
  id: z.string().describe('User id.'),
  name: nullableText.describe('Name.'),
  email: nullableText.describe('Primary email.'),
  phone: nullableText.describe('Phone.'),
  role: nullableText.describe('end-user (a customer), agent or admin.'),
  organizationId: nullableId.describe('Default organization id.'),
  tags: z.array(z.string()).describe('Tags.'),
  suspended: z.boolean().nullable().describe('Whether the user is suspended.'),
  createdAt: nullableText.describe('When the user was created (ISO 8601).'),
  lastLoginAt: nullableText.describe('Last sign-in (ISO 8601); null when never.'),
};

export const userSummary = z.strictObject(userSummaryShape);
export type UserSummary = z.infer<typeof userSummary>;

export function toUserSummary(value: unknown): UserSummary {
  const user = record(value);
  return {
    id: idText(user.id) ?? '',
    name: text(user.name),
    email: text(user.email),
    phone: text(user.phone),
    role: text(user.role),
    organizationId: idText(user.organization_id),
    tags: tags(user.tags),
    suspended: typeof user.suspended === 'boolean' ? user.suspended : null,
    createdAt: text(user.created_at),
    lastLoginAt: text(user.last_login_at),
  };
}

export const organizationSummaryShape = {
  id: z.string().describe('Organization id.'),
  name: nullableText.describe('Name.'),
  domainNames: z.array(z.string()).describe('Email domains that put new users in this organization.'),
  groupId: nullableId.describe("Group that gets the organization's new tickets; null when none."),
  tags: z.array(z.string()).describe('Tags.'),
  notes: nullableText.describe('Notes.'),
  details: nullableText.describe('Details, such as an address.'),
  createdAt: nullableText.describe('When the organization was created (ISO 8601).'),
};

export const organizationSummary = z.strictObject(organizationSummaryShape);
export type OrganizationSummary = z.infer<typeof organizationSummary>;

export function toOrganizationSummary(value: unknown): OrganizationSummary {
  const org = record(value);
  return {
    id: idText(org.id) ?? '',
    name: text(org.name),
    domainNames: tags(org.domain_names),
    groupId: idText(org.group_id),
    tags: tags(org.tags),
    notes: text(org.notes),
    details: text(org.details),
    createdAt: text(org.created_at),
  };
}

export const queueOverviewShape = {
  groupId: nullableId.describe('The group the counts are for; null for the whole account.'),
  new: z.number().nullable().describe('New tickets.'),
  open: z.number().nullable().describe('Open tickets.'),
  pending: z.number().nullable().describe('Tickets waiting for the requester.'),
  onHold: z.number().nullable().describe('Tickets on hold (waiting for a third party).'),
  unassigned: z.number().nullable().describe('Unsolved tickets without an assigned agent.'),
  urgentOrHigh: z.number().nullable().describe('Unsolved tickets with priority urgent or high.'),
  createdLast7Days: z.number().nullable().describe('Tickets created in the last 7 days.'),
  solvedLast7Days: z.number().nullable().describe('Tickets solved in the last 7 days.'),
  since: z.string().describe('The first day of the 7-day window (YYYY-MM-DD).'),
};

export const viewListShape = {
  views: z
    .array(
      z.strictObject({
        id: z.string().describe('View id.'),
        title: nullableText.describe('Title.'),
        personal: z.boolean().describe("Whether it is the user's own view."),
        ticketCount: z.number().nullable().describe('Tickets in the view, when counts were asked for and Zendesk had them.'),
      }),
    )
    .describe('Active views the connected user can use.'),
  complete: z.boolean().describe('False when there were more than 1,000 views and only the first 1,000 are listed.'),
};

export const ratingListShape = {
  ratings: z
    .array(
      z.strictObject({
        id: z.string().describe('Rating id.'),
        ticketId: nullableId.describe('Ticket id.'),
        score: nullableText.describe('good, bad, offered or unoffered.'),
        comment: nullableText.describe("The requester's comment."),
        reason: nullableText.describe('The reason the requester chose for a bad rating.'),
        assigneeId: nullableId.describe('Agent assigned when the rating was given.'),
        groupId: nullableId.describe('Group when the rating was given.'),
        createdAt: nullableText.describe('When the rating was given (ISO 8601).'),
      }),
    )
    .describe('Satisfaction ratings, newest first.'),
  nextPage: z.number().nullable().describe('The page to ask for next; null when this is the last page.'),
};
