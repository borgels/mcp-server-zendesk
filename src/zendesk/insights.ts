import { z } from 'zod/v4';
import { encodePathParam } from '../path-params.js';
import { accessTerms, actingPerson, maySeeTicket, ownershipOf, scopeTerms, type ActingPerson } from './acting.js';
import type { UpstreamClient } from './client.js';
import { count, idText, list, record, tags, text, ticketSummary, toTicketSummary, type TicketSummary } from './form.js';

/**
 * Everyday overviews a team lead or an agent asks for (SLA risk, reply times, counts, workload, a customer's history),
 * each answered from Zendesk in as few requests as it takes: counts from `/search/count`, ticket sets from the cursor
 * based `/search/export` (100 per request), and the details a set needs from `/tickets/show_many` (100 per request).
 * Every set has a ceiling; an answer says when it was reached (`complete: false`), it never guesses the rest.
 * Throttling (429) is retried by the client within its budget. A person (actAs) sees only their own tickets here too.
 */

/** Most tickets one overview reads. */
export const INSIGHT_TICKET_LIMIT = 2000;
const EXPORT_PAGE = 100;
const SHOW_MANY = 100;

export const SEARCH_EXPORT = { access: 'read', method: 'GET', path: '/search/export' } as const;
export const SEARCH_COUNT = { access: 'read', method: 'GET', path: '/search/count' } as const;
export const SHOW_MANY_TICKETS = { access: 'read', method: 'GET', path: '/tickets/show_many' } as const;

const dateRange = {
  from: z.iso.date().describe('First day of the period (YYYY-MM-DD).'),
  to: z.iso.date().optional().describe('Last day of the period, included (YYYY-MM-DD; default today).'),
};

/**
 * The person's access terms with the search's own filters (scopeTerms: a filter on the access keyword narrows it, never
 * widens it), or null when no ticket the person may see can match.
 */
async function scope(
  client: UpstreamClient,
  filters: ReadonlyArray<string | undefined | null | false> = [],
): Promise<{ person: ActingPerson | undefined; terms: string[] | null }> {
  const person = await actingPerson(client);
  return { person, terms: scopeTerms(accessTerms(person), filters) };
}

/** Every ticket a search finds, up to `limit`, through the export endpoint; `complete` says whether all were read. */
async function exportTickets(
  client: UpstreamClient,
  query: string,
  person: ActingPerson | undefined,
  limit = INSIGHT_TICKET_LIMIT,
): Promise<{ tickets: Array<Record<string, unknown>>; complete: boolean }> {
  const tickets: Array<Record<string, unknown>> = [];
  let cursor: string | undefined;
  for (;;) {
    const body = record(
      await client.get(SEARCH_EXPORT.path, {
        query,
        'filter[type]': 'ticket',
        'page[size]': EXPORT_PAGE,
        'page[after]': cursor,
      }),
    );
    for (const result of list(body.results).map(record)) {
      if (result.result_type !== undefined && result.result_type !== 'ticket') continue;
      // The search is limited to the person's tickets; each is checked again whatever it answered.
      if (maySeeTicket(person, ownershipOf(result))) tickets.push(result);
    }
    const meta = record(body.meta);
    const next = typeof meta.after_cursor === 'string' && meta.after_cursor !== '' ? meta.after_cursor : undefined;
    if (meta.has_more !== true || next === undefined) return { tickets: tickets.slice(0, limit), complete: tickets.length <= limit };
    if (tickets.length >= limit) return { tickets: tickets.slice(0, limit), complete: false };
    cursor = next;
  }
}

/** Tickets by id with a sideload (slas, metric_sets), 100 per request. */
async function showMany(
  client: UpstreamClient,
  ids: string[],
  include: 'slas' | 'metric_sets',
): Promise<{ tickets: Array<Record<string, unknown>>; metricSets: Array<Record<string, unknown>> }> {
  const tickets: Array<Record<string, unknown>> = [];
  const metricSets: Array<Record<string, unknown>> = [];
  for (let start = 0; start < ids.length; start += SHOW_MANY) {
    const body = record(await client.get(SHOW_MANY_TICKETS.path, { ids: ids.slice(start, start + SHOW_MANY).join(','), include }));
    tickets.push(...list(body.tickets).map(record));
    metricSets.push(...list(body.metric_sets).map(record));
  }
  return { tickets, metricSets };
}

