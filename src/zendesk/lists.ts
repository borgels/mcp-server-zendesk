import { z } from 'zod/v4';
import { encodePathParam } from '../path-params.js';
import { actingPerson, isRestricted, ticketForPerson } from './acting.js';
import type { UpstreamClient } from './client.js';
import { allPages, count, idSchema, idText, list, record, text } from './form.js';

/** Tags, a ticket's history and the custom ticket statuses: the lists an agent looks things up in. */

// ---------------------------------------------------------------------------------------------------------------
// Tags

export const listTagsShape = {
  query: z
    .string()
    .trim()
    .min(2)
    .max(100)
    .optional()
    .describe('The start of a tag name (at least 2 characters), to find the tags that begin with it.'),
};

export const listTagsOutputShape = {
  tags: z
    .array(z.strictObject({ name: z.string().describe('Tag.'), count: z.number().nullable().describe('Tickets and other records with it, as Zendesk counts them (null when searching).') }))
    .describe('Tags, the most used first.'),
  complete: z.boolean().describe('False when there were more than 1,000 tags and only the first 1,000 are listed.'),
};

export async function listTags(client: UpstreamClient, input: { query?: string }) {
  if (input.query) {
    const body = record(await client.get('/autocomplete/tags', { name: input.query }));
    return { tags: list(body.tags).flatMap(tag => (typeof tag === 'string' ? [{ name: tag, count: null }] : [])), complete: true };
  }
  const { items, complete } = await allPages(client, '/tags', 'tags');
  const tags = items
    .flatMap(tag => {
      const name = text(tag.name);
      return name ? [{ name, count: count(tag.count) }] : [];
    })
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0));
  return { tags, complete };
}

// ---------------------------------------------------------------------------------------------------------------
// A ticket's history

/** Audits read for one ticket (100 per page). */
const AUDIT_PAGES = 5;

export const ticketHistoryShape = {
  ticketId: idSchema.describe('Ticket id.'),
};

const eventShape = z.strictObject({
  type: z.string().describe('What happened: Create, Change, Comment, Notification, ... as Zendesk names it.'),
  field: z.string().nullable().describe('The field set or changed (status, priority, assignee_id, group_id, tags, a custom field id, ...).'),
  value: z.unknown().describe('The new value.'),
  previousValue: z.unknown().describe('The value before (on a change).'),
  public: z.boolean().nullable().describe('For a comment: whether it is a public reply.'),
});

export const ticketHistoryOutputShape = {
  ticketId: z.string(),
  changes: z
    .array(
      z.strictObject({
        at: z.string().nullable().describe('When (ISO 8601).'),
        authorId: z.string().nullable().describe('Who made the change (user id); -1 for Zendesk itself.'),
        channel: z.string().nullable().describe('Through which channel: web, email, api, rule (a trigger or automation), ...'),
        rule: z.string().nullable().describe('The trigger or automation that made it, when one did.'),
        events: z.array(eventShape),
      }),
    )
    .describe('Every change to the ticket, oldest first. Comment texts are in zendesk_get_ticket.'),
  complete: z.boolean().describe('False when the ticket has more than 500 changes and only the first 500 are listed.'),
};

function event(value: Record<string, unknown>) {
  const type = text(value.type) ?? 'Unknown';
  return {
    type,
    field: text(value.field_name),
    value: type === 'Comment' ? null : (value.value ?? null),
    previousValue: value.previous_value ?? null,
    public: type === 'Comment' ? value.public === true : null,
  };
}

/**
 * The ticket's history from its audits: who changed what and when, through which channel, and which trigger or
 * automation did it. Comment texts are left out (they are in zendesk_get_ticket); notifications are named, not shown.
 */
export async function ticketHistory(client: UpstreamClient, input: { ticketId: string }) {
  const path = `/tickets/${encodePathParam(input.ticketId, 'ticketId')}`;
  const person = await actingPerson(client);
  if (isRestricted(person)) await ticketForPerson(client, person, path);
  const changes: Array<z.infer<typeof ticketHistoryOutputShape.changes.element>> = [];
  let after: string | undefined;
  let complete = false;
  for (let page = 0; page < AUDIT_PAGES; page += 1) {
    const body = record(await client.get(`${path}/audits`, { 'page[size]': 100, ...(after ? { 'page[after]': after } : {}) }));
    for (const audit of list(body.audits).map(record)) {
      const via = record(audit.via);
      const source = record(record(via.source).from);
      changes.push({
        at: text(audit.created_at),
        authorId: idText(audit.author_id),
        channel: text(via.channel),
        rule: text(source.title),
        events: list(audit.events).map(record).map(event),
      });
    }
    const meta = record(body.meta);
    after = text(meta.after_cursor) ?? undefined;
    if (meta.has_more !== true || !after) {
      complete = true;
      break;
    }
  }
  return { ticketId: input.ticketId, changes, complete };
}

// ---------------------------------------------------------------------------------------------------------------
// Custom ticket statuses

export const listCustomStatusesOutputShape = {
  statuses: z
    .array(
      z.strictObject({
        id: z.string().describe('Custom status id, for customStatusId in zendesk_update_ticket.'),
        category: z.string().nullable().describe('The status it belongs to: new, open, pending, hold or solved.'),
        agentLabel: z.string().nullable().describe('Name agents see.'),
        endUserLabel: z.string().nullable().describe('Name customers see.'),
        isDefault: z.boolean().describe('Whether it is the default for its category.'),
      }),
    )
    .describe('Active custom ticket statuses; empty when the account does not use them.'),
};

export async function listCustomStatuses(client: UpstreamClient) {
  const body = record(await client.get('/custom_statuses', { active: true }));
  return {
    statuses: list(body.custom_statuses)
      .map(record)
      .filter(status => status.active !== false)
      .map(status => ({
        id: idText(status.id) ?? '',
        category: text(status.status_category),
        agentLabel: text(status.agent_label),
        endUserLabel: text(status.end_user_label),
        isDefault: status.default === true,
      })),
  };
}