function today(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** Search terms for a period on one date field, both days included. */
function periodTerms(field: 'created' | 'updated' | 'solved', from: string, to: string | undefined): string[] {
  return [`${field}>=${from}`, `${field}<=${to ?? '9999-12-31'}`];
}

const join = (...parts: Array<string | string[] | undefined | null | false>) => parts.flat().filter(Boolean).join(' ');

// ---------------------------------------------------------------------------------------------------------------
// SLA risk

export const slaRiskShape = {
  groupId: z.string().regex(/^\d{1,19}$/).optional().describe('Only this group.'),
  withinHours: z.number().int().min(1).max(72).optional().describe('Count a target due within this many hours as at risk (default 2).'),
};

const SLA_LIST_LIMIT = 50;

export const slaRiskOutputShape = {
  checked: z.number().describe('Unsolved tickets checked.'),
  complete: z.boolean().describe('false when there were more unsolved tickets than one call reads.'),
  breached: z.number().describe('Tickets with an active SLA target already passed.'),
  atRisk: z.number().describe('Tickets with an active SLA target due within withinHours.'),
  byGroup: z
    .array(z.strictObject({ groupId: z.string().nullable(), breached: z.number(), atRisk: z.number() }))
    .describe('Per group; groupId null for tickets without a group.'),
  byAgent: z
    .array(z.strictObject({ assigneeId: z.string().nullable(), breached: z.number(), atRisk: z.number() }))
    .describe('Per assigned agent; assigneeId null for unassigned tickets.'),
  tickets: z
    .array(
      z.strictObject({
        id: z.string(),
        subject: z.string().nullable(),
        status: z.string().nullable(),
        priority: z.string().nullable(),
        groupId: z.string().nullable(),
        assigneeId: z.string().nullable(),
        metric: z.string().nullable().describe('The SLA target: first_reply_time, next_reply_time, agent_work_time, ...'),
        breachAt: z.string().describe('When the target is or was passed (ISO 8601).'),
        minutesLeft: z.number().describe('Minutes until the target; negative when passed.'),
      }),
    )
    .describe(`The breached and at-risk tickets, the most urgent first (at most ${SLA_LIST_LIMIT}).`),
};

type SlaRow = z.infer<typeof slaRiskOutputShape.tickets.element>;

export async function slaRisk(client: UpstreamClient, input: { groupId?: string; withinHours?: number }, now: Date = new Date()) {
  const within = (input.withinHours ?? 2) * 60;
  const { person, terms } = await scope(client, [input.groupId && `group:${input.groupId}`]);
  const empty = { checked: 0, complete: true, breached: 0, atRisk: 0, byGroup: [], byAgent: [], tickets: [] };
  if (terms === null) return empty;
  const found = await exportTickets(client, join('type:ticket status<solved', terms), person);
  const { tickets } = await showMany(client, found.tickets.map(ticket => idText(ticket.id) ?? '').filter(Boolean), 'slas');
  const rows: SlaRow[] = [];
  for (const ticket of tickets) {
    if (!maySeeTicket(person, ownershipOf(ticket))) continue;
    // The active target that is passed first is the one that matters for the ticket.
    const active = list(record(ticket.slas).policy_metrics)
      .map(record)
      .filter(metric => metric.stage === 'active' && typeof metric.breach_at === 'string' && !Number.isNaN(Date.parse(metric.breach_at)))
      .sort((a, b) => Date.parse(a.breach_at as string) - Date.parse(b.breach_at as string))[0];
    if (!active) continue;
    const minutesLeft = Math.floor((Date.parse(active.breach_at as string) - now.getTime()) / 60_000);
    if (minutesLeft > within) continue;
    rows.push({
      id: idText(ticket.id) ?? '',
      subject: text(ticket.subject),
      status: text(ticket.status),
      priority: text(ticket.priority),
      groupId: idText(ticket.group_id),
      assigneeId: idText(ticket.assignee_id),
      metric: text(active.metric),
      breachAt: active.breach_at as string,
      minutesLeft,
    });
  }
  rows.sort((a, b) => a.minutesLeft - b.minutesLeft);
  const tally = (key: 'groupId' | 'assigneeId') => {
    const counts = new Map<string | null, { breached: number; atRisk: number }>();
    for (const row of rows) {
      const entry = counts.get(row[key]) ?? { breached: 0, atRisk: 0 };
      if (row.minutesLeft < 0) entry.breached += 1;
      else entry.atRisk += 1;
      counts.set(row[key], entry);
    }
    return [...counts.entries()].map(([id, entry]) => ({ [key]: id, ...entry }) as { breached: number; atRisk: number } & Record<typeof key, string | null>);
  };
  return {
    checked: found.tickets.length,
    complete: found.complete,
    breached: rows.filter(row => row.minutesLeft < 0).length,
    atRisk: rows.filter(row => row.minutesLeft >= 0).length,
    byGroup: tally('groupId').sort((a, b) => b.breached - a.breached || b.atRisk - a.atRisk) as Array<{ groupId: string | null; breached: number; atRisk: number }>,
    byAgent: tally('assigneeId').sort((a, b) => b.breached - a.breached || b.atRisk - a.atRisk) as Array<{
      assigneeId: string | null;
      breached: number;
      atRisk: number;
    }>,
    tickets: rows.slice(0, SLA_LIST_LIMIT),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Reply and resolution times

export const replyTimesShape = {
  ...dateRange,
  groupId: z.string().regex(/^\d{1,19}$/).optional().describe('Only this group.'),
};

const timeStats = z.strictObject({
  median: z.number().nullable().describe('Median, in minutes.'),
  average: z.number().nullable().describe('Average, in minutes.'),
  p90: z.number().nullable().describe('90th percentile, in minutes.'),
});
const timesShape = z.strictObject({
  tickets: z.number().describe('Solved tickets in the period.'),
  firstReply: timeStats.describe('First reply time, calendar minutes.'),
  firstReplyBusiness: timeStats.describe('First reply time, business minutes (within business hours).'),
  fullResolution: timeStats.describe('Full resolution time, calendar minutes.'),
  fullResolutionBusiness: timeStats.describe('Full resolution time, business minutes.'),
  reopened: z.number().describe('Tickets reopened at least once.'),
});

export const replyTimesOutputShape = {
  from: z.string(),
  to: z.string(),
  complete: z.boolean().describe('false when there were more solved tickets than one call reads.'),
  total: timesShape.describe('All solved tickets in the period.'),
  byGroup: z.array(z.strictObject({ groupId: z.string().nullable(), times: timesShape })).describe('Per group; no figures per person.'),
};

function stats(values: number[]): z.infer<typeof timeStats> {
  if (values.length === 0) return { median: null, average: null, p90: null };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] as number;
  return {
    median: at(0.5),
    average: Math.round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
    p90: at(0.9),
  };
}

function minutes(value: unknown, kind: 'calendar' | 'business'): number | null {
  const amount = count(record(value)[kind]);
  return amount === null || amount < 0 ? null : amount;
}

function times(metrics: Array<Record<string, unknown>>): z.infer<typeof timesShape> {
  const pick = (field: string, kind: 'calendar' | 'business') =>
    metrics.map(metric => minutes(metric[field], kind)).filter((value): value is number => value !== null);
  return {
    tickets: metrics.length,
    firstReply: stats(pick('reply_time_in_minutes', 'calendar')),
    firstReplyBusiness: stats(pick('reply_time_in_minutes', 'business')),
    fullResolution: stats(pick('full_resolution_time_in_minutes', 'calendar')),
    fullResolutionBusiness: stats(pick('full_resolution_time_in_minutes', 'business')),
    reopened: metrics.filter(metric => (count(metric.reopens) ?? 0) > 0).length,
  };
}

export async function replyTimes(client: UpstreamClient, input: { from: string; to?: string; groupId?: string }, now: Date = new Date()) {
  const to = input.to ?? today(now);
  const { person, terms } = await scope(client, [input.groupId && `group:${input.groupId}`]);
  if (terms === null) return { from: input.from, to, complete: true, total: times([]), byGroup: [] };
  const found = await exportTickets(client, join('type:ticket', terms, periodTerms('solved', input.from, to)), person);
  const ids = found.tickets.map(ticket => idText(ticket.id) ?? '').filter(Boolean);
  const { tickets, metricSets } = await showMany(client, ids, 'metric_sets');
  const groupOf = new Map(tickets.map(ticket => [idText(ticket.id), idText(ticket.group_id)]));
  const wanted = new Set(ids);
  const metrics = metricSets.filter(metric => wanted.has(idText(metric.ticket_id) ?? ''));
  const groups = new Map<string | null, Array<Record<string, unknown>>>();
  for (const metric of metrics) {
    const group = groupOf.get(idText(metric.ticket_id)) ?? null;
    groups.set(group, [...(groups.get(group) ?? []), metric]);
  }
  return {
    from: input.from,
    to,
    complete: found.complete,
    total: times(metrics),
    byGroup: [...groups.entries()].map(([groupId, entries]) => ({ groupId, times: times(entries) })).sort((a, b) => b.times.tickets - a.times.tickets),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Counting tickets

export const countTicketsShape = {
  ...dateRange,
  dateField: z.enum(['created', 'updated', 'solved']).optional().describe('Which date the period is about (default created).'),
  groupBy: z.enum(['status', 'group', 'agent', 'tag', 'organization', 'priority', 'channel']).describe('What to count by.'),
  groupId: z.string().regex(/^\d{1,19}$/).optional().describe('Only this group.'),
  status: z.array(z.enum(['new', 'open', 'pending', 'hold', 'solved', 'closed'])).max(6).optional().describe('Only these statuses.'),
};

export const countTicketsOutputShape = {
  from: z.string(),
  to: z.string(),
  dateField: z.string(),
  groupBy: z.string(),
  total: z.number().nullable().describe("All matching tickets, from Zendesk's count; null when it could not be counted."),
  counted: z.number().describe('Tickets the groups below are counted from.'),
  complete: z.boolean().describe('false when there were more tickets than one call reads; the groups then cover only `counted`.'),
  groups: z
    .array(z.strictObject({ key: z.string().nullable().describe('The status, id, tag or channel; null for none.'), count: z.number() }))
    .describe('Largest first.'),
};

const STATUSES = ['new', 'open', 'pending', 'hold', 'solved', 'closed'] as const;

export async function countTickets(
  client: UpstreamClient,
  input: { from: string; to?: string; dateField?: 'created' | 'updated' | 'solved'; groupBy: string; groupId?: string; status?: string[] },
  now: Date = new Date(),
) {
  const to = input.to ?? today(now);
  const dateField = input.dateField ?? 'created';
  const { person, terms } = await scope(client, [input.groupId && `group:${input.groupId}`]);
  const base = { from: input.from, to, dateField, groupBy: input.groupBy };
  if (terms === null) return { ...base, total: 0, counted: 0, complete: true, groups: [] };
  // Without the status filter: Zendesk reads repeated status terms as "or", so each status count adds exactly one.
  const unfiltered = join('type:ticket', terms, periodTerms(dateField, input.from, to));
  const query = join(unfiltered, (input.status ?? []).map(status => `status:${status}`));
  const totalOf = async (q: string) => {
    try {
      return count(record(await client.get(SEARCH_COUNT.path, { query: q })).count);
    } catch {
      return null;
    }
  };
  if (input.groupBy === 'status') {
    // One count per status: exact, whatever the number of tickets.
    const statuses = input.status?.length ? input.status : [...STATUSES];
    const groups = await Promise.all(statuses.map(async status => ({ key: status, count: await totalOf(`${unfiltered} status:${status}`) })));
    const known = groups.filter((group): group is { key: string; count: number } => group.count !== null);
    const counted = known.reduce((sum, group) => sum + group.count, 0);
    return {
      ...base,
      total: known.length === groups.length ? counted : null,
      counted,
      complete: known.length === groups.length,
      groups: known.filter(group => group.count > 0).sort((a, b) => b.count - a.count),
    };
  }
  const [total, found] = await Promise.all([totalOf(query), exportTickets(client, query, person)]);
  const keysOf = (ticket: Record<string, unknown>): Array<string | null> => {
    switch (input.groupBy) {
      case 'group':
        return [idText(ticket.group_id)];
      case 'agent':
        return [idText(ticket.assignee_id)];
      case 'organization':
        return [idText(ticket.organization_id)];
      case 'priority':
        return [text(ticket.priority)];
      case 'channel':
        return [text(record(ticket.via).channel)];
      default: {
        const all = tags(ticket.tags);
        return all.length ? all : [null];
      }
    }
  };
  const counts = new Map<string | null, number>();
  for (const ticket of found.tickets) for (const key of keysOf(ticket)) counts.set(key, (counts.get(key) ?? 0) + 1);
  return {
    ...base,
    total,
    counted: found.tickets.length,
    complete: found.complete,
    groups: [...counts.entries()].map(([key, n]) => ({ key, count: n })).sort((a, b) => b.count - a.count),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Agent workload

export const agentWorkloadShape = {
  groupId: z.string().regex(/^\d{1,19}$/).optional().describe('Only this group (default: the whole account).'),
};

export const agentWorkloadOutputShape = {
  groupId: z.string().nullable(),
  complete: z.boolean().describe('false when there were more unsolved tickets than one call reads.'),
  unassigned: z.number().describe('Unsolved tickets without an agent.'),
  agents: z
    .array(
      z.strictObject({
        agentId: z.string(),
        name: z.string().nullable(),
        new: z.number(),
        open: z.number(),
        pending: z.number(),
        onHold: z.number(),
        urgentOrHigh: z.number().describe('Unsolved tickets with priority urgent or high.'),
        oldestUpdatedAt: z.string().nullable().describe('The unsolved ticket that has waited longest since its last update (ISO 8601).'),
      }),
    )
    .describe('Agents with unsolved tickets, the most open and new first; in a group also its agents with none.'),
};

export async function agentWorkload(client: UpstreamClient, input: { groupId?: string }) {
  const { person, terms } = await scope(client, [input.groupId && `group:${input.groupId}`]);
  if (terms === null) return { groupId: input.groupId ?? null, complete: true, unassigned: 0, agents: [] };
  const found = await exportTickets(client, join('type:ticket status<solved', terms), person);
  type Load = { new: number; open: number; pending: number; onHold: number; urgentOrHigh: number; oldestUpdatedAt: string | null };
  const loads = new Map<string, Load>();
  let unassigned = 0;
  for (const ticket of found.tickets) {
    const agent = idText(ticket.assignee_id);
    if (agent === null) {
      unassigned += 1;
      continue;
    }
    const load = loads.get(agent) ?? { new: 0, open: 0, pending: 0, onHold: 0, urgentOrHigh: 0, oldestUpdatedAt: null };
    const status = text(ticket.status);
    if (status === 'new') load.new += 1;
    else if (status === 'open') load.open += 1;
    else if (status === 'pending') load.pending += 1;
    else if (status === 'hold') load.onHold += 1;
    if (ticket.priority === 'urgent' || ticket.priority === 'high') load.urgentOrHigh += 1;
    const updated = text(ticket.updated_at);
    if (updated && (load.oldestUpdatedAt === null || Date.parse(updated) < Date.parse(load.oldestUpdatedAt))) load.oldestUpdatedAt = updated;
    loads.set(agent, load);
  }
  // The names: the group's agents (also those with no tickets), or the assigned agents themselves.
  const names = new Map<string, string | null>();
  if (input.groupId) {
    const body = record(await client.get(`/groups/${encodePathParam(input.groupId, 'groupId')}/users`, { per_page: 100 }));
    for (const user of list(body.users).map(record)) {
      const id = idText(user.id);
      if (id !== null && user.active !== false && user.suspended !== true) names.set(id, text(user.name));
    }
  }
  const missing = [...loads.keys()].filter(id => !names.has(id));
  for (let start = 0; start < missing.length; start += SHOW_MANY) {
    const body = record(await client.get('/users/show_many', { ids: missing.slice(start, start + SHOW_MANY).join(',') }));
    for (const user of list(body.users).map(record)) {
      const id = idText(user.id);
      if (id !== null) names.set(id, text(user.name));
    }
  }
  // A restricted person sees only their own workload.
  const agentIds = person && person.access.kind !== 'all' ? [...loads.keys()] : [...new Set([...names.keys(), ...loads.keys()])];
  const zero: Load = { new: 0, open: 0, pending: 0, onHold: 0, urgentOrHigh: 0, oldestUpdatedAt: null };
  return {
    groupId: input.groupId ?? null,
    complete: found.complete,
    unassigned,
    agents: agentIds
      .map(agentId => ({ agentId, name: names.get(agentId) ?? null, ...(loads.get(agentId) ?? zero) }))
      .sort((a, b) => b.open + b.new - (a.open + a.new) || b.pending - a.pending || b.onHold - a.onHold),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// A customer's history

export const customerHistoryShape = {
  userId: z.string().regex(/^\d{1,19}$/).optional().describe("The customer's user id (requester)."),
  organizationId: z.string().regex(/^\d{1,19}$/).optional().describe('The organization id (instead of a customer).'),
  since: z.iso.date().optional().describe('From this day (YYYY-MM-DD; default 12 months back).'),
};

const RECENT = 20;

export const customerHistoryOutputShape = {
  since: z.string(),
  complete: z.boolean().describe('false when there were more tickets than one call reads.'),
  total: z.number().describe('Tickets created since `since` that were read.'),
  byStatus: z.array(z.strictObject({ status: z.string().nullable(), count: z.number() })),
  byMonth: z.array(z.strictObject({ month: z.string().describe('YYYY-MM'), created: z.number(), solved: z.number() })).describe('Oldest first.'),
  topTags: z.array(z.strictObject({ tag: z.string(), count: z.number() })).describe('The ten most used tags.'),
  recent: z.array(ticketSummary).describe(`The ${RECENT} most recently created tickets.`),
};

export async function customerHistory(
  client: UpstreamClient,
  input: { userId?: string; organizationId?: string; since?: string },
  now: Date = new Date(),
) {
  if ((input.userId === undefined) === (input.organizationId === undefined)) {
    throw new Error('Give the customer as userId or as organizationId, one of them.');
  }
  const since = input.since ?? new Date(Date.UTC(now.getUTCFullYear() - 1, now.getUTCMonth(), 1)).toISOString().slice(0, 10);
  const who = input.userId ? `requester:${input.userId}` : `organization:${input.organizationId}`;
  const { person, terms } = await scope(client, [who]);
  const empty = { since, complete: true, total: 0, byStatus: [], byMonth: [], topTags: [], recent: [] as TicketSummary[] };
  if (terms === null) return empty;
  const found = await exportTickets(client, join('type:ticket', terms, `created>=${since}`), person);
  const statuses = new Map<string | null, number>();
  const months = new Map<string, { created: number; solved: number }>();
  const tagCounts = new Map<string, number>();
  for (const ticket of found.tickets) {
    const status = text(ticket.status);
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
    const created = text(ticket.created_at)?.slice(0, 7);
    if (created) {
      const month = months.get(created) ?? { created: 0, solved: 0 };
      month.created += 1;
      if (status === 'solved' || status === 'closed') month.solved += 1;
      months.set(created, month);
    }
    for (const tag of tags(ticket.tags)) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
  }
  const recent = [...found.tickets]
    .sort((a, b) => Date.parse(String(b.created_at)) - Date.parse(String(a.created_at)))
    .slice(0, RECENT)
    .map(toTicketSummary);
  return {
    since,
    complete: found.complete,
    total: found.tickets.length,
    byStatus: [...statuses.entries()].map(([status, n]) => ({ status, count: n })).sort((a, b) => b.count - a.count),
    byMonth: [...months.entries()].map(([month, value]) => ({ month, ...value })).sort((a, b) => a.month.localeCompare(b.month)),
    topTags: [...tagCounts.entries()].map(([tag, n]) => ({ tag, count: n })).sort((a, b) => b.count - a.count).slice(0, 10),
    recent,
  };
}
